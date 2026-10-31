import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {DEFAULT_CONTEXT_LENGTH,contextIdentity,contextSettings,documentedContext,discoverModelContext,applyContextLimits} from '../src/llm-context.mjs';
import {createLlmRuntime} from '../src/llm-providers.mjs';
import {DEFAULT_CONFIG} from '../src/config.mjs';
const cfg=(overrides={})=>({builtin:false,provider:'custom',base_url:'https://endpoint.invalid/v1',model:'test-model',api_key:'context-test-secret',context_mode:'auto',context_length:131072,max_output_tokens:2048,...overrides});
const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json'}});
let tests=0;
const test=async(name,fn)=>{await fn();tests++;console.log('PASS '+name);};
await test('default is128K with distinct effective input/output budgets',()=>{
  const c=contextSettings(cfg());assert.equal(DEFAULT_CONTEXT_LENGTH,131072);assert.equal(c.effective_context_length,131072);
  assert.equal(DEFAULT_CONFIG.context_length,131072);assert.equal(DEFAULT_CONFIG.context_mode,'auto');
  assert.equal(c.source,'fallback');assert.equal(c.model_context_limit,null);assert.equal(c.input_budget,124928);
});
await test('only an untouched legacy connection placeholder migrates from 16K to128K Auto',()=>{
  const data=fs.mkdtempSync(path.join(os.tmpdir(),'perfumer-context-migration-'));
  const placeholder={builtin:false,base_url:'http://127.0.0.1:11434/v1',model:'REPLACE_WITH_YOUR_INSTALLED_TOOL_CALLING_MODEL',api_key:'',context_length:16384};
  const cases=[placeholder,{...placeholder,model:''},{...placeholder,model:'my-model'},
    {...placeholder,api_key:'unit-fixture-key'},{...placeholder,context_mode:'manual'},
    {...placeholder,context_length:49152},{...placeholder,builtin:true},
    {...placeholder,provider:'openai'},{...placeholder,base_url:'https://custom.invalid/v1'}];
  try{
    const code=`import fs from 'node:fs';import path from 'node:path';import {loadConfigRaw} from ${JSON.stringify(new URL('../src/config.mjs',import.meta.url).href)};
      const results=JSON.parse(fs.readFileSync(0,'utf8')).map(saved=>{fs.writeFileSync(path.join(process.env.PERFUMER_DATA_DIR,'config.json'),JSON.stringify(saved));const cfg=loadConfigRaw();return [cfg.context_length,cfg.context_mode];});process.stdout.write(JSON.stringify(results));`;
    const result=spawnSync(process.execPath,['--input-type=module','--eval',code],{input:JSON.stringify(cases),encoding:'utf8',windowsHide:true,
      env:{...process.env,PERFUMER_DATA_DIR:data,PERFUMER_DESKTOP:'1'},timeout:15000});
    assert.equal(result.status,0,result.stderr);
    assert.deepEqual(JSON.parse(result.stdout),[[131072,'auto'],[131072,'auto'],[16384,'manual'],[16384,'manual'],[16384,'manual'],[49152,'manual'],[16384,'manual'],[16384,'manual'],[16384,'manual']]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data,'config.json'),'utf8')),cases.at(-1),'migration does not write settings during reads');
  }finally{
    const resolved=path.resolve(data);assert.ok(resolved.startsWith(path.resolve(os.tmpdir())+path.sep)&&path.basename(resolved).startsWith('perfumer-context-migration-'));
    fs.rmSync(resolved,{recursive:true,force:true});
  }
});
await test('known provider limits use exact documented IDs and official destinations only',()=>{
  const c=cfg({provider:'openai',base_url:'https://api.openai.com/v1',model:'gpt-5.4-mini'});
  assert.equal(documentedContext(c).model_context_limit,400000);
  assert.equal(documentedContext({...c,model:'gpt-5.4-mini-made-up'}),null);
  assert.equal(documentedContext({...c,base_url:'https://proxy.invalid/v1'}),null);
  assert.equal(documentedContext({...c,provider:'custom'}),null);
  assert.equal(documentedContext({...c,model:'gpt-4o-mini'}).model_context_limit,128000);
});
await test('Sage official capacity is bounded and live deployment metadata takes precedence',async()=>{
  const c=cfg({provider:'intern',base_url:'https://discovery-api.intern-ai.org.cn/v1',model:'Sage-A1.5'});
  assert.equal(documentedContext(c).model_context_limit,262144);
  assert.equal(documentedContext(c).model_output_limit,null);
  assert.equal(documentedContext(c).checked_at,'2026-10-31');
  assert.equal(documentedContext({...c,base_url:'https://proxy.invalid/v1'}),null);
  assert.equal(documentedContext({...c,model:'Sage-A1.5-unknown'}),null);
  const unavailable=await discoverModelContext(c,{fetchImpl:async()=>json({},503)});
  assert.equal(applyContextLimits(c,unavailable).effective_context_length,262144);
  const live=await discoverModelContext(c,{fetchImpl:async(_url,options)=>{
    assert.equal(options.headers.authorization,'Bearer '+c.api_key);
    return json({id:'Sage-A1.5',context_length:65536,max_output_tokens:4096});
  }});
  assert.equal(applyContextLimits(c,live).effective_context_length,65536);
});
await test('native Claude queries authenticated model metadata without any completion',async()=>{
  const c=cfg({provider:'anthropic',base_url:'https://api.anthropic.com',model:'claude-sonnet-5-5'}),calls=[];
  const limits=await discoverModelContext(c,{fetchImpl:async(url,options)=>{
    calls.push(url);assert.equal(options.method,'GET');assert.equal(options.body,undefined);assert.equal(options.redirect,'error');
    assert.equal(options.headers['x-api-key'],c.api_key);assert.equal(options.headers['anthropic-version'],'2023-06-01');
    return json({type:'model',id:c.model,max_input_tokens:1000000,max_tokens:128000});
  }});
  assert.deepEqual(calls,['https://api.anthropic.com/v1/models/claude-sonnet-5-5']);
  const state=applyContextLimits(c,limits);assert.equal(state.source,'api');assert.equal(c.context_length,1000000);
  const model=createLlmRuntime(c).model;assert.equal(model.contextWindow,1000000);assert.equal(model.maxTokens,2048);
  assert.ok(!JSON.stringify(limits).includes(c.api_key));
});
await test('compatible metadata selects exact model, ignores output-only max_tokens and caps by serving limit',async()=>{
  const c=cfg({model:'org/model with slash'}),urls=[];
  const limits=await discoverModelContext(c,{fetchImpl:async(url)=>{
    urls.push(url);return url.endsWith('/models')?json({data:[{id:'unrelated',max_model_len:999999},{id:c.model,max_model_len:65536,context_window:131072,max_tokens:1024}]}):json({id:c.model,max_tokens:8192});
  }});
  assert.ok(urls[0].endsWith('/org%2Fmodel%20with%20slash'));
  const state=applyContextLimits(c,limits);assert.equal(state.model_context_limit,65536);assert.equal(state.max_output_tokens,1024);assert.equal(state.input_budget,60416);
});
await test('existing manual budget survives detection and model switch, while effective budget stays within limit',async()=>{
  const c=cfg({context_mode:'manual',context_length:98304});
  const limits=await discoverModelContext(c,{fetchImpl:async()=>json({id:c.model,max_model_len:32768})});
  const state=applyContextLimits(c,limits);assert.equal(c.context_length,98304);assert.equal(state.effective_context_length,32768);assert.equal(state.clamped,true);
  assert.equal(createLlmRuntime(c).model.contextWindow,32768);
  const switched={...c,model:'other-model'};assert.equal(contextSettings(switched).model_context_limit,null);assert.equal(contextSettings(switched).effective_context_length,98304);
});
await test('unknown metadata failure is explicit fallback, redirects forbidden and secrets never echoed',async()=>{
  for(const data of [{id:'wrong',max_model_len:131072},{id:'test-model',max_model_len:-1},{id:'test-model',max_model_len:'999999'},{id:'test-model',max_tokens:65536}]){
    const c=cfg(),limits=await discoverModelContext(c,{fetchImpl:async(_url,options)=>{assert.equal(options.redirect,'error');return json(data);}});
    assert.equal(limits.source,'fallback');assert.equal(contextSettings({...c,context_limits:limits}).effective_context_length,131072);
  }
  const limits=await discoverModelContext(cfg(),{fetchImpl:async()=>json({error:{message:'context-test-secret'}},401)});
  assert.equal(limits.metadata_status,'authentication_failed');assert.ok(!JSON.stringify(limits).includes('context-test-secret'));
});
await test('failed refresh retains same-model detected bounds without carrying them to another model',async()=>{
  const c=cfg();applyContextLimits(c,{identity:contextIdentity(c),source:'api',model_context_limit:32768,model_output_limit:1024,checked_at:'prior-check'});
  const offline=await discoverModelContext(c,{fetchImpl:async()=>json({},503)});
  const state=applyContextLimits(c,offline);assert.equal(c.context_length,32768);assert.equal(state.cached,true);
  assert.equal(state.checked_at,'prior-check');assert.equal(state.metadata_status,'unavailable');
  c.model='different';const unknown=await discoverModelContext(c,{fetchImpl:async()=>json({},404)});
  applyContextLimits(c,unknown);assert.equal(c.context_length,131072);assert.equal(contextSettings(c).model_context_limit,null);
});
await test('Ollama allocated capacity is read with GET only and a tiny context is rejected for agent use',async()=>{
  const c=cfg(),calls=[];
  const limits=await discoverModelContext(c,{fetchImpl:async(url,options)=>{
    calls.push(url);assert.equal(options.method,'GET');
    return url.endsWith('/api/ps')?json({models:[{model:'other',context_length:1000000},{model:c.model,context_length:4096}]}):json({data:[{id:c.model}]});
  }});
  assert.equal(limits.model_context_limit,4096);assert.ok(calls.at(-1).endsWith('/api/ps'));
  assert.equal(applyContextLimits(c,limits).usable,false);assert.throws(()=>createLlmRuntime(c),error=>error.code==='LLM_CONTEXT_TOO_SMALL');
});
await test('metadata timeout and oversized bodies are bounded and cannot expose upstream content',async()=>{
  const limits=await discoverModelContext(cfg(),{timeoutMs:20,fetchImpl:(_url,{signal})=>new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))});
  assert.equal(limits.source,'fallback');assert.equal(limits.metadata_status,'timeout');
  const large=await discoverModelContext(cfg(),{fetchImpl:async()=>new Response('x'.repeat(1048577))});
  assert.equal(large.metadata_status,'invalid_response');assert.equal(large.source,'fallback');
  const body=await discoverModelContext(cfg(),{timeoutMs:20,fetchImpl:async(_url,{signal})=>new Response(new ReadableStream({start(controller){signal.addEventListener('abort',()=>controller.error(signal.reason),{once:true});}}))});
  assert.equal(body.metadata_status,'timeout');assert.equal(body.source,'fallback');
});
console.log(`${tests} context-discovery tests passed; all endpoint requests were mocked.`);
