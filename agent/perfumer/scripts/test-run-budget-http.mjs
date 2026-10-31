/** Full server lifecycle with a loopback SSE provider and frozen local files. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {newRunBudget} from '../src/run-budget.mjs';

const app=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'perfumer-budget-http-'));
let child,base,logs='',requests=0,mode='loop',inflight;
const fake=http.createServer(async(req,res)=>{
  const chunks=[];for await(const part of req)chunks.push(part);
  const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));requests++;
  assert.equal(req.url,'/v1/chat/completions');assert.equal(body.model,'budget-http-fixture');
  if(mode==='stall'){inflight=()=>res.end();return;}
  if(mode==='failure'){res.writeHead(503,{'content-type':'application/json'});res.end('{"error":{"message":"fixture outage"}}');return;}
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  const frame=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'fixture',choices:[{index:0,delta,finish_reason}]})+'\n\n');
  frame({role:'assistant'});frame({content:'Saved material progress.'});
  if(mode==='loop')frame({tool_calls:[{index:0,id:'read-'+requests,type:'function',
    function:{name:'read',arguments:JSON.stringify({path:'fixture.txt',offset:requests*20,limit:20})}}]});
  frame({},mode==='loop'?'tool_calls':'stop');
  // Deliberately omit usage: production must retain a conservative charge.
  res.end('data: [DONE]\n\n');
});
async function listen(server){await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));return server.address().port;}
async function api(route,body,expected=200){
  const response=await fetch(base+route,{signal:AbortSignal.timeout(10000),...(body===undefined?{}:{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})});
  const value=await response.json();assert.equal(response.status,expected,JSON.stringify(value));return value;
}
async function chat(body){
  const response=await fetch(base+'/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
    signal:AbortSignal.timeout(15000)});assert.equal(response.status,200,await (response.status!==200?response.text():Promise.resolve('')));
  return (await response.text()).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
}
async function start(){
  child=spawn(process.execPath,['src/server.mjs'],{cwd:app,windowsHide:true,stdio:['ignore','pipe','pipe'],
    env:{...process.env,PERFUMER_DATA_DIR:temporary,PERFUMER_HOST:'127.0.0.1',PERFUMER_PORT:new URL(base).port}});
  for(const stream of [child.stdout,child.stderr])stream.on('data',part=>{logs=(logs+part).slice(-16000);});
  for(let i=0;i<100;i++){try{await api('/api/meta');return;}catch{if(child.exitCode!==null)throw new Error(logs);await delay(50);}}
  throw new Error('Fixture server did not start. '+logs);
}
async function stop(){
  if(child&&child.exitCode===null&&child.signalCode===null){
    child.kill();await Promise.race([new Promise(resolve=>child.once('exit',resolve)),delay(5000)]);
  }
}
function seed(id,requestLimit=2){
  const session={id,title:'Budget fixture',title_source:'custom',created:Date.now(),updated:Date.now(),language:'en',
    messages:[],events:[],run:{id:'previous-'+id,status:'interrupted',seq:0,budget:newRunBudget({requestLimit})}};
  fs.writeFileSync(path.join(temporary,'sessions',id+'.json'),JSON.stringify(session));
  const workspace=path.join(temporary,'workspaces',id);fs.mkdirSync(workspace,{recursive:true});
  fs.writeFileSync(path.join(workspace,'fixture.txt'),Array.from({length:3000},(_,i)=>'line '+i).join('\n'));
}
try{
  const fakePort=await listen(fake),probe=http.createServer(),port=await listen(probe);await new Promise(resolve=>probe.close(resolve));
  base=`http://127.0.0.1:${port}`;fs.mkdirSync(path.join(temporary,'sessions'),{recursive:true});
  fs.writeFileSync(path.join(temporary,'config.json'),JSON.stringify({builtin:false,provider:'custom',
    base_url:`http://127.0.0.1:${fakePort}/v1`,model:'budget-http-fixture',api_key:'',ui_language:'en',
    context_length:65536,context_mode:'manual',max_output_tokens:512,memory_enabled:false}));
  seed('bounded');
  await start();
  const events=await chat({session:'bounded',message:'Read successive blocks.'});
  assert.equal(requests,2);assert.equal(events.at(-1).status,'budget_stopped');
  assert.equal(events.filter(event=>event.type==='tool_result').length,2);
  assert.equal(events.filter(event=>event.type==='error').length,0);
  assert(events.some(event=>event.type==='status'&&event.code==='RUN_BUDGET_EXHAUSTED'));
  let saved=await api('/api/sessions/bounded'),stoppedId=saved.run.id,originalBudget=saved.run.budget;
  assert.equal(originalBudget.requests_started,2);assert.equal(originalBudget.estimated_requests,2);
  assert.equal(originalBudget.pending.length,0);assert.equal(originalBudget.actual_requests,0);
  assert(saved.messages.filter(message=>message.role==='toolResult').length===2);
  const before=requests;
  assert.equal((await api('/api/chat',{session:'bounded',message:'retry'},409)).code,'RUN_BUDGET_CONTINUE_REQUIRED');
  assert.equal((await api('/api/chat',{session:'bounded',continue_run_id:'stale'},409)).code,'RUN_CHANGED');
  assert.equal((await api('/api/demo',{session:'bounded',example:'GeSi'},409)).code,'RUN_BUDGET_CONTINUE_REQUIRED');
  assert.equal(requests,before);
  console.log('PASS HTTP loop stops at two requests, preserves results, exposes budget events, rejects implicit/stale/demo continuation.');

  await stop();await start();saved=await api('/api/sessions/bounded');
  assert.equal(saved.run.status,'budget_stopped');assert.deepEqual(saved.run.budget,originalBudget);
  assert.equal(requests,before);assert.equal((await api('/api/chat',{session:'bounded',message:'retry'},409)).code,'RUN_BUDGET_CONTINUE_REQUIRED');
  mode='finish';
  const continued=await chat({session:'bounded',message:'Summarize the existing results without recalculating.',continue_run_id:stoppedId});
  assert.equal(continued.at(-1).status,'completed');saved=await api('/api/sessions/bounded');
  assert.equal(saved.run.budget.task_id,originalBudget.task_id);assert.equal(saved.run.budget.requests_started,3);
  assert.equal(saved.run.budget.request_limit,258);assert.equal(saved.run.budget.grants,2);
  assert(saved.run.budget.tokens_charged>originalBudget.tokens_charged);
  assert.equal(saved.run.budget.token_limit,originalBudget.tokens_charged+800_000_000);
  assert.equal((await api('/api/chat',{session:'bounded',continue_run_id:stoppedId},409)).code,'RUN_CHANGED');
  const newTask=await chat({session:'bounded',message:'A separate new request.'});
  assert.equal(newTask.at(-1).run.budget.requests_started,1);
  assert.notEqual(newTask.at(-1).run.budget.task_id,originalBudget.task_id);
  console.log('PASS process restart is inert, explicit continuation preserves cumulative usage, stale repeats are denied, completed tasks start a fresh ledger.');

  seed('outage',2);mode='failure';
  const outage=await chat({session:'outage',message:'Try the provider once.'});
  assert.equal(outage.at(-1).status,'failed');saved=await api('/api/sessions/outage');
  assert.equal(saved.run.budget.requests_started,1);assert(saved.run.budget.tokens_charged>0);
  const outageTask=saved.run.budget.task_id;const charged=saved.run.budget.tokens_charged;
  mode='loop';const retry=await chat({session:'outage',message:'Retry after the provider outage.'});
  assert.equal(retry.at(-1).status,'budget_stopped');saved=await api('/api/sessions/outage');
  assert.equal(saved.run.budget.task_id,outageTask);assert.equal(saved.run.budget.requests_started,2);
  assert(saved.run.budget.tokens_charged>charged);
  console.log('PASS provider failure uses one request with no SDK retry; manual retry keeps the original task allowance.');

  seed('crash',1);mode='stall';inflight=undefined;
  const pending=chat({session:'crash',message:'Begin a request that will be interrupted.'}).catch(()=>null);
  for(let i=0;i<100&&!inflight;i++)await delay(20);
  assert(inflight,'Mock request reached the provider.');
  const diskBefore=JSON.parse(fs.readFileSync(path.join(temporary,'sessions','crash.json'),'utf8'));
  assert.equal(diskBefore.run.budget.requests_started,1);assert.equal(diskBefore.run.budget.pending.length,1);
  const crashCharge=diskBefore.run.budget.tokens_charged;assert(crashCharge>0);
  await stop();inflight();await pending;await start();mode='finish';
  saved=await api('/api/sessions/crash');assert.equal(saved.run.status,'interrupted');
  assert.equal(saved.run.budget.tokens_charged,crashCharge);
  const beforeRetry=requests;
  const recovered=await chat({session:'crash',message:'Retry the interrupted request.'});
  assert.equal(recovered.at(-1).status,'budget_stopped');assert.equal(requests,beforeRetry);
  assert.equal(recovered.at(-1).run.budget.pending.length,1);
  console.log('PASS durable predispatch reservations survive a killed server; restart/retry makes no extra provider request beyond the original allowance.');
  console.log('PASS all isolated run-budget HTTP checks; no real LLM, user profile, QE job or installed desktop was touched.');
}catch(error){console.error(error.stack||error);if(logs)console.error(logs);process.exitCode=1;}
finally{
  await stop();fake.closeAllConnections();await new Promise(resolve=>fake.close(resolve));
  assert.equal(path.dirname(path.resolve(temporary)),path.resolve(os.tmpdir()));
  assert(path.basename(temporary).startsWith('perfumer-budget-http-'));
  if(!child||child.exitCode!==null||child.signalCode!==null)fs.rmSync(temporary,{recursive:true,force:true});
}
