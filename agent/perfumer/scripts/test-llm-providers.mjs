import assert from 'node:assert/strict';
import {CONNECTION_TEST_PROMPT,LLM_PRESETS,createLlmRuntime,llmPayload,normalizeBaseURL,resolveConnectionInput,testLlmConnection} from '../src/llm-providers.mjs';

let count=0;
async function test(name,fn){await fn();count++;console.log('PASS '+name);}
const cfg=(provider='custom')=>({provider,base_url:provider==='anthropic'?'https://api.anthropic.com':'https://test.invalid/v1',
  model:'mock-model',api_key:'unit-test-secret',max_tokens_field:'max_tokens',context_length:16384,max_output_tokens:512});
const response=data=>new Response(JSON.stringify(data),{headers:{'content-type':'application/json'}});
const completion={choices:[{message:{role:'assistant',content:'OK'},finish_reason:'stop'}]};

await test('presets expose all requested providers',()=>{
  assert.deepEqual(LLM_PRESETS.map(p=>p.id),['custom','openai','anthropic','deepseek','intern']);
  assert.equal(LLM_PRESETS.find(p=>p.id==='intern').model,'Sage-A1.5');
  assert.equal(normalizeBaseURL('https://api.anthropic.com/v1/','anthropic'),'https://api.anthropic.com');
});
await test('saved key is retained only for the same provider and normalized destination',()=>{
  const saved=cfg('openai');
  assert.equal(resolveConnectionInput({api_key:'',base_url:saved.base_url+'/'},saved).api_key,saved.api_key);
  assert.equal(resolveConnectionInput({base_url:'https://other.invalid/v1'},saved).api_key,'');
  assert.equal(resolveConnectionInput({provider:'deepseek'},saved).api_key,'');
  assert.throws(()=>resolveConnectionInput({provider:'deepseek'},saved,{requireKey:true}),e=>e.code==='LLM_KEY_REQUIRED');
  assert.throws(()=>resolveConnectionInput({base_url:'https://user:secret@example.com/v1'},saved),/without credentials/);
  assert.throws(()=>resolveConnectionInput({base_url:'file:///tmp/model'},saved),/HTTP/);
  assert.throws(()=>resolveConnectionInput({provider:'unknown'},saved),/supported/);
});
for(const provider of ['openai','anthropic','deepseek','intern','custom'])await test(provider+' performs an actual harmless completion request',async()=>{
  let called=0;
  const config=cfg(provider),result=await testLlmConnection(config,{fetchImpl:async(url,options)=>{
    called++;const body=JSON.parse(options.body);
    assert.equal(url,config.base_url+(provider==='anthropic'?'/v1/messages':'/chat/completions'));
    assert.deepEqual(body.messages,[{role:'user',content:CONNECTION_TEST_PROMPT}]);
    assert.equal(body.tools,undefined);assert.equal(body.system,undefined);assert.equal(body.stream,false);
    assert.equal(body.model,config.model);assert.equal(options.redirect,'error');
    if(provider==='anthropic'){
      assert.equal(options.headers['x-api-key'],config.api_key);assert.equal(options.headers['anthropic-version'],'2023-06-01');
      assert.equal(options.headers.authorization,undefined);assert.equal(body.max_tokens,512);
      return response({type:'message',role:'assistant',content:[{type:'text',text:'OK'}]});
    }
    assert.equal(options.headers.authorization,'Bearer '+config.api_key);
    assert.equal(body[provider==='openai'?'max_completion_tokens':'max_tokens'],512);
    if(provider==='deepseek')assert.deepEqual(body.thinking,{type:'disabled'});
    return response(completion);
  }});
  assert.equal(called,1);assert.equal(result.ok,true);assert.equal(result.provider,provider);assert.ok(result.latency_ms>=0);
  assert.ok(!JSON.stringify(result).includes(config.api_key));
});
await test('test errors report authentication/quota/model/network without upstream secret echoes',async()=>{
  for(const [status,pattern] of [[401,/Authentication/],[403,/permissions/],[404,/model not found/],[429,/rate limit/],[503,/unavailable/]])
    await assert.rejects(testLlmConnection(cfg('openai'),{fetchImpl:async()=>new Response(JSON.stringify({error:{message:'echo unit-test-secret'}}),{status})}),e=>pattern.test(e.message)&&!e.message.includes('unit-test-secret'));
  await assert.rejects(testLlmConnection(cfg('openai'),{fetchImpl:async()=>{throw Error('bad unit-test-secret');}}),e=>e.code==='LLM_TEST_NETWORK'&&!e.message.includes('unit-test-secret'));
  await assert.rejects(testLlmConnection(cfg('custom'),{fetchImpl:async()=>response({ok:true})}),e=>e.code==='LLM_TEST_INVALID_RESPONSE');
});
await test('connection probe aborts stalled headers and body within its deadline',async()=>{
  const hanging=(_url,{signal})=>new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  const started=Date.now();await assert.rejects(testLlmConnection(cfg(),{fetchImpl:hanging,timeoutMs:25}),e=>e.code==='LLM_TEST_TIMEOUT');
  assert.ok(Date.now()-started<1000);
  await assert.rejects(testLlmConnection(cfg(),{timeoutMs:25,fetchImpl:async(_url,{signal})=>new Response(new ReadableStream({start(controller){signal.addEventListener('abort',()=>controller.error(signal.reason),{once:true});}}))}),e=>e.code==='LLM_TEST_TIMEOUT');
});
await test('connection probe rejects oversized responses and missing named-provider keys',async()=>{
  await assert.rejects(testLlmConnection(cfg(),{fetchImpl:async()=>new Response('x'.repeat(70000))}),e=>e.code==='LLM_TEST_INVALID_RESPONSE');
  await assert.rejects(testLlmConnection({...cfg('anthropic'),api_key:''},{fetchImpl:()=>{throw Error('must not call');}}),e=>e.code==='LLM_KEY_REQUIRED');
});

