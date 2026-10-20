/** Real connection UI module, deterministic metadata responses, no browser/network. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const nodes=new Map(),timers=new Map(),requests=[];let nextTimer=0;
function node(id){
  if(!nodes.has(id)){
    const listeners=new Map(),classes=new Set();
    nodes.set(id,{value:'',textContent:'',hidden:false,disabled:false,placeholder:'',
      classList:{contains:value=>classes.has(value)},addEventListener:(name,fn)=>listeners.set(name,fn),
      fire:name=>listeners.get(name)?.()});
  }
  return nodes.get(id);
}
Object.assign(node('cf_context'),{value:'131072'});node('cf_context_mode').value='auto';node('cf_output').value='2048';
node('cf_provider').value='custom';node('cf_base').value='https://endpoint.invalid/v1';node('cf_model').value='first';
node('cf_token_field').value='max_tokens';
const saved={builtin_supported:false,provider:'custom',base_url:'https://endpoint.invalid/v1',model:'first',context_mode:'auto',context_length:131072,
  providers:[{id:'openai',base_url:'https://api.openai.com/v1',model:'gpt-5.4-mini',max_tokens_field:'max_completion_tokens'}]};
const context=vm.createContext({document:{getElementById:node},currentConfig:saved,uiLanguage:'en',ui:(_zh,en)=>en,window:{PerfumerDialogs:{focusWithin(_id,target){target.focus({preventScroll:true});}}},AbortController,
  setTimeout(fn){const id=++nextTimer;timers.set(id,fn);return id;},clearTimeout:id=>timers.delete(id),
  fetch:(url,options)=>new Promise(resolve=>requests.push({url,body:JSON.parse(options.body),signal:options.signal,resolve})),
});
vm.runInContext(fs.readFileSync(new URL('../web/llm-connection.js',import.meta.url),'utf8'),context);
const tick=async()=>{await Promise.resolve();await Promise.resolve();await Promise.resolve();};
const runScheduled=()=>{const [id,fn]=timers.entries().next().value;timers.delete(id);return fn();};
const state=(limit,mode='auto')=>({mode,effective_context_length:limit,model_context_limit:limit,model_output_limit:8192,source:'api',metadata_status:'detected'});
const answer=(request,capacity)=>request.resolve({ok:true,json:async()=>({context:capacity})});
assert.equal(node('cf_context').disabled,true);assert.match(node('cf_context_status').textContent,/128K.*manual budget/);
node('cf_model').value='second';node('cf_model').fire('input');const stale=runScheduled();
assert.equal(requests[0].body.model,'second');
node('cf_model').value='third';node('cf_model').fire('input');assert.equal(requests[0].signal.aborted,true);
const latest=runScheduled();answer(requests[1],state(65536));await latest;
assert.equal(Number(node('cf_context').value),65536);assert.match(node('cf_context_status').textContent,/65,536.*API metadata/);
answer(requests[0],state(1000000));await stale;assert.equal(Number(node('cf_context').value),65536,'stale model discovery must not overwrite latest capacity');
node('cf_context').value='98304';node('cf_context').fire('input');assert.equal(node('cf_context_mode').value,'manual');
assert.equal(node('cf_context').disabled,false);assert.match(node('cf_context_status').textContent,/manual setting is preserved/);
node('cf_model').value='fourth';node('cf_model').fire('input');const manual=runScheduled();answer(requests.at(-1),state(32768,'manual'));await manual;
assert.equal(Number(node('cf_context').value),98304,'manual budget survives another model discovery');
assert.match(node('cf_context_status').textContent,/Effective total 32,768/);
node('cf_context_mode').value='auto';node('cf_context_mode').fire('change');const auto=runScheduled();answer(requests.at(-1),state(32768));await auto;
assert.equal(Number(node('cf_context').value),32768,'switching back to Auto applies model capacity');
const testPromise=node('cfTest').fire('click');const testRequest=requests.at(-1);
assert.equal(testRequest.url,'/api/connection/test');testRequest.resolve({ok:true,json:async()=>({ok:true,latency_ms:3,context:state(49152)})});await testPromise;await tick();
assert.equal(Number(node('cf_context').value),49152);assert.match(node('cf_test_status').textContent,/Context budget updated; save to apply/);
assert(requests.every(request=>!('messages'in request.body)&&!('tools'in request.body)));
assert.equal(requests.filter(request=>request.url==='/api/config').length,0,'preview/test never secretly saves');
console.log('PASS automatic UI updates, stale-response cancellation, manual preservation, return to Auto, and connection-test budget application.');
context.ui=(zh,en)=>context.uiLanguage==='zh'?zh:en;
for(const language of ['en','zh']){
  context.uiLanguage=language;
  const failed=node('cfTest').fire('click');requests.at(-1).resolve({ok:false,json:async()=>({code:'LLM_TEST_HTTP_401',raw_error:'provider-language-private-detail'})});
  await failed;await tick();
  assert.equal(node('cf_test_status').textContent,language==='zh'?'身份验证失败。请检查 API 密钥。':'Authentication failed. Check the API key.');
}
let focused=false;node('cf_model').focus=()=>{focused=true;};
const count=requests.length;node('cfLocalService').fire('click');
assert.equal(node('cf_provider').value,'custom');assert.equal(node('cf_base').value,'http://127.0.0.1:11434/v1');
assert.equal(node('cf_model').value,'');assert.equal(node('cf_key').value,'');assert.equal(focused,true);assert.equal(requests.length,count);
console.log('PASS English/Chinese connection failures and existing-local-service preset without daemon startup or automatic requests.');
