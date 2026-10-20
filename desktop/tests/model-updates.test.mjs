import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {Readable,PassThrough} from 'node:stream';
import updates from '../model-updates.cjs';
import settings from '../settings.cjs';
const sha=data=>crypto.createHash('sha256').update(data).digest('hex');
function fixture(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'Perfumer model tests '));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const {publicKey,privateKey}=crypto.generateKeyPairSync('ed25519');
 const config={manifestURL:'https://models.example.test/latest.json',publicKey:publicKey.export({type:'spki',format:'pem'})};
 fs.writeFileSync(path.join(root,'MODEL-UPDATE-SOURCE.json'),JSON.stringify(config));
 const release={schema:1,model:'perfumer-band',version:'1.1.0',compatibility:updates.COMPATIBILITY,assets:[
  {key:'band_checkpoint',size:4,sha256:sha('test'),url:'https://models.example.test/band.pt'},
  {key:'mace_model',size:44431951,sha256:settings.scienceFiles[1].sha256,url:'https://models.example.test/mace.model'},
  {key:'mace_norm',size:2360,sha256:settings.scienceFiles[2].sha256,url:'https://models.example.test/norm.npz'}]};
 const sign=value=>{const bytes=Buffer.from(JSON.stringify(value));return {payload:bytes.toString('base64'),signature:crypto.sign(null,bytes,privateKey).toString('base64')};};
 return {root,data:path.join(root,'profile data'),config,release,sign,trusted:updates._test.source(root)};
}
const response=data=>Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]),{statusCode:200,headers:{}});
test('no published source means disabled and zero network/process calls',async t=>{
 const f=fixture(t);fs.unlinkSync(path.join(f.root,'MODEL-UPDATE-SOURCE.json'));let called=false;
 const updater=updates.createUpdater({root:f.root,dataDir:f.data,requestImpl:()=>{called=true;throw Error('unexpected');}});
 assert.equal(updater.status().code,'NO_UPDATE_SOURCE');assert.equal((await updater.check()).state,'disabled');assert.equal((await updater.download()).state,'disabled');assert(!called);assert(!fs.existsSync(f.data));
});
test('signature binds exact payload bytes and rejects tampering or another publisher',t=>{
 const f=fixture(t),envelope=f.sign(f.release);assert.equal(updates._test.parseEnvelope(envelope,f.trusted).label,'Perfumer-band model v1.1');
 assert.throws(()=>updates._test.parseEnvelope({...envelope,payload:Buffer.from(JSON.stringify({...f.release,version:'8.0.0'})).toString('base64')},f.trusted),{code:'BAD_SIGNATURE'});
 const other=fixture(t);assert.throws(()=>updates._test.parseEnvelope(other.sign(f.release),f.trusted),{code:'BAD_SIGNATURE'});
});
test('publisher configuration refuses private keys and extra fields and returns canonical public PEM',t=>{
 const f=fixture(t),{privateKey}=crypto.generateKeyPairSync('ed25519');
 assert.throws(()=>updates._test.source(f.root,{...f.config,publicKey:privateKey.export({type:'pkcs8',format:'pem'})}),{code:'INVALID_SOURCE'});
 assert.throws(()=>updates._test.source(f.root,{...f.config,privateKey:'must never be packaged'}),{code:'INVALID_SOURCE'});
 const selected=updates._test.source(f.root);assert.equal(selected.publicKey,crypto.createPublicKey(f.config.publicKey).export({type:'spki',format:'pem'}));assert(!selected.publicKey.includes('PRIVATE'));
});
test('manifest rejects path fields, traversal versions, executable/extra assets and incompatible features',t=>{
 const f=fixture(t);for(const mutate of [r=>r.version='../escape',r=>r.assets[0].path='../evil.py',r=>r.assets[0].key='script',r=>r.assets.push(r.assets[0]),r=>r.assets[1].sha256='a'.repeat(64),r=>r.compatibility='different-network',r=>r.assets[0].size=2**40]){
  const release=structuredClone(f.release);mutate(release);assert.throws(()=>updates._test.parseEnvelope(f.sign(release),f.trusted));
 }
 for(const value of ['http://example.test/file','file:///etc/passwd','https://user:password@example.test/file','https://127.0.0.1/file','https://localhost/file'])assert.throws(()=>updates._test.publicURL(value),{code:'INVALID_SOURCE'});
});
test('check is data only and emits a real signed available version without selecting it',async t=>{
 const f=fixture(t);let validation=false;
 const updater=updates.createUpdater({root:f.root,dataDir:f.data,requestImpl:async()=>response(f.sign(f.release)),validateModel:()=>{validation=true;}});
 const result=await updater.check();assert.equal(result.state,'available');assert.equal(result.available.version,'1.1.0');assert.equal(result.selected.version,'bundled');assert(!validation);assert(!result.restartRequired);
});
test('canceling check aborts requests, releases operation lock and permits retry',async t=>{
 const f=fixture(t);let reached;const started=new Promise(resolve=>reached=resolve);let block=true;
 const updater=updates.createUpdater({root:f.root,dataDir:f.data,requestImpl:async(url,{signal})=>{if(!block)return response(f.sign(f.release));reached();return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true}));}});
 const pending=updater.check();await started;await assert.rejects(updater.check(),{code:'BUSY'});await updater.cancel();await pending;
 assert.equal(updater.status().state,'cancelled');assert(!fs.existsSync(path.join(f.data,'model-updates/operation.lock')));block=false;assert.equal((await updater.check()).state,'available');
});
test('bounded downloads resume, report byte progress, verify SHA256 and quarantine corrupt content',async t=>{
 const f=fixture(t),data=Buffer.from('actual checkpoint bytes'),file=path.join(f.root,'model.pt'),asset={url:'https://models.example.test/model.pt',size:data.length,sha256:sha(data)};const progress=[];
 fs.writeFileSync(file+'.partial',data.subarray(0,4));await updates._test.downloadAsset(asset,file,{onProgress:bytes=>progress.push(bytes),requestImpl:async(url,{headers})=>{
  assert.equal(headers.Range,'bytes=4-');return Object.assign(Readable.from([data.subarray(4)]),{statusCode:206,headers:{'content-range':`bytes 4-${data.length-1}/${data.length}`}});
 }});assert.deepEqual(fs.readFileSync(file),data);assert.equal(progress.at(-1),data.length);
 await assert.rejects(updates._test.downloadAsset({...asset,sha256:'0'.repeat(64)},path.join(f.root,'bad.pt'),{onProgress:()=>{},requestImpl:async()=>Object.assign(Readable.from([data]),{statusCode:200,headers:{}})}),{code:'ASSET_HASH'});
 assert(!fs.existsSync(path.join(f.root,'bad.pt')));assert(fs.readdirSync(f.root).some(name=>name.startsWith('bad.pt.partial.rejected-')));
});
test('an unverified or tampered release cannot activate and bundled selection remains available',async t=>{
 const f=fixture(t),updater=updates.createUpdater({root:f.root,dataDir:f.data});
 const result=await updater.select('1.1.0');assert.equal(result.state,'failed');assert.equal(result.selected.version,'bundled');
 assert.equal((await updater.select('bundled')).code,'SELECTION_SAVED');await assert.rejects(updater.select('../escape'),{code:'INVALID_MANIFEST'});
 const malicious=path.join(f.data,'model-updates/selection.json');fs.writeFileSync(malicious,JSON.stringify({version:'../../other'}));
 assert.equal(updates.resolveSelection(f.root,f.data).identity.version,'bundled');assert.equal(updates.resolveSelection(f.root,f.data).error.code,'SELECTION_INVALID');
});
test('cancelled asset streams keep only a partial file and resume without activating it',async t=>{
 const f=fixture(t),data=Buffer.from('checkpoint partial progress'),file=path.join(f.root,'cancelled.pt'),asset={url:'https://models.example.test/weights',size:data.length,sha256:sha(data)},controller=new AbortController();
 const stream=Object.assign(new PassThrough(),{statusCode:200,headers:{}});
 const pending=updates._test.downloadAsset(asset,file,{signal:controller.signal,onProgress:()=>{},requestImpl:async()=>stream});
 stream.write(data.subarray(0,8));await new Promise(resolve=>setTimeout(resolve,30));controller.abort();await assert.rejects(pending);
 assert(!fs.existsSync(file));assert.equal(fs.readFileSync(file+'.partial').length,8);
 await updates._test.downloadAsset(asset,file,{onProgress:()=>{},requestImpl:async(url,{headers})=>{
  assert.equal(headers.Range,'bytes=8-');return Object.assign(Readable.from([data.subarray(8)]),{statusCode:206,headers:{'content-range':`bytes 8-${data.length-1}/${data.length}`}});
 }});assert.deepEqual(fs.readFileSync(file),data);
});
test('managed storage refuses a junction instead of writing through it',t=>{
 const f=fixture(t),outside=path.join(f.root,'outside');fs.mkdirSync(outside);fs.mkdirSync(f.data);fs.symlinkSync(outside,path.join(f.data,'model-updates'),'junction');
 assert.throws(()=>updates.createUpdater({root:f.root,dataDir:f.data}),{code:'UNSAFE_PATH'});assert.deepEqual(fs.readdirSync(outside),[]);
});
test('same-sized changed model cannot activate; existing running environment remains unchanged',async t=>{
 const f=fixture(t),folder=path.join(f.data,'model-updates/versions/1.1.0');fs.mkdirSync(folder,{recursive:true});const envelope=f.sign(f.release);
 fs.writeFileSync(path.join(folder,'manifest.json'),JSON.stringify(envelope));fs.writeFileSync(path.join(folder,'verified.json'),JSON.stringify({manifestSHA256:sha(envelope.payload),compatibility:updates.COMPATIBILITY}));
 for(const asset of f.release.assets){const fd=fs.openSync(path.join(folder,updates._test.FILES[asset.key]),'w');fs.ftruncateSync(fd,asset.size);fs.closeSync(fd);}
 const before=settings.environment(f.root,f.data,{});const updater=updates.createUpdater({root:f.root,dataDir:f.data});const result=await updater.select('1.1.0');assert.equal(result.error.code,'ASSET_HASH');assert.equal(result.selected.version,'bundled');assert.equal(before.PERFUMER_BAND_RELEASE,undefined);
});
