import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {protectModel,loadKeys} from '../scripts/protect-models.mjs';
import vault from '../model-vault.cjs';
import settings from '../settings.cjs';
const root=fileURLToPath(new URL('../..',import.meta.url));
const python=process.env.PERFUMER_PROTECTION_TEST_PYTHON||'python';
function fixture(t){const dir=fs.mkdtempSync(path.join(process.env.PERFUMER_TEST_ROOT||os.tmpdir(),'model-protection-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
function invoke(source,dir,keys,args=[]){
  source='import sys; sys.path.insert(0,'+JSON.stringify(path.join(root,'agent','perfumer','python'))+')\n'+source;
  return execFileSync(python,['-B','-c',source,...args],{cwd:dir,encoding:'utf8',windowsHide:true,env:{...process.env,PYTHONDONTWRITEBYTECODE:'1',PERFUMER_MODEL_KEYRING:keys}});
}
test('Windows DPAPI, authenticated chunk seeks, tamper refusal and no plaintext model temp files', {skip:process.platform!=='win32'},async t=>{
  const dir=fixture(t),key=crypto.randomBytes(32),keyId=crypto.randomBytes(16).toString('hex'),keyfile=path.join(dir,'offline-key.json'),sealed=path.join(dir,'keys.dpapi');
  fs.writeFileSync(keyfile,JSON.stringify({version:1,keys:{[keyId]:key.toString('base64')}}));
  const input=path.join(dir,'input.bin'),output=path.join(dir,'model.pmodel');
  const data=crypto.randomBytes(9*1024*1024+51),sha256=crypto.createHash('sha256').update(data).digest('hex');fs.writeFileSync(input,data);
  const metadata=await protectModel(input,output,{keyId,key,sha256,size:data.length});
  assert.notDeepEqual(fs.readFileSync(output).subarray(12,108),data.subarray(0,96));
  assert.equal(loadKeys(keyfile).keys[keyId],key.toString('base64'));
  invoke('from model_crypto import seal_keyring; import sys; seal_keyring(*sys.argv[1:])',dir,sealed,[keyfile,sealed]);
  assert.equal(fs.readFileSync(sealed).includes(Buffer.from(key.toString('base64'))),false);
  const script=`from model_crypto import open_verified_asset,verified_asset\nimport sys,hashlib,os\np,sha,original=sys.argv[1:]\nwith open_verified_asset(p,sha) as f,open(original,'rb') as plain:\n assert f.read(13)==plain.read(13)\n for where in [4194295,8388601,9,0,9437220]:\n  f.seek(where);plain.seek(where);assert f.read(99)==plain.read(99)\n f.seek(0);assert hashlib.file_digest(f,'sha256').hexdigest()==sha\nprint(verified_asset(p,sha)['storage'])`;
  assert.match(invoke(script,dir,sealed,[output,sha256,input]),/aes-256-gcm/);
  await vault._test.verifyEncrypted(output,key,metadata);
  const corrupt=path.join(dir,'tampered.pmodel');fs.copyFileSync(output,corrupt);const fd=fs.openSync(corrupt,'r+');const byte=Buffer.alloc(1);fs.readSync(fd,byte,0,1,5000000);byte[0]^=1;fs.writeSync(fd,byte,0,1,5000000);fs.closeSync(fd);
  const reject=`from model_crypto import open_verified_asset,ModelProtectionError\nimport sys\ntry:\n with open_verified_asset(sys.argv[1],sys.argv[2]): pass\nexcept ModelProtectionError: print('rejected')\nelse: raise AssertionError('tamper accepted')`;
  assert.match(invoke(reject,dir,sealed,[corrupt,sha256]),/rejected/);
  await assert.rejects(vault._test.verifyEncrypted(corrupt,key,metadata));
  assert.match(invoke(reject,dir,sealed,[output,'0'.repeat(64)]),/rejected/);
  fs.truncateSync(corrupt,fs.statSync(corrupt).size-1);assert.match(invoke(reject,dir,sealed,[corrupt,sha256]),/rejected/);
  const wrong=path.join(dir,'wrong-key.json'),wrongsealed=path.join(dir,'wrong.dpapi');fs.writeFileSync(wrong,JSON.stringify({version:1,keys:{[keyId]:crypto.randomBytes(32).toString('base64')}}));
  invoke('from model_crypto import seal_keyring; import sys; seal_keyring(*sys.argv[1:])',dir,wrongsealed,[wrong,wrongsealed]);assert.match(invoke(reject,dir,wrongsealed,[output,sha256]),/rejected/);
  assert.match(invoke(script,dir,sealed,[input,sha256,input]),/verified-plaintext/);
  const recovered=path.join(dir,'recovered.dpapi');fs.writeFileSync(recovered,'invalid encrypted keyring');
  invoke('from model_crypto import seal_keyring; import sys; seal_keyring(*sys.argv[1:])',dir,recovered,[keyfile,recovered]);
  assert.equal(fs.readdirSync(dir).filter(name=>name.startsWith('recovered.dpapi.recovery.')).length,1);
  assert.match(invoke(script,dir,recovered,[output,sha256,input]),/aes-256-gcm/);
  const mutable=path.join(dir,'mutable.pmodel');fs.copyFileSync(output,mutable);
  const poison=`from model_crypto import ProtectedAsset,ModelProtectionError
import sys
with ProtectedAsset(sys.argv[1],sys.argv[2]) as stream:
 stream.seek(0);stream.read(16)
 with open(sys.argv[1],'r+b') as changed:
  changed.seek(stream.offset+stream.chunk_size+16+65536);b=changed.read(1);changed.seek(-1,1);changed.write(bytes([b[0]^1]));changed.flush()
 stream.seek(stream.chunk_size)
 try:stream.read(16)
 except ModelProtectionError:pass
 else:raise AssertionError('tamper accepted after opening')
 assert stream.closed and stream.cache_index==-1
 try:stream.read(16)
 except ValueError:pass
 else:raise AssertionError('failed authentication did not poison the stream')
print('closed')`;
  assert.match(invoke(poison,dir,sealed,[mutable,sha256]),/closed/);
  assert.equal(fs.readdirSync(dir).some(name=>/\.tmp$|decrypted|plaintext/.test(name)),false);
  key.fill(0);
});
test('protected bundle resolves encrypted assets without changing plaintext update contracts',async t=>{
  const dir=fixture(t),keyId='1'.repeat(32);fs.writeFileSync(path.join(dir,'SCIENCE-BUNDLE.json'),JSON.stringify({protectedFiles:[{key:'band_checkpoint',path:'models/band.pt.pmodel',size:800,key_id:keyId}]}));
  assert.equal(settings.bundled(dir).band_checkpoint,path.join(dir,'models','band.pt.pmodel'));
  assert.equal(settings.environment(dir,path.join(dir,'data'),{}).PERFUMER_MODEL_KEYRING,vault.keyringPath(path.join(dir,'data')));
  assert.deepEqual(await vault.status(dir,path.join(dir,'data')),{enabled:true,ready:false,mode:'offline-windows-user'});
  fs.writeFileSync(path.join(dir,'SCIENCE-BUNDLE.json'),JSON.stringify({protectedFiles:[{key:'band_checkpoint',path:'../outside',size:800,key_id:keyId}]}));assert.throws(()=>settings.bundled(dir),/Invalid protected/);
});
