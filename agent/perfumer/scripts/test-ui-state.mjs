import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {once} from 'node:events';
import {testOutputRoot} from './test-paths.mjs';
import {UIStateStore,MAX_UI_SELECTIONS} from '../src/ui-state.mjs';

fs.mkdirSync(testOutputRoot,{recursive:true});
const root=fs.mkdtempSync(path.join(testOutputRoot,'ui-state-'));
const profile=path.join(root,'profile'),app=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const token='ui-state-test-'+process.pid;
const reports=[];let child,base,logs='';
function pass(name){reports.push(name);console.log('PASS '+name);}
async function start(){
  child=spawn(process.execPath,['src/server.mjs'],{cwd:app,windowsHide:true,stdio:['ignore','pipe','pipe','ipc'],env:{...process.env,PERFUMER_DATA_DIR:profile,PERFUMER_DESKTOP:'1',PERFUMER_DESKTOP_TOKEN:token,PERFUMER_HOST:'127.0.0.1',PERFUMER_PORT:'0'}});
  child.stdout.on('data',data=>logs+=data);child.stderr.on('data',data=>logs+=data);
  const ready=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Server startup timed out: '+logs)),15000);
    child.once('error',error=>{clearTimeout(timer);reject(error);});
    child.once('exit',code=>{clearTimeout(timer);reject(Error('Server exited '+code+': '+logs));});
    child.on('message',message=>{if(message.type==='ready'){clearTimeout(timer);resolve(message);}});
  });
  base='http://127.0.0.1:'+ready.port;
}
async function stop(){if(child&&child.exitCode===null){const exited=once(child,'exit');child.kill();await exited;}}
async function api(route,{body,method=body===undefined?'GET':'POST',status=200,authenticated=true}={}){
  const response=await fetch(base+route,{method,headers:{'Content-Type':'application/json',...(authenticated?{'x-perfumer-desktop-token':token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(15000)});
  const value=await response.json();assert.equal(response.status,status,JSON.stringify(value));return value;
}
let state;
const update=async patch=>(state=await api('/api/ui-state',{body:{expected_revision:state.revision,...patch}}));
try{
  await start();
  state=await api('/api/ui-state');assert.deepEqual(state,{selectedSession:null,selectedResults:{},selectedResultViews:{},revision:0});
  await api('/api/ui-state',{authenticated:false,status:403});
  await api('/api/ui-state',{authenticated:false,body:{expected_revision:0,selectedSession:null},status:403});
  const a=await api('/api/sessions',{body:{title:'材料 A'},status:201}),b=await api('/api/sessions',{body:{title:'材料 B'},status:201});
  await update({selectedSession:a.id,selectedResults:{[a.id]:'result/材料-A:band'}});
  const aRevision=state.revision;
  await update({selectedSession:b.id,selectedResults:{[b.id]:'result-B:relax'}});
  assert.equal(state.selectedResults[a.id],'result/材料-A:band');
  const conflict=await api('/api/ui-state',{body:{expected_revision:aRevision,selectedSession:a.id},status:409});
  assert.equal(conflict.state.selectedSession,b.id);assert.equal(conflict.code,'UI_STATE_CONFLICT');
  pass('Desktop authentication, separate session result selections and revision conflicts');

  // Simulate a request begun earlier whose body arrives after a newer selection.
  const oldBody=JSON.stringify({expected_revision:state.revision,selectedSession:a.id});
  let delayed;
  const lateResponse=new Promise((resolve,reject)=>{
    delayed=http.request(base+'/api/ui-state',{method:'POST',headers:{'x-perfumer-desktop-token':token,'Content-Type':'application/json','Content-Length':Buffer.byteLength(oldBody)}},response=>{
      const parts=[];response.on('data',part=>parts.push(part));response.on('end',()=>resolve({status:response.statusCode,value:JSON.parse(Buffer.concat(parts))}));});
    delayed.on('error',reject);delayed.write(oldBody.slice(0,5));
  });
  await update({selectedSession:null});delayed.end(oldBody.slice(5));
  const late=await lateResponse;assert.equal(late.status,409);assert.equal(late.value.state.selectedSession,null);
  assert.equal((await api('/api/ui-state')).selectedSession,null);
  await update({selectedSession:a.id});
  const beforeRestart=state,oldPort=base;await stop();await start();
  assert.notEqual(base,oldPort);state=await api('/api/ui-state');assert.deepEqual(state,beforeRestart);
  pass('Slow old request cannot override New chat; random-port restart restores active session and both materials');

  for(const selectedSession of ['../outside','x'.repeat(121),17])await api('/api/ui-state',{body:{expected_revision:state.revision,selectedSession},status:400});
  await api('/api/ui-state',{body:{expected_revision:state.revision,selectedSession:'not-created'},status:404});
  for(const selectedResults of [{[a.id]:'x'.repeat(513)},{[a.id]:'bad\nvalue'},[],{[a.id]:42}])
    await api('/api/ui-state',{body:{expected_revision:state.revision,selectedResults},status:400});
  await api('/api/ui-state',{body:{expected_revision:state.revision,api_key:'forbidden',selectedSession:a.id},status:400});
  assert.deepEqual(await api('/api/ui-state'),state);
  pass('Session IDs, missing sessions, result lengths/control characters and non-presentation fields rejected atomically');

  await api('/api/sessions/'+a.id,{method:'DELETE'});state=await api('/api/ui-state');
  assert.equal(state.selectedSession,null);assert(!Object.hasOwn(state.selectedResults,a.id));assert.equal(state.selectedResults[b.id],'result-B:relax');
  await api('/api/ui-state',{body:{expected_revision:state.revision,selectedSession:a.id},status:404});
  await api('/api/sessions/'+a.id+'/restore',{body:{}});await update({selectedSession:a.id,selectedResults:{[a.id]:'restored'}});
  await api('/api/sessions/'+a.id+'/permanent',{method:'DELETE',body:{confirm:true}});state=await api('/api/ui-state');
  assert.equal(state.selectedSession,null);assert(!Object.hasOwn(state.selectedResults,a.id));
  await api('/api/ui-state',{body:{expected_revision:state.revision,selectedResults:{[a.id]:'cannot-revive'}},status:404});
  await update({selectedSession:b.id,selectedResults:{[b.id]:null}});assert.deepEqual(state.selectedResults,{});
  await update({selectedSession:null});await stop();await start();assert.equal((await api('/api/ui-state')).selectedSession,null);
  pass('Archive, restore, permanent deletion, result clearing and explicit New chat remain correct after restart');

  const isolatedRoot=path.join(root,'isolated'),sessionsRoot=path.join(isolatedRoot,'sessions');fs.mkdirSync(sessionsRoot,{recursive:true});
  const isolated=new UIStateStore({dataRoot:isolatedRoot,sessionsRoot});assert.deepEqual(isolated.get(),{selectedSession:null,selectedResults:{},selectedResultViews:{},revision:0});
  const patch={};for(let i=0;i<=MAX_UI_SELECTIONS;i++){const id='selection'+i;fs.writeFileSync(path.join(sessionsRoot,id+'.json'),'{}');patch[id]='r'+i;}
  assert.throws(()=>isolated.update({expected_revision:0,selectedResults:patch}),/Too many/);assert.equal(isolated.get().revision,0);
  fs.writeFileSync(path.join(sessionsRoot,'__proto__.json'),'{}');
  const proto=JSON.parse('{"__proto__":"opaque-result"}');isolated.update({expected_revision:0,selectedResults:proto});
  assert.equal(Object.getOwnPropertyDescriptor(isolated.get().selectedResults,'__proto__').value,'opaque-result');
  assert.equal(Object.prototype['opaque-result'],undefined);
  pass('Independent profiles, bounded selection count and prototype-like valid IDs');
  fs.writeFileSync(path.join(testOutputRoot,'ui-state-report.json'),JSON.stringify({passed:true,tests:reports,real_api_requests:0,profile:root},null,2));
}finally{await stop();}
