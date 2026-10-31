import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {Readable,PassThrough} from 'node:stream';
import updates from '../relax-model-updates.cjs';
import settings from '../settings.cjs';
const sha=data=>crypto.createHash('sha256').update(data).digest('hex');
function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'Perfumer-relax-test-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir=path.join(root,'package');fs.mkdirSync(dir);const bytes=Buffer.from('signed isolated model fixture');
  const {publicKey,privateKey}=crypto.generateKeyPairSync('ed25519');fs.writeFileSync(path.join(dir,'publisher.pem'),publicKey.export({type:'spki',format:'pem'}));
  const release={schema:1,model:'perfumer-relax',version:'1.1.0',compatibility:updates.COMPATIBILITY,assets:[{key:'relax_model',size:bytes.length,sha256:sha(bytes)}]};
  const sign=r=>{const payload=Buffer.from(JSON.stringify(r));return {payload:payload.toString('base64'),signature:crypto.sign(null,payload,privateKey).toString('base64')};};
  const envelope=sign(release);fs.writeFileSync(path.join(dir,'manifest.json'),JSON.stringify(envelope));fs.writeFileSync(path.join(dir,'Perfumer-relax-model.model'),bytes);
  const approval=updates.inspectPackage(dir);const data=path.join(root,'profile');
  return {root,dir,bytes,release,sign,envelope,approval,data,updater:options=>updates.createUpdater({root,dataDir:data,validateModel:async()=>({valid:true}),...options})};
}
test('no fictional public source; offline signed import remains available',async t=>{
  const f=fixture(t);let called=false;const u=f.updater({requestImpl:()=>{called=true;throw Error('network');}});
  assert.equal(u.status().enabled,false);assert.equal(u.status().importEnabled,true);assert.equal((await u.check()).state,'disabled');assert(!called);
  assert.equal((await u.importPackage(f.dir,f.approval)).state,'ready');assert.equal(u.status().selected.version,'bundled');assert.equal(u.status().installed[0].version,'1.1.0');assert(!called);
});
test('import verifies signature, exact approval, assets and scientific validation before installation',async t=>{
  const f=fixture(t),u=f.updater();assert.equal((await u.importPackage(f.dir,{})).error.code,'PUBLISHER_APPROVAL_REQUIRED');
  const wrong=structuredClone(f.envelope);wrong.signature=Buffer.alloc(64).toString('base64');fs.writeFileSync(path.join(f.dir,'manifest.json'),JSON.stringify(wrong));
  assert.equal((await u.importPackage(f.dir,f.approval)).error.code,'BAD_SIGNATURE');fs.writeFileSync(path.join(f.dir,'manifest.json'),JSON.stringify(f.envelope));
  fs.writeFileSync(path.join(f.dir,'Perfumer-relax-model.model'),Buffer.alloc(f.bytes.length));assert.equal((await u.importPackage(f.dir,f.approval)).error.code,'ASSET_HASH');
  fs.writeFileSync(path.join(f.dir,'Perfumer-relax-model.model'),f.bytes);
  const failing=f.updater({validateModel:async()=>{throw Object.assign(Error('probe failed'),{code:'VALIDATION_FAILED'});}});
  assert.equal((await failing.importPackage(f.dir,f.approval)).error.code,'VALIDATION_FAILED');assert.deepEqual(failing.status().installed,[]);assert.equal(failing.status().selected.version,'bundled');
});
test('cancelled validation and stale process lock recover; retry installs atomically',async t=>{
  const f=fixture(t);let started;const ready=new Promise(r=>started=r);
  const u=f.updater({validateModel:({signal})=>{started();return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(Error('cancelled')),{once:true}));}});
  const pending=u.importPackage(f.dir,f.approval);await ready;await assert.rejects(u.importPackage(f.dir,f.approval),{code:'BUSY'});await u.cancel();await pending;
  assert.equal(u.status().state,'cancelled');assert.deepEqual(u.status().installed,[]);assert.equal(u.status().selected.version,'bundled');
  fs.writeFileSync(path.join(f.data,'relax-model-updates','operation.lock'),JSON.stringify({pid:2147483647}));const retry=f.updater();assert.equal((await retry.importPackage(f.dir,f.approval)).state,'ready');
  assert(!fs.existsSync(path.join(f.data,'relax-model-updates','operation.lock')));
});
test('selection is restart-only and rollback preserves the independent band checkpoint',async t=>{
  const f=fixture(t),u=f.updater(),pinned=path.join(f.root,'pinned-relax.model'),band=path.join(f.root,'pinned-band.pt');fs.writeFileSync(pinned,'pinned relax');fs.writeFileSync(band,'pinned band');
  const configured={band_checkpoint:band,relax_model:pinned,mace_model:pinned,mace_norm:path.join(f.root,'legacy-normalization.npz')};
  const before=settings.environment(f.root,f.data,configured);await u.importPackage(f.dir,f.approval);
  const selected=await u.select('1.1.0');assert.equal(selected.restartRequired,true);assert.equal(selected.current.version,'bundled');
  const after=settings.environment(f.root,f.data,configured);assert.equal(after.PERFUMER_BAND_CHECKPOINT,band);assert.equal(before.PERFUMER_BAND_CHECKPOINT,band);
  for(const env of [before,after])for(const key of ['PERFUMER_BAND_FEATURE_MODEL','PERFUMER_MACE_MODEL','PERFUMER_MACE_NORM'])assert.equal(env[key],undefined,'v2 must not forward obsolete band feature inputs');
  assert.notEqual(after.PERFUMER_RELAX_MODEL,pinned);assert.equal(before.PERFUMER_RELAX_MODEL,pinned);assert.equal(JSON.parse(after.PERFUMER_RELAX_RELEASE).model_sha256,sha(f.bytes));assert.equal(after.PERFUMER_BAND_RELEASE,undefined);
  assert.equal((await u.select('bundled')).selected.version,'bundled');const reverted=settings.environment(f.root,f.data,configured);assert.equal(reverted.PERFUMER_RELAX_MODEL,pinned);assert.equal(reverted.PERFUMER_BAND_CHECKPOINT,band);
});
test('tampered installed model cannot be selected; conflicting release cannot replace it',async t=>{
  const f=fixture(t),u=f.updater();await u.importPackage(f.dir,f.approval);const file=path.join(f.data,'relax-model-updates/versions/1.1.0/Perfumer-relax-model.model');
  fs.writeFileSync(file,Buffer.alloc(f.bytes.length));assert.equal((await u.select('1.1.0')).error.code,'ASSET_HASH');assert.equal(u.status().selected.version,'bundled');
  const altered={...f.release,assets:[{...f.release.assets[0],sha256:sha(Buffer.alloc(f.bytes.length))}]};fs.writeFileSync(path.join(f.dir,'manifest.json'),JSON.stringify(f.sign(altered)));fs.writeFileSync(path.join(f.dir,'Perfumer-relax-model.model'),Buffer.alloc(f.bytes.length));
  const approval=updates.inspectPackage(f.dir);assert.equal((await u.importPackage(f.dir,approval)).error.code,'VERSION_CONFLICT');
});
test('strict data schema and managed paths reject incompatible releases, traversal, extra assets and junctions',t=>{
  const f=fixture(t),trusted=f.approval.trusted;
  for(const change of [r=>r.version='../x',r=>r.model='perfumer-band',r=>r.compatibility='other',r=>r.assets[0].key='script',r=>r.assets[0].path='evil.py',r=>r.assets.push(r.assets[0])]){const r=structuredClone(f.release);change(r);assert.throws(()=>updates._test.parseEnvelope(f.sign(r),trusted));}
  const outside=path.join(f.root,'outside');fs.mkdirSync(outside);fs.mkdirSync(f.data);fs.symlinkSync(outside,path.join(f.data,'relax-model-updates'),'junction');assert.throws(()=>f.updater(),{code:'UNSAFE_PATH'});assert.deepEqual(fs.readdirSync(outside),[]);
});
test('online signed release downloads and validates without activating; interrupted streams resume',async t=>{
  const f=fixture(t),source={manifestURL:'https://models.example.test/relax.json',publicKey:f.approval.trusted.publicKey};
  const release={...f.release,assets:[{...f.release.assets[0],url:'https://models.example.test/model'}]},envelope=f.sign(release);
  const u=f.updater({source,requestImpl:async url=>Object.assign(Readable.from([url.endsWith('.json')?Buffer.from(JSON.stringify(envelope)):f.bytes]),{statusCode:200,headers:{}})});
  assert.equal((await u.check()).state,'available');assert.equal((await u.download()).state,'ready');assert.equal(u.status().selected.version,'bundled');
  const file=path.join(f.root,'partial.model'),controller=new AbortController(),stream=Object.assign(new PassThrough(),{statusCode:200,headers:{}});
  const pending=updates._test.downloadAsset(release.assets[0],file,{signal:controller.signal,onProgress:()=>{},requestImpl:async()=>stream});stream.write(f.bytes.subarray(0,4));await new Promise(r=>setTimeout(r,25));controller.abort();await assert.rejects(pending);assert(!fs.existsSync(file));
  await updates._test.downloadAsset(release.assets[0],file,{onProgress:()=>{},requestImpl:async(url,{headers})=>{assert.equal(headers.Range,'bytes=4-');return Object.assign(Readable.from([f.bytes.subarray(4)]),{statusCode:206,headers:{'content-range':`bytes 4-${f.bytes.length-1}/${f.bytes.length}`}});}});assert.deepEqual(fs.readFileSync(file),f.bytes);
});
