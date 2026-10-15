/** Pure transport mocks: never touches the real model service. */
import assert from 'node:assert/strict';
import {setLocalModelFetchFactoryForTests} from '../src/local-model-transport.mjs';
import {BUILTIN_BASE_MODEL, BUILTIN_CONTEXT_PREFIX, builtinModelName, ensureBuiltinContext,
  ensureBuiltinLoaded, getBuiltinRuntimeStatus} from '../src/model-runtime.mjs';
const original = globalThis.fetch;
const restoreTransport=setLocalModelFetchFactoryForTests(()=> (...args)=>globalThis.fetch(...args));
const response = (data,status=200) => new Response(JSON.stringify(data),{status});
const parameters = (n,parent=BUILTIN_BASE_MODEL,native=262144) => ({parameters:'num_ctx '+n+'\nnum_thread 8',
  details:{parent_model:parent},model_info:{'general.architecture':'qwen35','qwen35.context_length':native}});
let checks=0;
const pass = text => {checks++;console.log('PASS '+text);};
try {
  for(const value of [0,4096,8193,262145,16384.5,'16384',null,NaN])assert.throws(()=>builtinModelName(value));
  assert.equal(builtinModelName(16384),BUILTIN_BASE_MODEL);
  assert.equal(builtinModelName(258048),BUILTIN_CONTEXT_PREFIX+'258048');
  assert.equal(builtinModelName(262144),BUILTIN_CONTEXT_PREFIX+'262144');
  pass('252K and 256K are exact, separate, application-owned aliases');
  let calls=[];
  globalThis.fetch=async(url,options)=>{calls.push(url);assert(url.endsWith('/api/show'));return response(parameters(16384));};
  const existing=await ensureBuiltinContext(16384);
  assert.equal(existing.verified,true);assert.equal(existing.created,false);assert.equal(existing.native_context_length,262144);
  assert.equal(existing.verification,'model_parameters');assert.equal(calls.length,1);
  pass('16K base metadata is verified without loading or modifying it');
  let created=false,creates=0;
  globalThis.fetch=async(url,options)=>{
    const body=options?.body&&JSON.parse(options.body);calls.push(url);
    if(url.endsWith('/api/create')){creates++;assert.deepEqual(body,{model:builtinModelName(258048),
      from:BUILTIN_BASE_MODEL,parameters:{num_ctx:258048},stream:false});created=true;return response({status:'success'});}
    assert(url.endsWith('/api/show'));
    if(body.model===BUILTIN_BASE_MODEL)return response(parameters(16384));
    return created?response(parameters(258048)):response({error:'model not found'},404);
  };
  const one=ensureBuiltinContext(258048),two=ensureBuiltinContext(258048);assert.equal(one,two);
  assert.equal((await one).created,true);assert.equal(creates,1);
  assert(calls.every(url=>!url.endsWith('/api/pull')));
  pass('concurrent saves create one local alias without downloading weights');
  globalThis.fetch=async(url,options)=>{
    assert(url.endsWith('/api/show'),'Existing mismatches must never be overwritten');
    return response(parameters(16384));
  };
  await assert.rejects(ensureBuiltinContext(258048),/verification failed/);
  globalThis.fetch=async(url,options)=>response(parameters(258048,'unrelated:model'));
  await assert.rejects(ensureBuiltinContext(258048),/does not reference/);
  pass('existing wrong capacity or source is rejected without overwrite');
  for(const base of [parameters(16384,BUILTIN_BASE_MODEL,131072),{parameters:'num_ctx 16384'}]){
    globalThis.fetch=async url=>{assert(url.endsWith('/api/show'));return response(base);};
    await assert.rejects(ensureBuiltinContext(258048),/native/);
  }
  globalThis.fetch=async()=>response({error:'missing base'},404);
  await assert.rejects(ensureBuiltinContext(258048),/missing base/);
  pass('unsupported/unknown native capacity or missing base cannot create or load');
  let allocated=false,loads=0;
  const loadMock=async(url,options)=>{
    const body=options?.body&&JSON.parse(options.body);
    if(url.endsWith('/api/show'))return response(parameters(body.model===BUILTIN_BASE_MODEL?16384:258048));
    if(url.endsWith('/api/generate')){loads++;assert.equal(body.prompt,'');assert.equal(body.options.num_ctx,258048);
      assert.equal(body.model,builtinModelName(258048));allocated=true;return response({done:true});}
    assert(url.endsWith('/api/ps'));
    return response({models:allocated?[{model:builtinModelName(258048),context_length:258048,size:30,size_vram:6}]:[]});
  };
  globalThis.fetch=loadMock;
  const loaded=await ensureBuiltinLoaded(258048);assert.equal(loaded.allocated_context_length,258048);
  assert.equal(loaded.verification,'loaded_runner');assert.equal(loads,1);
  await ensureBuiltinLoaded(258048);assert.equal(loads,1);
  pass('empty prompt loads once and actual runner capacity is independently verified');
  globalThis.fetch=async(url,options)=>url.endsWith('/api/ps')
    ?response({models:[{model:builtinModelName(258048),context_length:16384}]}):loadMock(url,options);
  await assert.rejects(ensureBuiltinLoaded(258048),/No smaller context was substituted/);
  pass('runtime clamp is rejected even when the alias parameters are correct');
  globalThis.fetch=async(url,options)=>url.endsWith('/api/generate')?response({error:'out of memory'},500)
    :url.endsWith('/api/ps')?response({models:[]}):loadMock(url,options);
  await assert.rejects(ensureBuiltinLoaded(258048),/out of memory/);
  pass('allocation failure propagates without fallback');
  globalThis.fetch=loadMock;
  const ctl=new AbortController();ctl.abort(new Error('test cancellation'));
  await assert.rejects(ensureBuiltinLoaded(258048,{signal:ctl.signal}),/test cancellation/);
  pass('cancelled chat does not begin loading');
  globalThis.fetch=async()=>response({models:[{model:'unrelated',context_length:9},
    {model:builtinModelName(258048),context_length:258048,size:30,size_vram:6}]});
  assert.equal((await getBuiltinRuntimeStatus()).models.length,1);
  globalThis.fetch=async()=>response({models:[]});assert.equal((await getBuiltinRuntimeStatus()).context_length,null);
  globalThis.fetch=async()=>{throw new TypeError('offline');};assert.equal((await getBuiltinRuntimeStatus()).available,false);
  pass('runtime status never invents an unloaded or unreachable capacity');
} finally {globalThis.fetch=original;restoreTransport();}
console.log('PASS '+checks+' context runtime checks');
