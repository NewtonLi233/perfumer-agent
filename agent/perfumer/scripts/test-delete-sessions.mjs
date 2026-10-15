/** Permanent-deletion regressions; only isolated temporary files/processes. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {deleteSessionPermanently,isSessionDeleted,archiveSession} from '../src/storage.mjs';
import {RunManager,atomicSaveSession} from '../src/runs.mjs';

const appRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'perfumer-delete-test-'));
const sessions=path.join(root,'sessions'),workspaces=path.join(root,'workspaces');
fs.mkdirSync(sessions,{recursive:true});fs.mkdirSync(workspaces,{recursive:true});
const children=[];let app,logs='',base='';
function fixture(id,{archived=false,run=null,workspace=true}={}){
  const session={id,title:'PRIVATE_TITLE_'+id,created:1,updated:2,language:'en',memory:{enabled:true,notes:'PRIVATE_MEMORY'},
    messages:[{role:'user',content:'PRIVATE_MESSAGE'}],events:[{type:'user',text:'PRIVATE_REQUEST'}],...(run?{run}:{})};
  const directory=archived?path.join(sessions,'archive'):sessions;
  fs.mkdirSync(directory,{recursive:true});fs.writeFileSync(path.join(directory,id+'.json'),JSON.stringify(session));
  if(workspace){fs.mkdirSync(path.join(workspaces,id,'uploads'),{recursive:true});fs.writeFileSync(path.join(workspaces,id,'uploads','中文 WSe2.cif'),'PRIVATE_CIF');}
  return session;
}
function gone(id){
  for(const file of [path.join(sessions,id+'.json'),path.join(sessions,'archive',id+'.json'),path.join(workspaces,id)])assert(!fs.existsSync(file),file);
  const marker=JSON.parse(fs.readFileSync(path.join(sessions,'.deleted',id+'.json'),'utf8'));
  assert.deepEqual(Object.keys(marker).sort(),['deleted_at','id']);assert.equal(marker.id,id);assert(Number.isFinite(marker.deleted_at));
}
function storageDelete(id,options){return deleteSessionPermanently(sessions,workspaces,id,options);}
function failure(action,code){assert.throws(action,error=>error.code===code);}
async function stop(child){if(child&&child.exitCode===null&&child.signalCode===null){const exited=new Promise(resolve=>child.once('exit',resolve));child.kill();await exited;}}
async function fakeWorker(workspace){
  // A harmless Node process with the same distinctive worker/job path arguments.
  const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)','--',path.join(root,'worker.py'),path.join(workspace,'job-probe.json')],
    {windowsHide:true,stdio:'ignore'});children.push(child);await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});return child;
}
async function request(url,{method='GET',body,expected=200}={}){
  const response=await fetch(base+url,{method,signal:AbortSignal.timeout(30000),...(body===undefined?{}:
    {headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})});
  const value=await response.json();assert.equal(response.status,expected,JSON.stringify(value));return value;
}
const remove=id=>request('/api/sessions/'+id+'/permanent',{method:'DELETE',body:{confirm:true}});
function slowPost(url,first,last){
  let req;
  const result=new Promise((resolve,reject)=>{
    req=http.request(base+url,{method:'POST',headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(first+last)}},res=>{
      const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks).toString())}));});
    req.on('error',reject);req.write(first);
  });
  return {finish:()=>req.end(last),result};
}

try{
  fixture('neighbor');const neighbor=fs.readFileSync(path.join(sessions,'neighbor.json'),'utf8');
  fixture('normal');fixture('normal',{archived:true});
  fs.writeFileSync(path.join(sessions,'normal.json.abc123.tmp'),'PRIVATE_TEMP');
  fs.writeFileSync(path.join(sessions,'.normal.123.abc-def.tmp'),'PRIVATE_TEMP');
  assert.deepEqual(storageDelete('normal'),{ok:true,id:'normal',deleted:true,files_deleted:true});gone('normal');
  assert(!fs.existsSync(path.join(sessions,'normal.json.abc123.tmp')));assert(!fs.existsSync(path.join(sessions,'.normal.123.abc-def.tmp')));
  assert.equal(storageDelete('normal').deleted,true,'Repeated deletion is idempotent');
  assert.equal(fs.readFileSync(path.join(sessions,'neighbor.json'),'utf8'),neighbor);
  assert.equal(fs.readFileSync(path.join(workspaces,'neighbor/uploads/中文 WSe2.cif'),'utf8'),'PRIVATE_CIF');
  fixture('archived',{archived:true});storageDelete('archived');gone('archived');
  for(const id of ['../neighbor','..','/neighbor','a/b','a\\b',''])failure(()=>storageDelete(id),'INVALID_SESSION_ID');
  failure(()=>storageDelete('missing'),'SESSION_NOT_FOUND');
  failure(()=>deleteSessionPermanently(sessions,sessions,'neighbor'),'OVERLAPPING_STORAGE_ROOTS');
  console.log('PASS exact normal/archive/workspace/temp deletion, content-free tombstone, idempotency and neighbor isolation');

  const outside=path.join(root,'outside');fs.mkdirSync(outside);fs.writeFileSync(path.join(outside,'sentinel'),'KEEP');
  fixture('linked',{workspace:false});fs.symlinkSync(outside,path.join(workspaces,'linked'),process.platform==='win32'?'junction':'dir');
  failure(()=>storageDelete('linked'),'LINKED_STORAGE_PATH');assert(!isSessionDeleted(sessions,'linked'));
  fixture('nested_link');fs.symlinkSync(outside,path.join(workspaces,'nested_link','redirect'),process.platform==='win32'?'junction':'dir');
  failure(()=>storageDelete('nested_link'),'LINKED_STORAGE_PATH');assert(!isSessionDeleted(sessions,'nested_link'));
  const rootLink=path.join(root,'linked-root');fs.symlinkSync(workspaces,rootLink,process.platform==='win32'?'junction':'dir');
  failure(()=>deleteSessionPermanently(sessions,rootLink,'neighbor'),'LINKED_STORAGE_PATH');
  assert.equal(fs.readFileSync(path.join(outside,'sentinel'),'utf8'),'KEEP');
  console.log('PASS root/workspace/nested junction rejection before any deletion');

  fixture('partial');const blocked=path.join(workspaces,'partial/uploads/中文 WSe2.cif'),unlink=fs.unlinkSync;
  fs.unlinkSync=function(file,...args){if(path.resolve(file)===blocked)throw Object.assign(new Error('fixture locked file'),{code:'EACCES'});return unlink.call(this,file,...args);};
  try{failure(()=>storageDelete('partial'),'SESSION_DELETE_INCOMPLETE');}finally{fs.unlinkSync=unlink;}
  assert(isSessionDeleted(sessions,'partial'));assert(fs.existsSync(blocked));storageDelete('partial');gone('partial');
  for(const status of ['queued','running','cancelling']){
    fixture('state_'+status,{run:{id:'run-'+status,status},workspace:false});failure(()=>storageDelete('state_'+status),'SESSION_ACTIVE');
    assert(!isSessionDeleted(sessions,'state_'+status));
  }
  console.log('PASS failed cleanup remains retryable and active statuses are never deleted');

  fixture('orphan',{run:{id:'old',status:'interrupted'}});
  const worker=await fakeWorker(path.join(workspaces,'orphan'));
  failure(()=>storageDelete('orphan'),'SESSION_WORKER_ACTIVE');assert(!isSessionDeleted(sessions,'orphan'));
  await stop(worker);storageDelete('orphan');gone('orphan');
  fixture('shortid');const other=await fakeWorker(path.join(workspaces,'shortid_extra'));
  storageDelete('shortid');gone('shortid');assert.equal(other.exitCode,null);await stop(other);
  console.log('PASS live orphan worker protection, exact workspace boundary and no process termination by deletion');

  const manager=new RunManager({sessionsRoot:sessions,flushIntervalMs:20});
  const run=manager.start(fixture('cached',{workspace:false}));
  const subscription=run.subscribe(0);
  manager.saveSession=()=>{throw Object.assign(new Error('fixture persistence failure'),{code:'EACCES'});};
  assert.throws(()=>run.finish('completed'),/fixture persistence failure/);
  assert.equal(run.active,false);assert.equal(run.dirty,true);
  storageDelete('cached',{terminalRun:run.state});manager.forget('cached');gone('cached');
  assert.equal(manager.activeRuns.has('cached'),false);assert.equal(manager.retainedRuns.has('cached'),false);
  assert.equal(run.timer,null);assert.equal(run.session.events.length,0);
  assert.deepEqual(await subscription.next(),{done:true,value:undefined});
  manager.saveSession=data=>atomicSaveSession(sessions,data);
  run.append({type:'llm_delta',text:'MUST_NOT_RETURN'});run.flush();await delay(60);gone('cached');
  failure(()=>manager.get('cached'),'SESSION_DELETED');
  failure(()=>manager.start({id:'cached',events:[]}),'SESSION_DELETED');
  failure(()=>atomicSaveSession(sessions,{id:'cached',events:[]}),'SESSION_DELETED');
  console.log('PASS terminal dirty cache, retained stream and delayed-save invalidation');

  // Completed historical fixtures can be read normally; all model requests are
  // blocked in the isolated application, including stale chat/demo attempts.
  const bootstrap=path.join(root,'block-upstream.mjs');
  fs.writeFileSync(bootstrap,`import {setLocalModelFetchFactoryForTests} from ${JSON.stringify(pathToFileURL(path.join(appRoot,'src/local-model-transport.mjs')).href)};globalThis.fetch=async()=>{throw new Error('No upstream requests in delete tests')};setLocalModelFetchFactoryForTests(()=>globalThis.fetch);`);
  const probe=net.createServer();await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve));
  const port=probe.address().port;await new Promise(resolve=>probe.close(resolve));base=`http://127.0.0.1:${port}`;
  app=spawn(process.execPath,['--import',pathToFileURL(bootstrap).href,'src/server.mjs'],{cwd:appRoot,windowsHide:true,
    env:{...process.env,PERFUMER_DATA_DIR:root,PERFUMER_PORT:String(port),PERFUMER_HOST:'127.0.0.1'},stdio:['ignore','pipe','pipe']});children.push(app);
  for(const stream of [app.stdout,app.stderr])stream.on('data',chunk=>{logs=(logs+String(chunk)).slice(-12000);});
  let ready=false;for(let i=0;i<100;i++){if(app.exitCode!==null)throw new Error(logs);try{await request('/api/sessions');ready=true;break;}catch{await delay(100);}}
  assert(ready,'Test server did not become ready');
  fixture('http', {run:{id:'completed-run',status:'completed',seq:0}});
  await request('/api/sessions/http');await request('/api/sessions/http/memory');
  for(const body of [{},{confirm:false},{confirm:'true'},null])await request('/api/sessions/http/permanent',{method:'DELETE',body,expected:400});
  assert(fs.existsSync(path.join(sessions,'http.json')));
  assert.equal((await remove('http')).files_deleted,true);gone('http');assert.equal((await remove('http')).deleted,true);
  for(const url of ['/api/sessions/http','/api/sessions/http/memory','/api/sessions/http/events','/api/sessions/http/export',
    '/artifacts/http/uploads/'+encodeURIComponent('中文 WSe2.cif')])await request(url,{expected:410});
  for(const endpoint of ['/api/chat','/api/demo'])await request(endpoint,{method:'POST',body:{session:'http',message:'Stale client',example:'GeSi'},expected:410});
  await request('/api/upload?session=http&name=stale.cif',{method:'POST',body:{data:'stale'},expected:410});
  await request('/api/sessions/http/memory',{method:'POST',body:{notes:'stale'},expected:410});
  await request('/api/sessions/http/restore',{method:'POST',body:{},expected:410});
  gone('http');
  assert(!(await request('/api/sessions')).some(item=>item.id==='http'));
  fixture('http_archive');archiveSession(sessions,'http_archive');await remove('http_archive');gone('http_archive');
  assert(!(await request('/api/archives')).some(item=>item.id==='http_archive'));
  await request('/api/sessions/never_existed/permanent',{method:'DELETE',body:{confirm:true},expected:404});
  await request('/api/sessions/bad%2Fid/permanent',{method:'DELETE',body:{confirm:true},expected:400});
  for(const status of ['queued','running','cancelling']){
    const id='http_'+status;fixture(id,{run:{id:'run-'+status,status},workspace:false});
    await request('/api/sessions/'+id+'/permanent',{method:'DELETE',body:{confirm:true},expected:409});
    assert(fs.existsSync(path.join(sessions,id+'.json')));
  }
  console.log('PASS permanent-delete HTTP confirmation, archive support, active rejection and all stale access/write endpoints');

  for(const mode of ['upload','memory']){
    const id='slow_'+mode;fixture(id);
    const url=mode==='upload'?'/api/upload?session='+id+'&name=late.cif':'/api/sessions/'+id+'/memory';
    const slow=slowPost(url,'{"notes":"','LATE_PRIVATE_DATA"}');
    await delay(150);await remove(id);slow.finish();
    const response=await slow.result;assert.equal(response.status,410,JSON.stringify(response));gone(id);
  }
  // A failed cleanup marker must still block normalized/traversal artifact URLs.
  const partialId='incomplete';fixture(partialId);
  fs.writeFileSync(path.join(sessions,'.deleted',partialId+'.json'),JSON.stringify({id:partialId,deleted_at:Date.now()}));
  await request('/artifacts/incomplete/uploads/'+encodeURIComponent('中文 WSe2.cif'),{expected:410});
  for(const url of ['/artifacts/neighbor%2F..%2Fincomplete/uploads/file','/artifacts/neighbor%5C..%5Cincomplete/uploads/file'])await request(url,{expected:400});
  await remove(partialId);gone(partialId);
  console.log('PASS slow-body races, inaccessible partial cleanup and encoded artifact-path bypass rejection');

  await stop(app);
  app=spawn(process.execPath,['--import',pathToFileURL(bootstrap).href,'src/server.mjs'],{cwd:appRoot,windowsHide:true,
    env:{...process.env,PERFUMER_DATA_DIR:root,PERFUMER_PORT:String(port),PERFUMER_HOST:'127.0.0.1'},stdio:'ignore'});children.push(app);
  let restarted=false;for(let i=0;i<100;i++){try{await request('/api/sessions');restarted=true;break;}catch{await delay(100);}}
  assert(restarted);await request('/api/sessions/http',{expected:410});await request('/api/chat',{method:'POST',body:{session:'http',message:'stale after restart'},expected:410});
  assert.equal((await remove('http')).deleted,true);gone('http');
  console.log('PASS tombstones survive server restart without retaining conversation contents');
}catch(error){if(logs)console.error(logs);throw error;}
finally{
  for(const child of children)await stop(child);
  assert.equal(path.dirname(path.resolve(root)),path.resolve(os.tmpdir()));assert(path.basename(root).startsWith('perfumer-delete-test-'));
  fs.rmSync(root,{recursive:true,force:true});
}
