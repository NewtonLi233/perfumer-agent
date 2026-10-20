/** Delayed responses against the real Settings implementation. No browser/services. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {test} from 'node:test';
const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8');
const source=html.slice(html.indexOf('async function refreshRuntime('),html.indexOf('/* ---------- boot:'));
function deferred(){let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};}
const config=(values={})=>({builtin:false,provider:'custom',base_url:'http://saved.invalid/v1',model:'saved-model',context_length:131072,context_mode:'auto',max_output_tokens:2048,ui_language:'en',ai_steps:100,...values});
const response=(value=config(),status=200)=>({ok:status<400,status,json:async()=>structuredClone(value)});
function harness(){
  const nodes=new Map(),requests=[],focused=[];
  const $=id=>{if(!nodes.has(id)){const classes=new Set();nodes.set(id,{id,value:'',checked:false,disabled:false,inert:false,hidden:false,textContent:'',style:{display:'none'},attributes:{},classList:{contains:x=>classes.has(x),toggle(x,on){if(on)classes.add(x);else classes.delete(x);}},setAttribute(key,value){this.attributes[key]=value;},click(){if(!this.disabled)return this.onclick?.({currentTarget:this});}});}return nodes.get(id);};
  const context=vm.createContext({$,currentConfig:config(),uiLanguage:'en',lastContext:null,document:{activeElement:$('trigger')},
    window:{PerfumerDialogs:{remember(){},focusWithin(_id,node){focused.push(node.id);},revealWithin(){}},PerfumerConnection:{cancelTest(){},refresh(){},load(){}}},
    ui:(zh,en)=>context.uiLanguage==='zh'?zh:en,uiError:(_zh,en)=>en,selectSaved:(id,value)=>{$(id).value=String(value);},updateContext(){},refreshUILanguage(){},tokenLabel:String,
    fetch:(url,options)=>{const wait=deferred();requests.push({url,options,...wait});return wait.promise;},
  });vm.runInContext(source,context);
  return {$,context,requests,focused,run:code=>vm.runInContext(code,context),open:()=>vm.runInContext('openSettings()',context)};
}
async function settle(){for(let n=0;n<10;n++)await Promise.resolve();}

test('loading disables fieldset and Save while retaining X/Cancel; completed load enables the form',async()=>{
  const h=harness(),opening=h.open();assert.match(html,/<fieldset[^>]+id="settingsBody"/);assert.equal(h.$('#settingsBody').disabled,true);assert.equal(h.$('#settingsBody').inert,true);
  assert.equal(h.$('#cfSave').disabled,true);assert.equal(h.$('#cfCancel').disabled,false);assert.equal(h.$('#cfClose').disabled,false);assert.equal(h.$('#settingsCard').attributes['aria-busy'],'true');
  await h.$('#cfSave').onclick();assert.equal(h.requests.length,1,'Programmatic Save must also be gated');
  h.requests[0].resolve(response());await opening;assert.equal(h.$('#settingsBody').disabled,false);assert.equal(h.$('#settingsBody').inert,false);assert.equal(h.$('#cfSave').disabled,false);assert.equal(h.$('#settingsLoading').hidden,true);assert.deepEqual(h.focused,['#cf_provider']);
  h.$('#cf_provider').value='openai';h.$('#cf_base').value='https://api.openai.com/v1';await settle();assert.equal(h.$('#cf_base').value,'https://api.openai.com/v1');
});

test('close/reopen rejects old config before fields, global config, locale or focus can change',async()=>{
  const h=harness(),first=h.open();h.$('#cfClose').click();assert.equal(h.$('#modal').style.display,'none');assert.equal(h.$('#settingsBody').inert,false);
  const second=h.open();h.requests[1].resolve(response(config({provider:'openai',model:'new-model',base_url:'https://api.openai.com/v1'})));await second;
  h.$('#cf_model').value='user-edit-after-load';h.requests[0].resolve(response(config({provider:'deepseek',model:'stale-model',ui_language:'zh'})));await first;
  assert.equal(h.run('currentConfig.model'),'new-model');assert.equal(h.run('uiLanguage'),'en');assert.equal(h.$('#cf_model').value,'user-edit-after-load');assert.deepEqual(h.focused,['#cf_provider']);assert.equal(h.$('#cfSave').disabled,false);
});

test('stale response cannot unlock a newer request or populate a closed form',async()=>{
  const h=harness(),first=h.open();h.$('#cfCancel').click();const second=h.open();h.requests[0].resolve(response(config({model:'stale'})));await first;
  assert.equal(h.$('#settingsBody').disabled,true);assert.equal(h.$('#cfSave').disabled,true);assert.equal(h.$('#cf_model').value,'');
  h.$('#cfCancel').click();h.requests[1].resolve(response(config({model:'also-stale'})));await second;assert.equal(h.$('#modal').style.display,'none');assert.equal(h.run('currentConfig.model'),'saved-model');assert.deepEqual(h.focused,[]);
});

test('failed load stays unsaveable and cancellable; reopening clears the error and recovers',async()=>{
  const h=harness(),first=h.open();h.requests[0].resolve(response({},503));await first;
  assert.equal(h.$('#settingsBody').inert,false);assert.equal(h.$('#settingsBody').disabled,true);assert.equal(h.$('#cfSave').disabled,true);assert.equal(h.$('#cfClose').disabled,false);assert.match(h.$('#cf_error').textContent,/Close and reopen/);
  h.$('#cfClose').click();const second=h.open();assert.equal(h.$('#cf_error').textContent,'');h.requests[1].resolve(response());await second;assert.equal(h.$('#cfSave').disabled,false);
});

test('initial load with delayed JSON cannot overwrite the latest settings response',async()=>{
  const h=harness(),initial=h.run('loadConfig()'),json=deferred();h.requests[0].resolve({ok:true,json:()=>json.promise});await settle();const opening=h.open();h.requests[1].resolve(response(config({model:'current'})));await opening;
  json.resolve(config({model:'old-boot',ui_language:'zh'}));assert.equal(await initial,false);assert.equal(h.$('#cf_model').value,'current');assert.equal(h.run('uiLanguage'),'en');
});

test('saving differs from loading: Cancel/X stay locked until completion and reopening cannot race it',async()=>{
  const h=harness(),opening=h.open();h.requests[0].resolve(response());await opening;
  const save=h.$('#cfSave').onclick();assert.equal(h.requests[1].options.method,'POST');assert.equal(h.$('#cfCancel').disabled,true);assert.equal(h.$('#settingsBody').disabled,true);
  h.$('#cfClose').onclick();await h.open();assert.equal(h.requests.length,2);assert.equal(h.$('#modal').style.display,'flex');
  h.requests[1].resolve(response());await settle();h.requests[2].resolve(response(config({model:'saved-after-post'})));await save;
  assert.equal(h.$('#modal').style.display,'none');assert.equal(h.$('#cfCancel').disabled,false);assert.equal(h.$('#cfSave').disabled,false);assert.equal(h.$('#settingsBody').inert,false);
});

test('canceled builtin runtime response cannot replace a later external connection status',async()=>{
  const h=harness(),first=h.open();h.requests[0].resolve(response(config({builtin:true})));await settle();assert.equal(h.requests[1].url,'/api/runtime');
  h.$('#cfCancel').click();const second=h.open();h.requests[2].resolve(response());await second;assert.equal(h.$('#cf_runtime').textContent,'');
  h.requests[1].resolve(response({available:false}));await first;assert.equal(h.$('#cf_runtime').textContent,'');assert.equal(h.$('#cfSave').disabled,false);
});