const tool={name:'inspect_structure',description:'Read a test structure',parameters:{type:'object',properties:{structure_spec:{type:'string'}},required:['structure_spec']}};
const context={systemPrompt:'A unit test system prompt.',messages:[{role:'user',content:'Inspect the test.',timestamp:1}],tools:[tool]};
const anthropicSse=()=>[
  ['message_start',{type:'message_start',message:{id:'msg_test',type:'message',role:'assistant',model:'mock-model',content:[],stop_reason:null,usage:{input_tokens:3,output_tokens:0}}}],
  ['content_block_start',{type:'content_block_start',index:0,content_block:{type:'tool_use',id:'toolu_test',name:tool.name,input:{}}}],
  ['content_block_delta',{type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json:'{"structure_spec":"test.cif"}'}}],
  ['content_block_stop',{type:'content_block_stop',index:0}],
  ['message_delta',{type:'message_delta',delta:{stop_reason:'tool_use',stop_sequence:null},usage:{output_tokens:7}}],
  ['message_stop',{type:'message_stop'}],
].map(([event,data])=>'event: '+event+'\ndata: '+JSON.stringify(data)+'\n\n').join('');
const openaiSse=()=>[
  {id:'test',choices:[{index:0,delta:{role:'assistant',tool_calls:[{index:0,id:'call_test',type:'function',function:{name:tool.name,arguments:'{"structure_spec":"test.cif"}'}}]},finish_reason:null}]},
  {id:'test',choices:[{index:0,delta:{},finish_reason:'tool_calls'}]},
].map(data=>'data: '+JSON.stringify(data)+'\n\n').join('')+'data: [DONE]\n\n';
for(const provider of ['openai','anthropic','deepseek','intern','custom'])await test(provider+' streams tool calls using its real SDK protocol',async()=>{
  const config=cfg(provider),runtime=createLlmRuntime(config);let sent;
  const fakeFetch=async(url,options)=>{
    sent=JSON.parse(options.body);const headers=new Headers(options.headers);
    if(provider==='anthropic'){
      assert.equal(new URL(url).pathname,'/v1/messages');assert.equal(headers.get('x-api-key'),config.api_key);
      assert.equal(headers.get('anthropic-version'),'2023-06-01');assert.deepEqual(sent.tools[0].input_schema,tool.parameters);
      assert.equal(sent.system[0].text,context.systemPrompt);
    }else{assert.equal(new URL(url).pathname,'/v1/chat/completions');assert.equal(headers.get('authorization'),'Bearer '+config.api_key);assert.equal(sent.tools[0].function.name,tool.name);}
    return new Response(provider==='anthropic'?anthropicSse():openaiSse(),{headers:{'content-type':'text/event-stream'}});
  };
  const result=await runtime.api.streamSimple(runtime.model,context,{apiKey:config.api_key,fetch:fakeFetch,maxRetries:0,
    maxTokens:512,temperature:.3,onPayload:body=>llmPayload(config,body)}).result();
  assert.equal(result.stopReason,'toolUse',result.errorMessage);const call=result.content.find(item=>item.type==='toolCall');
  assert.equal(call.name,tool.name);assert.deepEqual(call.arguments,{structure_spec:'test.cif'});assert.equal(sent.stream,true);
  if(provider==='openai'||provider==='anthropic')assert.equal(sent.temperature,undefined);
  if(provider==='intern')assert.equal(sent.reasoning_effort,undefined);
  if(provider==='anthropic'){
    const next={...context,messages:[...context.messages,result,{role:'toolResult',toolCallId:call.id,toolName:call.name,content:[{type:'text',text:'Test structure inspected.'}],isError:false,timestamp:2}]};
    await runtime.api.streamSimple(runtime.model,next,{apiKey:config.api_key,fetch:fakeFetch,maxRetries:0}).result();
    assert.ok(sent.messages.some(m=>m.role==='assistant'&&Array.isArray(m.content)&&m.content.some(c=>c.type==='tool_use')));
    assert.ok(sent.messages.some(m=>m.role==='user'&&Array.isArray(m.content)&&m.content.some(c=>c.type==='tool_result'&&c.tool_use_id===call.id)));
  }
});
await test('Sage preserves streamed reasoning, tool results and usage across turns',async()=>{
  const config={...cfg('intern'),model:'Sage-A1.5'},runtime=createLlmRuntime(config);let sent;
  const sse=[
    {id:'sage',choices:[{index:0,delta:{role:'assistant',reasoning_content:'Inspect the supplied test structure.'},finish_reason:null}]},
    {id:'sage',choices:[{index:0,delta:{tool_calls:[{index:0,id:'call_sage',type:'function',function:{name:tool.name,arguments:'{"structure_spec":"test.cif"}'}}]},finish_reason:null}]},
    {id:'sage',choices:[{index:0,delta:{},finish_reason:'tool_calls'}]},
    {id:'sage',choices:[],usage:{prompt_tokens:120,completion_tokens:24,total_tokens:144}},
  ].map(data=>'data: '+JSON.stringify(data)+'\n\n').join('')+'data: [DONE]\n\n';
  const fakeFetch=async(_url,options)=>{sent=JSON.parse(options.body);return new Response(sse,{headers:{'content-type':'text/event-stream'}});};
  const options={apiKey:config.api_key,fetch:fakeFetch,maxRetries:0,maxTokens:512,onPayload:body=>llmPayload(config,body)};
  const result=await runtime.api.streamSimple(runtime.model,context,options).result();
  assert.equal(result.stopReason,'toolUse',result.errorMessage);
  assert.equal(result.content.find(item=>item.type==='thinking')?.thinking,'Inspect the supplied test structure.');
  assert.equal(result.usage.input,120);assert.equal(result.usage.output,24);
  const call=result.content.find(item=>item.type==='toolCall');
  await runtime.api.streamSimple(runtime.model,{...context,messages:[...context.messages,result,
    {role:'toolResult',toolCallId:call.id,toolName:call.name,content:[{type:'text',text:'Test structure inspected.'}],isError:false,timestamp:2}]},options).result();
  const assistant=sent.messages.find(message=>message.role==='assistant');
  assert.equal(assistant.reasoning_content,'Inspect the supplied test structure.');
  assert.equal(assistant.tool_calls[0].id,call.id);
  assert.ok(sent.messages.some(message=>message.role==='tool'&&message.tool_call_id===call.id));
  assert.equal(sent.reasoning_effort,undefined);assert.equal(sent.max_tokens,512);
});
console.log(`${count} provider tests passed. All provider requests were mocked; no real API, model or scientific job was used.`);
