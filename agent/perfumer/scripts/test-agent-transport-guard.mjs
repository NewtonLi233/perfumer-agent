import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {createLocalModelFetch,LOCAL_MODEL_WAIT_MS,LOCAL_MODEL_TOTAL_MS} from '../src/local-model-transport.mjs';
import {createToolLoopGuard,toolCallKey} from '../src/tool-loop-guard.mjs';
import {createShellNetworkGuard,hasDirectShellNetworkOperation} from '../src/tool-network-guard.mjs';
import {Agent} from '@earendil-works/pi-agent-core';
import {Type} from '@earendil-works/pi-ai';
import {openAICompletionsApi} from '@earendil-works/pi-ai/api/openai-completions.lazy';

let passed=0;
async function test(name,fn){await fn();passed++;console.log('PASS '+name);}
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const sockets=new Set();
const server=http.createServer((req,res)=>{
  const url=new URL(req.url,'http://localhost');
  const send=()=>{if(!res.destroyed){res.writeHead(200,{'Content-Type':'text/plain'});res.end('ok');}};
  if(url.pathname==='/headers')setTimeout(send,80);
  else if(url.pathname==='/idle'){res.writeHead(200,{'Content-Type':'text/plain'});res.flushHeaders();}
  else if(url.pathname==='/chunks'){
    res.writeHead(200,{'Content-Type':'text/plain'});res.write('a');
    setTimeout(()=>{if(!res.destroyed)res.write('b');},35);
    setTimeout(()=>{if(!res.destroyed)res.end('c');},70);
  } else if(url.pathname==='/truncated'){
    res.writeHead(200,{'Content-Length':'10'});res.write('a');setTimeout(()=>res.destroy(),15);
  } else if(url.pathname==='/empty'){res.writeHead(204);res.end();}
  else if(url.pathname==='/v1/chat/completions'){
    let raw='';req.on('data',chunk=>raw+=chunk);req.on('end',()=>{
      const body=JSON.parse(raw);assert.equal(body.model,'test-context-258048');
      setTimeout(()=>{
        if(res.destroyed)return;
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.write('data: '+JSON.stringify({id:'fake',object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',content:'Ready'},finish_reason:null}]})+'\n\n');
        setTimeout(()=>{if(!res.destroyed)res.end('data: '+JSON.stringify({id:'fake',object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');},40);
      },80);
    });
  } else send();
});
server.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});
server.listen(0,'127.0.0.1');await once(server,'listening');
const baseUrl=`http://127.0.0.1:${server.address().port}`;
const make=(opts={})=>createLocalModelFetch({baseUrl,headerTimeoutMs:200,idleTimeoutMs:200,totalTimeoutMs:2000,...opts});
try {
  await test('production budgets preserve long prefill and streaming waits',()=>{
    assert.equal(LOCAL_MODEL_WAIT_MS,900000);assert.equal(LOCAL_MODEL_TOTAL_MS,3600000);
  });
  await test('delayed headers use native HTTP, not global fetch',async()=>{
    const previous=globalThis.fetch;globalThis.fetch=()=>{throw new Error('global fetch must not run');};
    try{assert.equal(await(await make()(baseUrl+'/headers')).text(),'ok');}finally{globalThis.fetch=previous;}
  });
  await test('header timeout preserves phase and error code',async()=>{
    let diagnostic;
    await assert.rejects(make({headerTimeoutMs:25,onDiagnostic:d=>diagnostic=d})(baseUrl+'/headers'),e=>e.code==='LLM_HEADERS_TIMEOUT');
    assert.equal(diagnostic.phase,'waiting_for_headers');assert.equal(diagnostic.endpoint,baseUrl+'/headers');
  });
  await test('stream idle timeout applies after headers',async()=>{
    let diagnostic;const response=await make({idleTimeoutMs:25,onDiagnostic:d=>diagnostic=d})(baseUrl+'/idle');
    await assert.rejects(response.text(),e=>e.code==='LLM_STREAM_IDLE_TIMEOUT');assert.equal(diagnostic.phase,'waiting_for_body');
  });
  await test('stream data resets idle deadline',async()=>{
    assert.equal(await(await make({idleTimeoutMs:60})(baseUrl+'/chunks')).text(),'abc');
  });
  await test('cancel while awaiting headers is prompt and diagnosed',async()=>{
    let diagnostic;const abort=new AbortController(),started=Date.now();
    const pending=make({onDiagnostic:d=>diagnostic=d})(baseUrl+'/headers',{signal:abort.signal});
    setTimeout(()=>abort.abort(new Error('test stop')),15);
    await assert.rejects(pending,e=>e.name==='AbortError');assert.ok(Date.now()-started<150);assert.equal(diagnostic.code,'LLM_REQUEST_CANCELLED');
  });
  await test('cancel stream closes body promptly',async()=>{
    const abort=new AbortController();const response=await make()(baseUrl+'/idle',{signal:abort.signal});
    const pending=response.text();abort.abort();await assert.rejects(pending,e=>e.name==='AbortError');
  });
  await test('total bound stops an otherwise non-idle stream',async()=>{
    const response=await make({idleTimeoutMs:200,totalTimeoutMs:50})(baseUrl+'/chunks');
    await assert.rejects(response.text(),e=>e.code==='LLM_TOTAL_TIMEOUT');
  });
  await test('partial disconnect is an error, not successful EOF',async()=>{
    const response=await make()(baseUrl+'/truncated');await assert.rejects(response.text(),/closed|failed/);
  });
  await test('empty responses and origin isolation',async()=>{
    const response=await make()(baseUrl+'/empty');assert.equal(response.status,204);assert.equal(await response.text(),'');
    await assert.rejects(make()('http://example.com/v1/chat/completions'),/another origin/);
  });
  await test('pi-ai receives delayed SSE over the custom transport',async()=>{
    const model={id:'test-context-258048',name:'test',api:'openai-completions',provider:'perfumer',baseUrl:baseUrl+'/v1',reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:258048,maxTokens:100};
    const stream=openAICompletionsApi().streamSimple(model,{systemPrompt:'Reply briefly',messages:[{role:'user',content:'Ready?',timestamp:Date.now()}]},
      {apiKey:'test-local',fetch:make(),timeoutMs:2000,maxRetries:0});
    const result=await stream.result();assert.equal(result.stopReason,'stop');assert.equal(result.content[0].text,'Ready');assert.equal(model.contextWindow,258048);
  });
} finally {
  for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve));
}

const result=text=>({content:[{type:'text',text}],details:{elapsed_ms:Math.random()}});
const call=(guard,name,args,text,isError=false)=>guard.afterToolCall({toolCall:{name},args,result:result(text),isError});
await test('normalized arguments and three identical failures terminate',()=>{
  const guard=createToolLoopGuard();assert.equal(toolCallKey('x',{b:2,a:1}),toolCallKey('x',{a:1,b:2}));
  assert.equal(call(guard,'bash',{command:'curl route'},'no Route matched',true),undefined);
  assert.equal(call(guard,'bash',{command:'curl route'},'no Route matched',true),undefined);
  assert.equal(call(guard,'bash',{command:'curl route'},'no Route matched',true).terminate,true);
  assert.equal(guard.failure.code,'TOOL_LOOP_GUARD');assert.equal(guard.beforeToolCall().terminate,true);
});
await test('shell success containing identical API failure is also no progress',()=>{
  const guard=createToolLoopGuard();for(let i=0;i<3;i++)call(guard,'bash',{command:'curl route'},'{"message":"no Route matched"}');
  assert.ok(guard.failure);
});
await test('changed parameters or changed results permit real progress',()=>{
  const guard=createToolLoopGuard();for(let i=0;i<8;i++)call(guard,'read',{path:'status'},'step '+i);
  for(let i=0;i<8;i++)call(guard,'read',{path:'file'+i},'same');assert.equal(guard.failure,null);
});
await test('a search that keeps failing the same way stops although its arguments change',()=>{
  // Seen with Materials Project: every query, limit and offset returned the same error, 18 times in a row.
  const guard=createToolLoopGuard(),error='Materials Project returned an invalid material identifier.';
  for(const args of [{query:'WSe2'},{query:'WSe2',limit:10},{query:'WSe2',limit:5,offset:0}])assert.equal(call(guard,'search_materials_project',args,error,true),undefined);
  assert.equal(call(guard,'search_materials_project',{query:'mp-2244'},'{"results":[]}'),undefined);
  const stopped=call(guard,'search_materials_project',{query:'WSe2',limit:20},error,true);
  assert.equal(stopped.terminate,true);assert.equal(guard.failure.code,'TOOL_LOOP_GUARD');assert.equal(guard.failure.repeat_count,4);
  assert.match(guard.failure.message,/failed 4 times with the same error although its arguments changed/);
  const zh=createToolLoopGuard({language:'zh'});
  for(let offset=6;offset<10;offset++)call(zh,'search_materials_project',{query:'WSe2',offset},'That offset is past the last record',true);
  assert.match(zh.failure.message,/更换参数后仍 4 次返回同一错误，未取得进展/);
});
await test('different errors of a search, and the same error of a calculation on other inputs, are not a loop',()=>{
  const guard=createToolLoopGuard();
  for(let i=0;i<6;i++)call(guard,'web_search',{query:'q'+i},'error '+i,true);
  for(let i=0;i<6;i++)call(guard,'predict_band_structure',{structure_spec:'s'+i},'BAND_CELL_TOO_SMALL',true);
  assert.equal(guard.failure,null);
});
await test('successful edits allow a fresh read sequence',()=>{
  const guard=createToolLoopGuard();call(guard,'read',{path:'a'},'same');call(guard,'read',{path:'a'},'same');
  call(guard,'write',{path:'b'},'wrote');call(guard,'read',{path:'a'},'same');assert.equal(guard.failure,null);
});
await test('guard integrates with real agent hooks and terminates without a fourth call',async()=>{
  let executed=0,turns=0;const guard=createToolLoopGuard();
  const message=()=>({role:'assistant',content:[{type:'toolCall',id:'call'+(++turns),name:'probe',arguments:{value:1}}],api:'openai-completions',provider:'test',model:'test',usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'toolUse',timestamp:Date.now()});
  const agent=new Agent({beforeToolCall:guard.beforeToolCall,afterToolCall:guard.afterToolCall,shouldStopAfterTurn:guard.shouldStopAfterTurn,
    streamFn:()=>{const m=message();return {async *[Symbol.asyncIterator](){yield {type:'done',reason:'toolUse',message:m};},result:async()=>m};},
    initialState:{systemPrompt:'test',model:{id:'test',api:'openai-completions',provider:'test',contextWindow:258048,maxTokens:100},tools:[{name:'probe',label:'probe',description:'test',parameters:Type.Object({value:Type.Number()}),execute:async()=>{executed++;throw new Error('same unavailable resource');}}]}});
  await agent.prompt('probe');assert.equal(executed,3);assert.equal(turns,3);assert.equal(guard.failure.code,'TOOL_LOOP_GUARD');
  assert.equal(agent.state.messages.at(-1).isError,true);
});
await test('obvious shell network clients are blocked while local science is allowed',()=>{
  for(const command of ['curl.exe https://example.org','wget https://example.org','Invoke-WebRequest https://example.org','python -c "import requests; requests.get(url)"','python -c "from urllib.request import urlopen"','python -c "import socket"','node -e "fetch(url)"','node -e "require(\'node:https\').get(url)"','python -m pip install mp-api','git clone https://example.org/repo'])assert.equal(hasDirectShellNetworkOperation(command),true,command);
  for(const command of ['python inspect_structure.py uploads/material.cif','pw.x -in calculation.in','Get-Content uploads/material.cif','python -c "import json,numpy; print(numpy.zeros(3))"'])assert.equal(hasDirectShellNetworkOperation(command),false,command);
});
await test('shell network refusal explains authorization and stops repeated bypasses',()=>{
  for(const authorized of [false,true]){
    const guard=createShellNetworkGuard({authorized});
    for(let i=1;i<=3;i++){
      const reply=guard.beforeToolCall({toolCall:{name:'bash'},args:{command:'curl https://example.org/'+i}});
      assert.equal(reply.block,true);assert.equal(reply.terminate,i===3);
      assert.match(reply.reason,authorized?/web_search/:/did not explicitly authorize/);
    }
    assert.equal(guard.failure.code,'SHELL_NETWORK_BLOCKED');assert.equal(guard.shouldStopAfterTurn(),true);
  }
});
console.log(`PASS ${passed} transport/guard checks; no production server or model used.`);
