/** Explicit local signed-fixture integration. Never publishes a model or contacts a service. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {Readable} from 'node:stream';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import updates from '../model-updates.cjs';
import settings from '../settings.cjs';
const repo=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const [runtime,models,output]=process.argv.slice(2).map(value=>path.resolve(value));
assert(runtime&&models&&output,'Pass prepared Python runtime, model directory and report output');
const fixture=fs.mkdtempSync(path.join(os.tmpdir(),'Perfumer scientific update ')),root=path.join(fixture,'app'),data=path.join(fixture,'profile data');
fs.mkdirSync(path.join(root,'runtime'),{recursive:true});
for(const [name,target] of [['runtime/python',runtime],['models',models],['agent',path.join(repo,'agent')],['band8-prediction',path.join(repo,'band8-prediction')],['band_package',path.join(repo,'band_package')]])fs.symlinkSync(target,path.join(root,name),'junction');
fs.writeFileSync(path.join(root,'SCIENCE-BUNDLE.json'),'{}');
const {publicKey,privateKey}=crypto.generateKeyPairSync('ed25519');
fs.writeFileSync(path.join(root,'MODEL-UPDATE-SOURCE.json'),JSON.stringify({manifestURL:'https://local-fixture.example.test/latest.json',publicKey:publicKey.export({type:'spki',format:'pem'})}));
const assets=settings.scienceFiles.map(item=>({key:item.key==='relax_model'?'mace_model':item.key,size:item.size,sha256:item.sha256,url:'https://local-fixture.example.test/'+item.key}));
const release={schema:1,model:'perfumer-band',version:'1.0.1',compatibility:updates.COMPATIBILITY,assets};
const bytes=Buffer.from(JSON.stringify(release)),envelope={payload:bytes.toString('base64'),signature:crypto.sign(null,bytes,privateKey).toString('base64')};
const original=settings.environment(root,data,{}),events=[];
const updater=updates.createUpdater({root,dataDir:data,onProgress:status=>{if(!events.some(e=>e.phase===status.phase)){events.push({phase:status.phase,state:status.state});console.log(status.phase);}},requestImpl:async(url,{headers}={})=>{
  if(url.endsWith('/latest.json'))return Object.assign(Readable.from([Buffer.from(JSON.stringify(envelope))]),{statusCode:200,headers:{}});
  const item=settings.scienceFiles.find(item=>url.endsWith('/'+item.key));assert(item);
  const start=headers?.Range?Number(headers.Range.match(/\d+/)[0]):0;
  return Object.assign(fs.createReadStream(path.join(models,path.basename(item.path)),{start}),{statusCode:start?206:200,headers:start?{'content-range':`bytes ${start}-${item.size-1}/${item.size}`}:{}});
}});
function pythonRun(code,env){return new Promise((resolve,reject)=>{const child=spawn(path.join(runtime,'python.exe'),['-B','-X','utf8','-c',code,path.join(repo,'agent/perfumer/python')],{env,windowsHide:true,stdio:['ignore','pipe','pipe']});let text='';child.stdout.on('data',d=>text+=d);child.stderr.on('data',d=>text+=d);const timer=setTimeout(()=>child.kill(),120000);child.once('error',reject);child.once('close',code=>{clearTimeout(timer);code===0?resolve(text):reject(Error(text));});});}
try{
 assert.equal((await updater.check()).state,'available');
 const downloaded=await updater.download();assert.equal(downloaded.state,'ready',JSON.stringify(downloaded.error));assert.equal(downloaded.selected.version,'bundled');
 const selected=await updater.select('1.0.1');assert.equal(selected.selected.version,'1.0.1');assert.equal(selected.restartRequired,true);
 const fresh=settings.environment(root,data,{});assert.notEqual(fresh.PERFUMER_BAND_CHECKPOINT,original.PERFUMER_BAND_CHECKPOINT);assert.equal(original.PERFUMER_BAND_RELEASE,undefined);
 assert(fresh.PERFUMER_BAND_CHECKPOINT.startsWith(data));assert.equal(fresh.PERFUMER_RELAX_MODEL,original.PERFUMER_RELAX_MODEL);
 Object.assign(fresh,{OMP_NUM_THREADS:'2',MKL_NUM_THREADS:'2',OPENBLAS_NUM_THREADS:'2'});
 const text=await pythonRun("import sys,json,torch;sys.path.insert(0,sys.argv[1]);torch.set_num_threads(2);from band_infer import predict_bands;from structures import to_structure;from ase.build import bulk;r=predict_bands(to_structure(bulk('Si','diamond',a=5.43)),kpath_frac=[[0,0,0]],n_kpoints=1);print('SCIENCE_RESULT='+json.dumps({'model_version':r['model_version'],'release':r['model_provenance']['model_release_version'],'checkpoint':r['model_provenance']['checkpoint'],'shape':[len(r['eigenvalues_ev']),len(r['eigenvalues_ev'][0]),len(r['eigenvalues_ev'][0][0])]}))",fresh);
 const science=JSON.parse(text.split(/\r?\n/).find(s=>s.startsWith('SCIENCE_RESULT=')).slice(15));assert.equal(science.model_version,'Perfumer-band model v1.0.1');assert.equal(science.release,'1.0.1');assert.deepEqual(science.shape,[1,1,12]);assert.equal(fs.realpathSync.native(science.checkpoint.path),fs.realpathSync.native(fresh.PERFUMER_BAND_CHECKPOINT));
 const restarted=updates.createUpdater({root,dataDir:data});assert.equal(restarted.status().current.version,'1.0.1');assert.equal(restarted.status().restartRequired,false);
 const reverted=await restarted.select('bundled');assert.equal(reverted.selected.version,'bundled');assert.equal(reverted.restartRequired,true);assert.equal(settings.environment(root,data,{}).PERFUMER_BAND_CHECKPOINT,original.PERFUMER_BAND_CHECKPOINT);
 const invalid=path.join(fixture,'invalid scientific checkpoint');fs.mkdirSync(invalid);const badBytes=Buffer.from('not a pytorch checkpoint');
 fs.writeFileSync(path.join(invalid,updates._test.FILES.band_checkpoint),badBytes);
 for(const key of ['mace_model','mace_norm'])fs.linkSync(path.join(models,path.basename(settings.scienceFiles.find(item=>item.key===(key==='mace_model'?'relax_model':key)).path)),path.join(invalid,updates._test.FILES[key]));
 const invalidRelease=structuredClone(release);Object.assign(invalidRelease.assets.find(asset=>asset.key==='band_checkpoint'),{size:badBytes.length,sha256:crypto.createHash('sha256').update(badBytes).digest('hex')});
 await assert.rejects(updates._test.validateScience({root,directory:invalid,release:invalidRelease}),{code:'VALIDATION_FAILED'});
 assert.equal(settings.environment(root,data,{}).PERFUMER_BAND_CHECKPOINT,original.PERFUMER_BAND_CHECKPOINT);
 fs.mkdirSync(output,{recursive:true});delete science.checkpoint.path;
 fs.writeFileSync(path.join(output,'model-update-science.json'),JSON.stringify({success:true,fixtureOnly:true,publishedUpdate:false,networkRequests:0,scientificPrediction:science,checks:['signed manifest','fixed three assets','size and SHA256','actual strict scientific load','explicit selection','restart environment overlay','old environment retained','finite silicon prediction','bundled rollback','actual invalid checkpoint rejected without selection change'],events},null,2)+'\n');
 console.log('PASS actual signed-fixture model installation, prediction, restart selection and rollback');
}finally{
 assert(fixture.startsWith(path.join(os.tmpdir(),'Perfumer scientific update ')));
 fs.rmSync(fixture,{recursive:true,force:true});
}
