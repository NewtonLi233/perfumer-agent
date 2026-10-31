/** No external inference: real SDK/Agent streaming with deterministic fixtures. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Agent} from '@earendil-works/pi-agent-core';
import {Type} from '@earendil-works/pi-ai';
import {createRunBudget,newRunBudget,prepareRunBudget,estimateRequestTokens,
  DEFAULT_RUN_REQUEST_LIMIT,DEFAULT_RUN_TOKEN_LIMIT} from '../src/run-budget.mjs';
import {createToolLoopGuard} from '../src/tool-loop-guard.mjs';
import {createLlmRuntime} from '../src/llm-providers.mjs';
import {RunManager} from '../src/runs.mjs';
import {exportSessionBundle,importSessionBundle} from '../src/portable.mjs';

let passed=0;
async function test(name,fn){await fn();passed++;console.log('PASS '+name);}
const context={systemPrompt:'A deterministic test.',messages:[{role:'user',content:'Continue the material task.',timestamp:1}],tools:[]};
const message=(input=100,output=10,extra={})=>({role:'assistant',content:[{type:'text',text:'Result'}],
  stopReason:'stop',usage:{input,output,cacheRead:20,cacheWrite:5,...extra}});
const reserve=(budget)=>budget.reserve(context,512);
const limited=limits=>createRunBudget({state:newRunBudget(limits)});

await test('task defaults are independent of context size',()=>{
  assert.equal(DEFAULT_RUN_REQUEST_LIMIT,256);assert.equal(DEFAULT_RUN_TOKEN_LIMIT,800_000_000);
  const b=limited({requestLimit:2,tokenLimit:10000});
  b.settle(reserve(b),message());b.settle(reserve(b),message());
  assert.throws(()=>reserve(b),error=>error.code==='RUN_BUDGET_EXHAUSTED');
  assert.equal(b.state.requests_started,2);assert.equal(b.state.stopped_reason,'requests');
  assert.equal(b.state.tokens_charged,270);
});
await test('the 800M allowance is enforced before another request is dispatched',()=>{
  const b=createRunBudget(),input=estimateRequestTokens(context);
  const ticket=b.reserve(context,800_000_000-input);
  assert.equal(b.state.tokens_charged,800_000_000);
  b.settle(ticket,message(799_999_899,76));
  assert.equal(b.state.tokens_charged,800_000_000);
  assert.throws(()=>reserve(b),error=>error.code==='RUN_BUDGET_EXHAUSTED');
  assert.equal(b.state.requests_started,1);assert.equal(b.state.stopped_reason,'tokens');
});
await test('all prompt/cache/output tokens count once; streaming fragments do not',()=>{
  const b=limited({requestLimit:2,tokenLimit:10000}),ticket=reserve(b);
  assert.equal(b.state.tokens_charged,estimateRequestTokens(context)+512);
  b.settle(ticket,message());b.settle(ticket,message());
  assert.equal(b.state.tokens_charged,135);assert.equal(b.state.actual_requests,1);
  assert.equal(b.state.input_tokens_actual,100);assert.equal(b.state.cache_read_tokens_actual,20);
  assert.equal(b.state.cache_write_tokens_actual,5);assert.equal(b.state.output_tokens_actual,10);
});
await test('missing, partial, negative and zero usage retain conservative reservations',()=>{
  for(const usage of [undefined,{}, {input:0,output:0}, {input:10,output:undefined}, {input:10,output:0},
    {input:0,output:10}, {input:-2,output:10}]){
    const b=limited({requestLimit:2,tokenLimit:10000}),ticket=reserve(b),before=b.state.tokens_charged;
    b.settle(ticket,{stopReason:'stop',content:[{type:'text',text:'A result'}],usage});
    assert.equal(b.state.tokens_charged,before);assert.equal(b.state.estimated_requests,1);
  }
});
await test('aborted and failed responses do not refund potentially generated tokens',()=>{
  for(const stopReason of ['error','aborted']){
    const b=limited({requestLimit:2,tokenLimit:10000}),ticket=reserve(b),before=b.state.tokens_charged;
    b.settle(ticket,{...message(),stopReason});assert.equal(b.state.tokens_charged,before);
  }
});
await test('oversized actual usage is recorded and prevents the next request',()=>{
  const b=limited({requestLimit:20,tokenLimit:10000}),ticket=reserve(b);
  b.settle(ticket,message(15000));assert.equal(b.state.tokens_charged,15035);
  assert.throws(()=>reserve(b),e=>e.code==='RUN_BUDGET_EXHAUSTED');
  assert.equal(b.state.stopped_reason,'tokens');
});
await test('partial usage never discards a reported amount larger than the reservation',()=>{
  for(const usage of [{input:15000,output:0},{output:15000},{totalTokens:15000}]){
    const b=limited({requestLimit:20,tokenLimit:10000}),ticket=reserve(b);
    b.settle(ticket,{stopReason:'stop',usage});
    assert.equal(b.state.tokens_charged,15000);assert.equal(b.state.estimated_requests,1);
    assert.throws(()=>reserve(b),e=>e.code==='RUN_BUDGET_EXHAUSTED');
  }
});
await test('reservation must fit before any request; a persistence failure never dispatches',()=>{
  const b=limited({requestLimit:20,tokenLimit:1000});
  assert.throws(()=>reserve(b),e=>e.code==='RUN_BUDGET_EXHAUSTED');assert.equal(b.state.requests_started,0);
  let dispatched=0;
  const broken=createRunBudget({onChange:()=>{throw new Error('disk full');}});
  assert.throws(()=>broken.stream({model:{maxTokens:100},context,streamSimple:()=>{dispatched++;}}),/disk full/);
  assert.equal(dispatched,0);assert.equal(broken.state.requests_started,1);
});
await test('retry, cancellation and restart keep the original ledger',()=>{
  const state=newRunBudget({requestLimit:2,tokenLimit:10000});
  const b=createRunBudget({state});reserve(b); // Crash before any completion.
  for(const status of ['failed','cancelled','interrupted']){
    const next=prepareRunBudget({id:'old',status,budget:b.state});
    assert.equal(next.task_id,state.task_id);assert.equal(next.pending.length,1);
    assert.equal(next.requests_started,1);assert.equal(next.tokens_charged,b.state.tokens_charged);
  }
  const fresh=prepareRunBudget({id:'old',status:'completed',budget:b.state});
  assert.notEqual(fresh.task_id,state.task_id);assert.equal(fresh.requests_started,0);
});
await test('only explicit matching continuation adds a bounded allowance, preserving all counters',()=>{
  const b=limited({requestLimit:1,tokenLimit:10000});reserve(b);
  assert.throws(()=>reserve(b));const previous={id:'old',status:'budget_stopped',budget:b.state};
  assert.throws(()=>prepareRunBudget(previous),e=>e.code==='RUN_BUDGET_CONTINUE_REQUIRED');
  assert.throws(()=>prepareRunBudget(previous,'stale'),e=>e.code==='RUN_CHANGED');
  const next=prepareRunBudget(previous,'old');
  assert.equal(next.requests_started,1);assert.equal(next.request_limit,257);
  assert.equal(next.token_limit,b.state.tokens_charged+DEFAULT_RUN_TOKEN_LIMIT);
  assert.equal(next.task_id,b.state.task_id);assert.equal(next.grants,2);
  assert.equal(next.pending.length,1);assert.equal(next.stopped_reason,null);
  assert.throws(()=>prepareRunBudget({...previous,status:'running'},'old'),e=>e.code==='RUN_CHANGED');
});
await test('invalid saved budgets fail closed instead of silently resetting',()=>{
  assert.throws(()=>prepareRunBudget({status:'interrupted',budget:{version:1}}),e=>e.code==='RUN_BUDGET_INVALID');
});
await test('unexpected SDK repeat dispatches each consume a reservation',async()=>{
  const b=limited({requestLimit:2,tokenLimit:10000});let calls=0,optionsSeen;
  const stream=b.stream({context,model:{maxTokens:512},options:{maxRetries:99},
    fetchImpl:async()=>{calls++;return new Response('ok');},
    streamSimple:(_model,_context,options)=>{
      optionsSeen=options;
      const final=(async()=>{await options.fetch('http://127.0.0.1/');await options.fetch('http://127.0.0.1/');return message();})();
      return {async *[Symbol.asyncIterator](){yield {type:'done',message:await final};},result:()=>final};
    }});
  for await(const ignored of stream){}
  assert.equal(optionsSeen.maxRetries,0);assert.equal(calls,2);assert.equal(b.state.requests_started,2);
  assert.equal(b.state.pending.length,1);assert.equal(b.state.tokens_charged,estimateRequestTokens(context)+512+135);
  assert.throws(()=>reserve(b),e=>e.code==='RUN_BUDGET_EXHAUSTED');
});

const cfg={builtin:false,provider:'custom',base_url:'http://127.0.0.1:9/v1',model:'fake-budget-test',
  context_length:65536,max_output_tokens:512,max_tokens_field:'max_tokens',api_key:''};
const runtime=createLlmRuntime(cfg);
function sse(turn,{usage=true,tools=1,finish=false}={}){
  const frames=[{id:'budget',choices:[{index:0,delta:{role:'assistant'},finish_reason:null}]}];
  // Many deltas belong to this one request.
  for(let i=0;i<30;i++)frames.push({id:'budget',choices:[{index:0,delta:{content:'.'},finish_reason:null}]});
  if(!finish)frames.push({id:'budget',choices:[{index:0,delta:{tool_calls:Array.from({length:tools},(_,i)=>({
    index:i,id:`t${turn}-${i}`,type:'function',function:{name:'material_step',arguments:JSON.stringify({value:turn*100+i})},
  }))},finish_reason:null}]});
  frames.push({id:'budget',choices:[{index:0,delta:{},finish_reason:finish?'stop':'tool_calls'}]});
  if(usage)frames.push({id:'budget',choices:[],usage:usage==='input-only'?{prompt_tokens:100}:
    usage==='output-only'?{completion_tokens:10}:{prompt_tokens:100,completion_tokens:10,total_tokens:110}});
  return frames.map(frame=>'data: '+JSON.stringify(frame)+'\n\n').join('')+'data: [DONE]\n\n';
}
async function agentLoop({requestLimit=5,tokenLimit=100000,usage=true,tools=1,finishAt=Infinity,error=false}={}){
  const b=limited({requestLimit,tokenLimit});let dispatched=0,executed=0;
  const agent=new Agent({streamFn:(model,context,options)=>b.stream({
    streamSimple:runtime.api.streamSimple,model,context,options:{...options,maxTokens:512,apiKey:'local-fixture'},
    fetchImpl:async()=>{
      dispatched++;
      if(error)return new Response('{"error":{"message":"mock temporary failure"}}',{status:500,headers:{'content-type':'application/json'}});
      return new Response(sse(dispatched,{usage,tools,finish:dispatched>=finishAt}),{headers:{'content-type':'text/event-stream'}});
    },
  }),initialState:{systemPrompt:'test',model:runtime.model,tools:[{
    name:'material_step',label:'Material step',description:'A fixture tool.',
    parameters:Type.Object({value:Type.Number()}),execute:async()=>{executed++;return {content:[{type:'text',text:'Material result '+executed}],details:{value:executed}};},
  }]}});
  await agent.prompt('Perform successive material steps.');
  return {b,agent,dispatched,executed};
}
await test('real SDK streamed tool loop stops at the hard request cap with results intact',async()=>{
  const result=await agentLoop({requestLimit:256,tokenLimit:800_000_000});
  assert.equal(result.dispatched,256);assert.equal(result.executed,256);
  assert.equal(result.b.state.requests_started,256);assert.equal(result.b.state.actual_requests,256);
  assert.equal(result.b.state.tokens_charged,28160);
  assert.equal(result.agent.state.messages.filter(m=>m.role==='toolResult').length,256);
  assert.equal(result.b.failure.code,'RUN_BUDGET_EXHAUSTED');
});
await test('parallel tool batches do not multiply or reset model-request counts',async()=>{
  const result=await agentLoop({requestLimit:3,tools:4});
  assert.equal(result.dispatched,3);assert.equal(result.executed,12);
  assert.equal(result.b.state.requests_started,3);
});
await test('missing usage in an endless real SDK stream exhausts cumulative tokens',async()=>{
  const result=await agentLoop({requestLimit:64,tokenLimit:13000,usage:false});
  assert(result.dispatched>1&&result.dispatched<64);
  assert.equal(result.b.state.stopped_reason,'tokens');
  assert.equal(result.b.state.estimated_requests,result.dispatched);
  assert.equal(result.b.state.actual_requests,0);assert(result.b.state.tokens_charged<=13000);
});
await test('a final answer at the allowance boundary completes normally',async()=>{
  const result=await agentLoop({requestLimit:3,finishAt:3});
  assert.equal(result.dispatched,3);assert.equal(result.executed,2);
  assert.equal(result.b.failure,null);assert.equal(result.agent.state.messages.at(-1).stopReason,'stop');
});
await test('remote HTTP failures are not retried by the SDK and remain charged',async()=>{
  const result=await agentLoop({error:true});
  assert.equal(result.dispatched,1);assert.equal(result.b.state.requests_started,1);
  assert.equal(result.b.state.estimated_requests,1);assert(result.b.state.tokens_charged>512);
});
await test('real SDK normalization of input-only or output-only usage never refunds uncertain tokens',async()=>{
  for(const usage of ['input-only','output-only']){
    const result=await agentLoop({usage,requestLimit:2});
    assert.equal(result.b.state.estimated_requests,2);assert.equal(result.b.state.actual_requests,0);
    assert(result.b.state.tokens_charged>1024);
  }
});
await test('changed offsets cannot evade the specific tiny-pagination guard',()=>{
  const guard=createToolLoopGuard();
  for(let offset=1;offset<=12;offset++){
    const response=guard.afterToolCall({toolCall:{name:'read'},args:{path:'qe/task/qe.out',offset,limit:1},
      result:{content:[{type:'text',text:'different line '+offset}],details:{total_lines:3000}},isError:false});
    assert.equal(!!response?.terminate,offset===12);
  }
  assert.equal(guard.failure.code,'TOOL_READ_PAGINATION_GUARD');
  const batched=createToolLoopGuard();
  for(let offset=1;offset<5000;offset+=200)batched.afterToolCall({toolCall:{name:'read'},args:{path:'qe/task/qe.out',offset,limit:200},
    result:{content:[{type:'text',text:'section '+offset}],details:{total_lines:5000}},isError:false});
  assert.equal(batched.failure,null);
});
await test('durable pending reservations survive process-manager recovery and retry',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'perfumer-budget-unit-'));
  try{
    const manager=new RunManager({sessionsRoot:root}),session={id:'recovery',messages:[],events:[]};
    const run=manager.start(session,{budget:newRunBudget({requestLimit:2,tokenLimit:10000})});
    const budget=createRunBudget({state:run.runState.budget,onChange:state=>{
      run.runState.budget=state;run.emit({type:'budget',budget:state});run.flush();
    }});
    reserve(budget);const original=budget.state;
    const recovered=new RunManager({sessionsRoot:root});recovered.recoverInterrupted();
    const saved=recovered.get('recovery');
    assert.equal(saved.status,'interrupted');assert.deepEqual(saved.state.budget,original);
    const workspace=path.join(root,'workspace');fs.mkdirSync(workspace);
    const bundle=exportSessionBundle(saved.session,workspace);
    const imported=importSessionBundle(bundle,{sessionsRoot:root,workspacesRoot:path.join(root,'imported')});
    const importedSession=JSON.parse(fs.readFileSync(path.join(root,imported.id+'.json'),'utf8'));
    assert.deepEqual(importedSession.run.budget,original);
    const next=prepareRunBudget(saved.state);
    const nextRun=recovered.start(saved.session,{budget:next});
    const nextBudget=createRunBudget({state:nextRun.runState.budget});
    reserve(nextBudget);assert.throws(()=>reserve(nextBudget),e=>e.code==='RUN_BUDGET_EXHAUSTED');
    nextRun.finish('budget_stopped');
    run.dispose();
  }finally{
    assert.equal(path.dirname(path.resolve(root)),path.resolve(os.tmpdir()));
    assert(path.basename(root).startsWith('perfumer-budget-unit-'));fs.rmSync(root,{recursive:true,force:true});
  }
});
console.log(`PASS ${passed} cumulative budget checks; no paid LLM or scientific job was used.`);
