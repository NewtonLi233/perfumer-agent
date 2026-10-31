import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import assets from '../model-assets.cjs';
import settings from '../settings.cjs';
const root=fileURLToPath(new URL('../..',import.meta.url));
const python=process.env.PERFUMER_ASSETS_TEST_PYTHON||'python';
function fixture(t){const dir=fs.mkdtempSync(path.join(process.env.PERFUMER_TEST_ROOT||os.tmpdir(),'model-assets-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
function invoke(source,dir,keys,args=[]){
  source='import sys; sys.path.insert(0,'+JSON.stringify(path.join(root,'agent','perfumer','python'))+')\n'+source;
  const env={...process.env,PYTHONDONTWRITEBYTECODE:'1'};
  delete env.PERFUMER_MODEL_KEYRING;
  if(keys!==undefined)env.PERFUMER_MODEL_KEYRING=keys;
  return execFileSync(python,['-B','-c',source,...args],{cwd:dir,encoding:'utf8',windowsHide:true,env});
}

test('verified assets open with absent or invalid legacy credentials and leave user files intact',async t=>{
  const dir=fixture(t),input=path.join(dir,'asset.bin'),legacy=path.join(dir,'keys.dpapi');
  const data=crypto.randomBytes(2*1024*1024+51),sha256=crypto.createHash('sha256').update(data).digest('hex');
  fs.writeFileSync(input,data);fs.writeFileSync(legacy,'unchanged legacy bytes');
  const before=fs.readFileSync(legacy),script=`from model_assets import open_verified_asset,verified_asset
import sys,hashlib
p,sha=sys.argv[1:]
with open_verified_asset(p,sha) as f:
 assert f.read(13)
 f.seek(1048576);assert len(f.read(99))==99
 f.seek(0);assert hashlib.file_digest(f,'sha256').hexdigest()==sha
assert verified_asset(p,sha)['storage']=='verified-plaintext'
print('loaded')`;
  for(const keys of [undefined,path.join(dir,'missing.dpapi'),legacy])assert.match(invoke(script,dir,keys,[input,sha256]),/loaded/);
  assert.deepEqual(fs.readFileSync(legacy),before);
  assert.deepEqual(fs.readdirSync(dir).sort(),['asset.bin','keys.dpapi']);
});

test('Python and desktop verification reject changed, truncated, missing or wrong-identity assets',async t=>{
  const dir=fixture(t),input=path.join(dir,'asset.bin'),data=Buffer.from('unchanged scientific weights');
  const sha256=crypto.createHash('sha256').update(data).digest('hex'),file={key:'band_checkpoint',name:'Band model',size:data.length,sha256};
  fs.writeFileSync(input,data);
  const verify=()=>assets.verifyAssets({files:[file],included:{band_checkpoint:input}});
  assert.deepEqual(await verify(),[{name:'Band model',status:'verified'}]);
  const reject=`from model_assets import open_verified_asset,ModelAssetError
import sys
try:
 with open_verified_asset(sys.argv[1],sys.argv[2]): pass
except (ModelAssetError,OSError): print('rejected')
else: raise AssertionError('invalid asset accepted')`;
  assert.match(invoke(reject,dir,undefined,[input,'0'.repeat(64)]),/rejected/);
  assert.match(invoke(reject,dir,undefined,[input,'bad-hash']),/rejected/);
  const changed=Buffer.from(data);changed[3]^=1;fs.writeFileSync(input,changed);
  assert.match(invoke(reject,dir,undefined,[input,sha256]),/rejected/);
  assert.equal((await verify())[0].status,'hashMismatch');
  fs.truncateSync(input,data.length-1);
  assert.match(invoke(reject,dir,undefined,[input,sha256]),/rejected/);
  assert.equal((await verify())[0].status,'hashMismatch');
  fs.unlinkSync(input);
  assert.match(invoke(reject,dir,undefined,[input,sha256]),/rejected/);
  assert.equal((await verify())[0].status,'hashMismatch');
});

test('bundled model selection uses standard assets and does not inherit legacy model credentials',t=>{
  const dir=fixture(t),data=path.join(dir,'data');
  fs.mkdirSync(data);fs.writeFileSync(path.join(dir,'SCIENCE-BUNDLE.json'),JSON.stringify({files:settings.scienceFiles}));
  const old=process.env.PERFUMER_MODEL_KEYRING;process.env.PERFUMER_MODEL_KEYRING=path.join(data,'invalid.dpapi');
  try{
    const bundled=settings.bundled(dir),env=settings.environment(dir,data,{});
    for(const file of settings.scienceFiles)assert.equal(bundled[file.key],path.join(dir,file.path));
    assert.deepEqual(settings.scienceFiles.map(file=>file.key),['band_checkpoint','relax_model']);
    assert.equal(bundled.mace_model,undefined);assert.equal(bundled.mace_norm,undefined);
    assert.equal(env.PERFUMER_BAND_FEATURE_MODEL,undefined);
    assert.equal(Object.hasOwn(env,'PERFUMER_MODEL_KEYRING'),false);
  }finally{if(old===undefined)delete process.env.PERFUMER_MODEL_KEYRING;else process.env.PERFUMER_MODEL_KEYRING=old;}
});

test('model key UI, bridge, IPC and build requirement are removed while service credentials remain',()=>{
  const read=relative=>fs.readFileSync(path.join(root,relative),'utf8');
  for(const file of ['desktop/main.cjs','desktop/preload.cjs','desktop/setup.js','desktop/setup.html'])assert.doesNotMatch(read(file),/import-model-key|importModelKey|model-key-controls|modelProtection|modelVault/);
  assert.doesNotMatch(read('desktop/scripts/stage.mjs'),/protectModel|BUILD_MODEL_KEY|protectedFiles|\.pmodel/);
  assert.doesNotMatch(read('agent/perfumer/src/worker-runner.mjs'),/PERFUMER_MODEL_KEYRING/);
  assert.match(read('agent/perfumer/web/index.html'),/id="cf_key" type="password"/);
  assert.match(read('agent/perfumer/web/index.html'),/cf_google_key/);
  for(const file of ['desktop/model-vault.cjs','desktop/scripts/protect-models.mjs','agent/perfumer/python/model_crypto.py'])assert.equal(fs.existsSync(path.join(root,file)),false);
});
