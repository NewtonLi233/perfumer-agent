/** Browserless UI integration: the real inline application, turn timing and memory. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {test} from 'node:test';

const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8').replace(/\r\n/g,'\n');
const app=[...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)]
  .find(match=>!/\bsrc\s*=/i.test(match[1])&&/^\s*const \$=/.test(match[2]))?.[2];
assert(app,'Application inline script found alongside external scripts');
const bootAt=app.indexOf('/* ---------- boot:');
assert(bootAt>0);
const memoryScript=fs.readFileSync(new URL('../web/memory.js',import.meta.url),'utf8');
const timingScript=fs.readFileSync(new URL('../web/conversation-timing.js',import.meta.url),'utf8');
new vm.Script(app); new vm.Script(memoryScript);new vm.Script(timingScript);

function controlledStream(){
  const chunks=[], waiting=[]; let ended=false;
  const reader={
    read:()=>chunks.length?Promise.resolve(chunks.shift()):ended?Promise.resolve({done:true}):new Promise(resolve=>waiting.push(resolve)),
    cancel:async()=>{ended=true;while(waiting.length)waiting.shift()({done:true});},
  };
  function deliver(value){if(waiting.length)waiting.shift()(value);else chunks.push(value);}
  return {response:{ok:true,body:{getReader:()=>reader}},
    push:(...events)=>deliver({done:false,value:new TextEncoder().encode(events.map(event=>JSON.stringify(event)).join('\n')+'\n')}),
    end:()=>{ended=true;while(waiting.length)waiting.shift()({done:true});}};
}
function eventResponse(events){const stream=controlledStream();stream.push(...events);stream.end();return stream.response;}
function json(value){return {ok:true,status:200,json:async()=>structuredClone(value)};}
async function settleUntil(predicate,label){
  for(let count=0;count<100;count++){if(predicate())return;await Promise.resolve();}
  assert(predicate(),label);
}

function harness({storedSession=null}={}){
  const elements=new Map(),requests=[],storage=new Map(),errors=[];
  let markdownRenders=0;
  if(storedSession)storage.set('perfumer.session',storedSession);
  function element(tag='div'){
    const listeners={},queries=new Map(),classes=new Set(); let text='',html='';
    const node={tagName:String(tag).toUpperCase(),dataset:{},attributes:{},value:'',checked:false,style:{},disabled:false,hidden:false,
      options:[],children:[],scrollTop:0,scrollHeight:1000,clientHeight:200,
      classList:{add(...values){values.forEach(value=>classes.add(value));},remove(...values){values.forEach(value=>classes.delete(value));},
        toggle(value,on){if(on??!classes.has(value))classes.add(value);else classes.delete(value);},contains:value=>classes.has(value)},
      addEventListener(type,callback){listeners[type]=callback;},fire(type,event={}){return listeners[type]?.(event);},
      click(){if(!this.disabled)return this.onclick?.({stopPropagation(){}});},
      setAttribute(key,value){this.attributes[key]=String(value);},getAttribute(key){return this.attributes[key]??null;},removeAttribute(key){delete this.attributes[key];},
      appendChild(child){child.parentElement=this;this.children.push(child);this.scrollHeight+=50;return child;},
      append(...children){children.forEach(child=>this.appendChild(child));},
      after(sibling){const parent=this.parentElement;sibling.parentElement=parent;parent.children.splice(parent.children.indexOf(this)+1,0,sibling);},
      replaceChildren(...children){this.children=children;text='';html='';},remove(){},
      querySelector(selector){if(selector.startsWith('.conversation-'))return this.children.find(child=>child.className===selector.slice(1))||null;if(!queries.has(selector))queries.set(selector,element());return queries.get(selector);},
      querySelectorAll(selector){return selector==='.conversation-divider'?this.children.filter(child=>child.className==='conversation-divider'):[];},add(option){this.options.push(option);}};
    Object.defineProperties(node,{textContent:{get:()=>text+node.children.map(child=>child.textContent).join(''),set:value=>{text=String(value);node.children=[];}},
      innerHTML:{get:()=>html,set:value=>{html=String(value);node.children=[];queries.clear();}}});
    return node;
  }
  const $=selector=>{if(!elements.has(selector))elements.set(selector,element());return elements.get(selector);};
  // These controls are hidden in the actual document before any run event arrives.
  $('#runBar').hidden=true;$('#btnReconnect').hidden=true;
  const config={ui_language:'zh',band_smoothing:true,builtin:false,context_length:16384,max_output_tokens:2048,auto_compact:true,memory_enabled:true,
    ai_steps:100,ai_step_mode:'fixed',model:'fake',base_url:'local',builtin_available:false,api_key_set:false};
  let route=async url=>json(url==='/api/config'?config:[]);
  const context=vm.createContext({console:{log:console.log,warn:(...args)=>errors.push(args)},
    document:{querySelector:$,querySelectorAll(){return [];},createElement:element,body:element('body'),addEventListener(){}},
    navigator:{language:'zh-CN'},window:{addEventListener(){}},ResizeObserver:class{observe(){}},
    localStorage:{getItem:key=>storage.get(key)||null,setItem:(key,value)=>storage.set(key,String(value)),removeItem:key=>storage.delete(key)},
    Option:class{constructor(text,value){this.text=text;this.value=String(value);}},
    setTimeout:fn=>{queueMicrotask(fn);return 1;},clearTimeout(){},setInterval(){return 1;},clearInterval(){},TextDecoder,TextEncoder,
    marked:{setOptions(){},parse:value=>{markdownRenders++;return value;}},DOMPurify:{sanitize:value=>value},
    URL:{createObjectURL:()=> 'blob:test',revokeObjectURL(){}},
    fetch:async(url,options)=>{requests.push({url,options});let routeURL=url;if(url.includes('/memory?')){const parsed=new URL(url,'http://localhost');parsed.searchParams.delete('ui_language');routeURL=parsed.pathname+parsed.search;}return route(routeURL,options);},
  });
  vm.runInContext(fs.readFileSync(new URL('../web/result-store.js',import.meta.url),'utf8'),context);context.PerfumerResultStore=context.window.PerfumerResultStore;
  vm.runInContext(fs.readFileSync(new URL('../web/history-replay.js',import.meta.url),'utf8'),context);context.PerfumerHistoryReplay=context.window.PerfumerHistoryReplay;
  vm.runInContext(timingScript,context);
  vm.runInContext(app.slice(0,bootAt),context);
  vm.runInContext("uiLanguage='zh'",context);
  vm.runInContext(memoryScript,context);
  return {context,$,requests,storage,errors,config,get markdownRenders(){return markdownRenders;},
    route:handler=>{route=handler;},run:code=>vm.runInContext(code,context),
    boot:()=>vm.runInContext(app.slice(bootAt),context),
    assistantTexts:()=>$('#msgs').children.filter(node=>node.className==='msg agent').map(node=>node.querySelector('.body').innerHTML),
  };
}
const runState=(status,seq=1)=>({id:'test-run',status,seq,started_at:1,ended_at:['completed','cancelled'].includes(status)?2:null});

test('sequence deduplication and replacement never render repeated streamed text',()=>{
  const h=harness();
  h.context.events=[{type:'run_status',run:runState('running'),run_id:'test-run',seq:1},
    {type:'llm_delta',text:'first',seq:2},{type:'llm_delta',text:'first',seq:2},
    {type:'llm_replace',text:'clean',seq:3},{type:'llm_delta',text:' suffix',seq:4},
    {type:'llm_delta',text:'stale',seq:2}];
  h.run('events.forEach(handleEvent)');
  assert.deepEqual(h.assistantTexts(),['clean suffix']);
  assert.equal(h.run('lastEventSeq'),4);
  h.run("handleEvent({type:'done',seq:5,run:{status:'completed'}})");
  assert.equal(h.run('runActive()'),false);
  assert.equal(h.$('#btnSend').dataset.action,'send');assert.equal(h.$('#runBar').hidden,true);
});

test('refresh replays saved partial text then reconnects after its cursor into the same bubble',async()=>{
  const h=harness();
  const saved={id:'saved',title:'Saved calculation',language:'zh',run:runState('running',3),events:[
    {type:'run_status',run:runState('running',1),seq:1},
    {type:'user',text:'Calculate',language:'zh',seq:2},
    {type:'llm_delta',text:'prefix ',seq:3}],messages:[]};
  h.route(async url=>url==='/api/sessions/saved'?json(saved):url.includes('/events?')?eventResponse([
    {type:'llm_delta',text:'duplicate prefix ',seq:3},
    {type:'llm_delta',text:'suffix',seq:4},
    {type:'run_status',run:runState('completed',5),seq:5},
    {type:'done',run:runState('completed',6),seq:6}]):json([]));
  await h.run("loadSession('saved')");
  assert(h.requests.some(request=>request.url==='/api/sessions/saved/events?after=3'));
  assert.deepEqual(h.assistantTexts(),['prefix suffix']);
  assert.equal(h.run('lastEventSeq'),6);
  assert.equal(h.run('busy'),false);
  assert.equal(h.storage.get('perfumer.session'),'saved');
  assert.equal(h.$('#btnSend').dataset.action,'send');assert.equal(h.$('#runBar').hidden,true);
  assert.equal(h.$('#msgs').querySelectorAll('.conversation-divider').length,1);
  assert.equal(h.$('#msgs').querySelector('.conversation-divider').textContent,'用时 0:00');
  assert.deepEqual(h.errors,[]);
});

test('large saved streaming history renders per segment and preserves replacement, user boundaries and final seq',async()=>{
  const h=harness(),events=[];let seq=0;
  const push=event=>events.push({...event,seq:++seq});
  push({type:'user',text:'First question',language:'en'});
  for(let i=0;i<8500;i++)push({type:'llm_delta',text:'a'});
  events.push({...events.at(-1),text:'DUPLICATE'});
  push({type:'llm_replace',text:'Corrected'});
  for(let i=0;i<8961;i++)push({type:'llm_delta',text:'b'});
  // Imported histories may omit done. A new user must still start a new answer.
  push({type:'user',text:'Second question',language:'en'});
  events.push({...events.at(-1)});
  push({type:'llm_delta',text:'Second answer'});
  push({type:'done',run:runState('completed',seq+1)});
  const saved={id:'large',title:'Large history',run:runState('completed',seq),events};
  h.route(async url=>json(url==='/api/sessions/large'?saved:[]));
  await h.run("loadSession('large')");
  assert.deepEqual(h.assistantTexts(),['Corrected'+'b'.repeat(8961),'Second answer']);
  assert.equal(h.markdownRenders,4,'17,461 chunks need only four renders including replacement and the second answer');
  assert.equal(h.$('#msgs').children.filter(node=>node.className==='msg user').length,2);
  assert.equal(h.run('lastEventSeq'),seq);assert.equal(h.run('sessionAction'),false);assert.equal(h.$('#msgs').classList.contains('replay'),false);
  assert.deepEqual(h.errors,[]);
});

test('an unfinished replaced answer resumes from its final saved seq in the same streaming bubble',async()=>{
  const h=harness(),progress=controlledStream(),events=[{type:'user',text:'Running question',seq:1}];
  for(let seq=2;seq<=51;seq++)events.push({type:'llm_delta',text:'a',seq});
  events.push({type:'llm_replace',text:'Replaced',seq:52},{type:'llm_delta',text:' tail',seq:53},{type:'llm_delta',text:'!',seq:54});
  const saved={id:'active-tail',title:'Active tail',events,run:runState('running',54)};
  h.route(async url=>url==='/api/sessions/active-tail'?json(saved):url.includes('/events?')?progress.response:json([]));
  const loading=h.run("loadSession('active-tail')");
  await settleUntil(()=>h.requests.some(request=>request.url==='/api/sessions/active-tail/events?after=54'),'Resume after the last accepted saved sequence');
  assert.deepEqual(h.assistantTexts(),['Replaced tail!']);assert.equal(h.run('agentAcc'),'Replaced tail!');
  assert.equal(h.run("agentEl.querySelector('.body').classList.contains('streaming')"),true);
  progress.push({type:'llm_delta',text:'duplicate',seq:54},{type:'llm_delta',text:' live',seq:55},{type:'done',run:runState('completed',56),seq:56});progress.end();await loading;
  assert.deepEqual(h.assistantTexts(),['Replaced tail! live']);assert.equal(h.run('lastEventSeq'),56);assert.equal(h.run('agentEl'),null);assert.equal(h.run('busy'),false);assert.deepEqual(h.errors,[]);
});

test('a broken historical entry reports the display issue and leaves navigation recoverable',async()=>{
  const h=harness();let broken=true;
  h.run("const originalSetAgent=setAgent;setAgent=(el,text)=>{if(text==='Broken')throw Error('Fixture render failure');return originalSetAgent(el,text);};");
  h.route(async url=>json(url.startsWith('/api/sessions/')?{id:'recoverable',title:'Recoverable',events:broken?[{type:'user',text:'Still valid',seq:1},{type:'llm_delta',text:'Broken',seq:2},{type:'status',text:'Checkpoint',seq:3},{type:'llm_replace',text:'Kept answer',seq:4},{type:'done',seq:5}]:[{type:'user',text:'Reopened',seq:1},{type:'llm_delta',text:'Works',seq:2},{type:'done',seq:3}]}:[]));
  await h.run("loadSession('recoverable')");
  assert.deepEqual(h.assistantTexts(),['Kept answer']);assert.equal(h.$('#msgs').classList.contains('replay'),false);assert.equal(h.run('sessionAction'),false);
  assert(h.$('#msgs').textContent.includes('部分历史内容未能显示'));assert.equal(h.errors.length,1);
  broken=false;await h.run("loadSession('recoverable')");assert.deepEqual(h.assistantTexts(),['Works']);assert.equal(h.$('#msgs').classList.contains('replay'),false);
});

test('complete application boot restores the selected conversation from localStorage',async()=>{
  const h=harness({storedSession:'last-session'});
  const saved={id:'last-session',title:'Last',run:runState('completed',3),events:[
    {type:'user',text:'hello',seq:1},{type:'llm_delta',text:'saved answer',seq:2},
    {type:'done',seq:3,run:runState('completed',3)}]};
  h.route(async url=>json(url==='/api/config'?h.config:url==='/api/sessions/last-session'?saved:[]));
  h.boot();
  await settleUntil(()=>h.run('lastEventSeq')===3,'Boot should reload the previous conversation.');
  assert.equal(h.run('curSession'),'last-session');
  assert.equal(h.storage.get('perfumer.session'),'last-session');
  assert.deepEqual(h.assistantTexts(),['saved answer']);
  assert.equal(h.run('runActive()'),false);
});

test('slow initial configuration finishes before restoring an active session context estimate',async()=>{
  const h=harness({storedSession:'slow-config-session'}),progress=controlledStream();let releaseConfig;
  const saved={id:'slow-config-session',title:'Running',run:runState('running',2),
    context:{context_length:32768,max_output_tokens:2048,input_tokens_estimate:4700},events:[
      {type:'run_status',seq:1,run:runState('running',1)},
      {type:'context',seq:2,context_length:32768,max_output_tokens:2048,input_tokens_estimate:4700}]};
  h.route(async url=>{
    if(url==='/api/config')return new Promise(resolve=>{releaseConfig=()=>resolve(json({...h.config,context_length:32768}));});
    if(url==='/api/sessions/slow-config-session')return json(saved);
    if(url.includes('/events?'))return progress.response;
    return json([]);
  });
  const boot=h.boot();
  assert.equal(h.requests.some(request=>request.url==='/api/sessions/slow-config-session'),false);
  assert.equal(h.storage.get('perfumer.session'),'slow-config-session','Selection must survive until configuration loads.');
  releaseConfig();
  await settleUntil(()=>h.requests.some(request=>request.url.includes('/events?')),'Restored running session reconnects after config.');
  assert.equal(h.run('lastContext.input_tokens_estimate'),4700);
  assert.equal(h.run('currentConfig.context_length'),32768);
  assert(h.$('#contextStat').textContent.includes('4.6K'));
  progress.push({type:'done',seq:3,run:runState('completed',3)});progress.end();
  await boot;
  assert.equal(h.run('lastContext.input_tokens_estimate'),4700);
  assert.equal(h.storage.get('perfumer.session'),'slow-config-session');
});

test('composer stops the active run, waits in cancelling, and returns to send only after the terminal event',async()=>{
  const h=harness(),progress=controlledStream();
  h.route(async(url,options)=>url.endsWith('/cancel')?json({run:runState('cancelling',2)}):
    url.includes('/events?')?progress.response:url==='/api/sessions/current'?json({run:runState('running')}):json([]));
  h.run("curSession='current';updateRun({id:'test-run',status:'running',seq:1});");
  const connected=h.run('reconnectRun()');
  await settleUntil(()=>h.requests.some(request=>request.url.includes('/events?')),'Event connection should open.');
  assert.equal(h.$('#btnSend').dataset.action,'stop');assert.equal(h.$('#btnSend').disabled,false);
  assert.equal(h.$('#runBar').hidden,true);
  await h.$('#btnSend').click();
  assert(h.requests.some(request=>request.url==='/api/sessions/current/cancel'&&request.options.method==='POST'));
  const cancelPost=h.requests.find(request=>request.url==='/api/sessions/current/cancel');
  assert.equal(cancelPost.options.headers['Content-Type'],'application/json');
  assert.deepEqual(JSON.parse(cancelPost.options.body),{run_id:'test-run'});
  assert.equal(h.run('currentRun.status'),'cancelling');
  assert.equal(h.$('#btnSend').disabled,true);
  assert.equal(h.$('#btnSend').dataset.action,'stop');
  progress.push({type:'run_status',seq:2,run:runState('cancelling',2)},
    {type:'run_status',seq:3,run:runState('cancelled',3)},
    {type:'done',seq:4,run:runState('cancelled',4)});
  progress.end();await connected;
  assert.equal(h.run('currentRun.status'),'cancelled');
  assert.equal(h.run('busy'),false);
  assert.equal(h.$('#btnSend').dataset.action,'send');assert.equal(h.$('#runBar').hidden,true);
  assert.equal(h.$('#btnSend').disabled,false);
});

test('failed reconnection exposes retry and never requests cancellation',async()=>{
  const h=harness();
  h.route(async url=>{if(url==='/api/sessions')return json([]);throw new Error('offline');});
  h.run("curSession='offline';updateRun({id:'test-run',status:'running'});");
  await h.run('reconnectRun()');
  assert.equal(h.requests.filter(request=>request.url==='/api/sessions/offline').length,3);
  assert.equal(h.$('#btnReconnect').hidden,false);
  assert.equal(h.$('#runBar').hidden,false);
  assert.equal(h.$('#btnSend').dataset.action,'stop');
  assert.equal(h.run('busy'),true);
  assert.equal(h.requests.some(request=>request.url.endsWith('/cancel')),false);
  h.route(async url=>url.includes('/events?')?eventResponse([{type:'done',seq:2,run:runState('completed',2)}]):
    json(url==='/api/sessions/offline'?{run:runState('completed',2)}:[]));
  await h.$('#btnReconnect').click();
  assert.equal(h.run('busy'),false);
  assert.equal(h.$('#btnReconnect').hidden,true);
  assert.equal(h.$('#runBar').hidden,true);
});

test('one composer control and per-turn divider preserve final elapsed status without a duplicate footer',()=>{
  assert(!html.includes('id="btnStop"'),'The independent stop button must be removed');
  const h=harness();h.run("curSession='controls';addUser('Calculate this structure')");
  for(const status of ['completed','failed','cancelled','interrupted']){
    h.context.finished={...runState(status,9),started_at:1000,ended_at:66000,elapsed_ms:65000};h.run('updateRun(finished);busy=false;syncInteractionState()');
    assert.equal(h.$('#runBar').hidden,true,status);assert.equal(h.$('#btnSend').dataset.action,'send',status);
    const divider=h.$('#msgs').querySelector('.conversation-divider');
    assert.equal(divider.dataset.status,status);assert.match(divider.textContent,/1:05$/);assert.match(divider.title,/结束于/);
    assert.equal(h.$('#runText').textContent,'');assert.equal(h.$('#msgs').querySelectorAll('.conversation-divider').length,1);
    assert.equal(h.$('#btnSend').disabled,false,status);
  }
  for(const lock of ['uploading','sessionAction']){
    h.run(`${lock}=true;syncInteractionState()`);assert.equal(h.$('#btnSend').disabled,true,lock);
    assert.equal(h.$('#btnSend').dataset.action,'send',lock);h.run(`${lock}=false;syncInteractionState()`);
  }
});

test('pending cancel ignores repeated clicks and survives ordinary control-state refresh',async()=>{
  const h=harness();let release;
  h.route(async url=>url.endsWith('/cancel')?new Promise(resolve=>{release=()=>resolve(json({run:runState('cancelling',2)}));}):json([]));
  h.run("curSession='pending';busy=true;streamActive=true;updateRun({id:'test-run',status:'running',seq:1});syncInteractionState()");
  const request=h.$('#btnSend').click();
  await settleUntil(()=>!!release,'Cancel POST should be pending');
  assert.equal(h.$('#btnSend').disabled,true);h.run('syncInteractionState()');
  assert.equal(h.$('#btnSend').disabled,true);h.$('#btnSend').click();h.run('cancelCurrentRun()');
  assert.equal(h.requests.filter(item=>item.url.endsWith('/cancel')).length,1);
  release();await request;await settleUntil(()=>h.run('currentRun.status')==='cancelling','Cancel should be acknowledged');
  assert.equal(h.$('#btnSend').disabled,true);assert.equal(h.$('#btnSend').dataset.action,'stop');
});

test('failed cancel leaves a retryable stop button without sending the draft',async()=>{
  const h=harness();let attempts=0;
  h.route(async url=>url.endsWith('/cancel')?(++attempts===1?{ok:false,status:500,json:async()=>({error:'temporary failure'})}:json({run:runState('cancelling',2)})):json([]));
  h.run("curSession='retry';busy=true;streamActive=true;updateRun({id:'test-run',status:'running',seq:1});syncInteractionState()");
  h.$('#inp').value='Keep this draft';await h.run('cancelCurrentRun()');
  assert.equal(h.run('currentRun.status'),'running');assert.equal(h.$('#btnSend').disabled,false);
  assert.equal(h.$('#btnSend').dataset.action,'stop');assert.equal(h.$('#inp').value,'Keep this draft');
  await h.run('cancelCurrentRun()');assert.equal(attempts,2);assert.equal(h.run('currentRun.status'),'cancelling');
  assert(!h.requests.some(item=>item.url==='/api/chat'));
});

test('late cancel acknowledgements cannot overwrite a later terminal event or another session/run',async()=>{
  for(const transition of ['terminal','session','run']){
    const h=harness();let release;
    h.route(async url=>url.endsWith('/cancel')?new Promise(resolve=>{release=()=>resolve(json({run:runState('cancelling',2)}));}):json([]));
    h.run("curSession='A';busy=true;streamActive=true;updateRun({id:'test-run',status:'running',seq:1});syncInteractionState()");
    const pending=h.run('cancelCurrentRun()');await settleUntil(()=>!!release,'Old cancellation is pending');
    if(transition==='terminal')h.run("updateRun({id:'test-run',status:'completed',seq:4});busy=false;syncInteractionState()");
    else if(transition==='session')h.run("curSession='B';rememberSelection();busy=true;updateRun({id:'other-run',status:'running',seq:8});syncInteractionState()");
    else h.run("updateRun({id:'next-run',status:'running',seq:8});syncInteractionState()");
    assert.equal(h.$('#btnSend').disabled,false,'An old pending cancellation must not disable the new run or completed composer');
    release();await pending;
    assert.equal(h.run('currentRun.status'),transition==='terminal'?'completed':'running',transition);
    assert.equal(h.run('currentRun.id'),transition==='terminal'?'test-run':transition==='session'?'other-run':'next-run',transition);
    assert.equal(h.requests.filter(item=>item.url.endsWith('/cancel')).length,1);
    assert.equal(h.requests.find(item=>item.url.endsWith('/cancel')).url,'/api/sessions/A/cancel');
    assert.deepEqual(JSON.parse(h.requests.find(item=>item.url.endsWith('/cancel')).options.body),{run_id:'test-run'},
      'Cancel targets the run captured before the later session/run transition');
    assert.equal(h.$('#btnSend').dataset.action,transition==='terminal'?'send':'stop');
  }
});

test('HTTP 409 cancellation reads the actual terminal state rather than treating the run as cancelled',async()=>{
  const h=harness();
  h.route(async url=>url.endsWith('/cancel')?{ok:false,status:409,json:async()=>({error:'Run already completed'})}:
    url==='/api/sessions/ended'?json({run:runState('completed',3)}):url.includes('/events?')?
      eventResponse([{type:'done',seq:3,run:runState('completed',3)}]):json([]));
  h.run("curSession='ended';busy=true;updateRun({id:'test-run',status:'running',seq:1});syncInteractionState()");
  await h.run('cancelCurrentRun()');
  assert(h.requests.some(item=>item.url==='/api/sessions/ended'));
  assert.equal(h.run('currentRun.status'),'completed');assert.equal(h.run('busy'),false);
  assert.equal(h.$('#btnSend').dataset.action,'send');assert.equal(h.$('#runBar').hidden,true);
});

test('stopping a disconnected run reconnects to cleanup events without starting another calculation',async()=>{
  const h=harness(),progress=controlledStream();
  h.route(async url=>url.endsWith('/cancel')?json({run:runState('cancelling',2)}):
    url==='/api/sessions/disconnected'?json({run:runState('cancelling',2)}):
      url.includes('/events?')?progress.response:json([]));
  h.run("curSession='disconnected';busy=true;streamActive=false;updateRun({id:'test-run',status:'running',seq:1});syncInteractionState()");
  h.$('#btnReconnect').hidden=false;h.$('#runBar').hidden=false;
  const pending=h.run('cancelCurrentRun()');
  await settleUntil(()=>h.requests.some(item=>item.url.includes('/events?'))&&h.$('#btnReconnect').hidden,'Disconnected cancellation reconnects to its existing event stream');
  assert.equal(h.$('#btnSend').disabled,true);assert.equal(h.$('#runBar').hidden,true);
  progress.push({type:'run_status',seq:3,run:runState('cancelled',3)},{type:'done',seq:4,run:runState('cancelled',4)});
  progress.end();await pending;
  assert.equal(h.run('currentRun.status'),'cancelled');assert.equal(h.run('busy'),false);
  assert.equal(h.$('#btnSend').dataset.action,'send');assert.equal(h.$('#btnSend').disabled,false);
  assert.equal(h.requests.filter(item=>item.url.endsWith('/cancel')).length,1);
  assert(!h.requests.some(item=>item.url==='/api/chat'));
});

test('Enter and IME confirmation never activate stop while a run is active',()=>{
  const h=harness();let clicks=0;
  h.run("curSession='typing';busy=true;updateRun({id:'test-run',status:'running',seq:1});syncInteractionState()");
  h.$('#btnSend').onclick=()=>clicks++;h.$('#inp').value='Draft during calculation';
  const event=extra=>({key:'Enter',shiftKey:false,preventDefault(){},...extra});
  h.$('#inp').fire('keydown',event());h.$('#inp').fire('keydown',event({shiftKey:true}));
  h.$('#inp').fire('keydown',event({isComposing:true}));h.$('#inp').fire('keydown',event({keyCode:229}));
  h.run('busy=false');h.$('#inp').fire('keydown',event());
  assert.equal(clicks,0,'runActive must gate Enter even between busy-state updates');
  assert.equal(h.$('#inp').value,'Draft during calculation');assert.equal(h.requests.length,0);
  h.run("updateRun({id:'test-run',status:'completed',seq:3});syncInteractionState()");
  h.$('#inp').fire('keydown',event());assert.equal(clicks,1,'Idle Enter still sends');
});

test('send/stop/stopping labels and accessible names follow UI language',()=>{
  const h=harness();h.run("curSession='labels'");
  for(const language of ['zh','en'])for(const status of ['completed','queued','running','cancelling']){
    h.context.locale=language;h.context.state=runState(status,2);
    h.run("uiLanguage=locale;busy=['queued','running','cancelling'].includes(state.status);updateRun(state);syncInteractionState()");
    const label=h.$('#sendLabel').textContent;
    assert.equal(h.$('#btnSend').getAttribute('aria-label'),label);
    assert(label.length>0);assert.equal(/\p{Script=Han}/u.test(label),language==='zh');
    assert.equal(h.$('#btnSend').dataset.action,status==='completed'?'send':'stop');
    assert.equal(h.$('#btnSend').disabled,status==='cancelling');
    assert.match(label,status==='completed'?(language==='zh'?/发送/:/Send/i):status==='cancelling'?(language==='zh'?/正在停止/:/Stopping/i):(language==='zh'?/停止任务/:/Stop/i));
    assert.equal(h.$('#runBar').hidden,true);
  }
});

test('a POST disconnected before its first status checks the server and never repeats the POST',async()=>{
  const h=harness();
  h.run("curSession='uncertain'");
  h.route(async(url,options)=>{
    if(url==='/api/chat')throw new TypeError('Connection lost before headers');
    if(url==='/api/sessions/uncertain')return json({run:runState('running',1)});
    if(url.includes('/events?'))return eventResponse([{type:'run_status',seq:1,run:runState('running',1)},
      {type:'llm_delta',seq:2,text:'Recovered answer'},
      {type:'done',seq:3,run:runState('completed',3)}]);
    return json([]);
  });
  await h.run("send('/api/chat',{session:'uncertain',message:'hello'})");
  assert.equal(h.requests.filter(request=>request.url==='/api/chat').length,1);
  assert(h.requests.some(request=>request.url==='/api/sessions/uncertain/events?after=0'));
  assert.deepEqual(h.assistantTexts(),['Recovered answer']);
  assert.equal(h.run('busy'),false);
});

test('a broken stream reconnects into the existing partial reply instead of a new bubble',async()=>{
  const h=harness();let read=0;
  h.run("curSession='partial'");
  h.route(async url=>{
    if(url==='/api/chat')return {ok:true,body:{getReader:()=>({read:async()=>{
      if(read++)throw new TypeError('Midstream disconnect');
      return {done:false,value:new TextEncoder().encode(JSON.stringify({type:'run_status',seq:1,run:runState('running',1)})+'\n'+
        JSON.stringify({type:'llm_delta',seq:2,text:'First half '})+'\n')};
    }})}};
    if(url==='/api/sessions/partial')return json({run:runState('running',2)});
    if(url.includes('/events?'))return eventResponse([{type:'llm_delta',seq:3,text:'second half'},
      {type:'done',seq:4,run:runState('completed',4)}]);
    return json([]);
  });
  await h.run("send('/api/chat',{session:'partial',message:'hello'})");
  assert(h.requests.some(request=>request.url==='/api/sessions/partial/events?after=2'));
  assert.deepEqual(h.assistantTexts(),['First half second half']);
  assert.equal(h.requests.filter(request=>request.url==='/api/chat').length,1);
});

test('uncertain POST with no saved task unlocks cleanly, while explicit HTTP rejection does not reconnect',async()=>{
  const missing=harness();missing.run("curSession='missing'");
  missing.route(async url=>{
    if(url==='/api/chat')throw new TypeError('offline');
    if(url==='/api/sessions/missing')return {ok:false,status:404,json:async()=>({error:'Not found'})};
    return json([]);
  });
  await missing.run("send('/api/chat',{session:'missing',message:'hello'})");
  assert.equal(missing.run('busy'),false);
  assert.equal(missing.run('currentRun'),null);
  const rejected=harness();rejected.run("curSession='rejected'");
  rejected.route(async url=>url==='/api/chat'?{ok:false,status:400,json:async()=>({error:'Invalid request'})}:json([]));
  await rejected.run("send('/api/chat',{session:'rejected',message:'hello'})");
  assert.equal(rejected.requests.some(request=>request.url==='/api/sessions/rejected'),false);
  assert.equal(rejected.run('busy'),false);
});

test('memory panel creates a conversation, shows safe file links, saves pinned notes and searches history',async()=>{
  const h=harness();
  const memory={notes:'SILVER-WSe2',enabled:true,files:[
    {path:'uploads/单层 WSe2 (2).cif',availability:'present'},
    {path:'uploads/missing.cif',availability:'missing'}]};
  h.route(async(url,options)=>{
    if(url==='/api/sessions'&&options?.method==='POST')return json({id:'memory-session'});
    if(url.includes('/memory?q='))return json({results:[{source:'assistant',event_index:9,excerpt:'<img src=x> historical claim'}]});
    if(url.endsWith('/memory')){
      if(options?.method==='POST')Object.assign(memory,JSON.parse(options.body));
      return json({memory,preview:'Remembered requirements'});
    }
    return json([]);
  });
  await h.$('#btnMemory').click();
  assert.equal(h.run('curSession'),'memory-session');
  assert.equal(h.$('#memoryModal').style.display,'flex');
  assert.equal(h.$('#memoryNotes').value,'SILVER-WSe2');
  const files=h.$('#memoryFiles').children;
  assert.equal(files[0].tagName,'A');
  assert.equal(files[0].href,'/artifacts/memory-session/uploads/'+encodeURIComponent('单层 WSe2 (2).cif')+'?download=1');
  assert.equal(files[1].tagName,'DIV');
  h.$('#memoryNotes').value='Updated pinned constraint';h.$('#memoryEnabled').checked=false;
  await h.$('#memorySave').click();
  assert.equal(memory.notes,'Updated pinned constraint');assert.equal(memory.enabled,false);
  assert(h.$('#memoryError').textContent.includes('已保存'));
  h.$('#memoryQuery').value='claim';await h.$('#memorySearch').click();
  assert(h.$('#memoryResults').textContent.includes('助手历史陈述（未验证）'));
  assert(h.$('#memoryResults').textContent.includes('<img src=x>'));
  assert.equal(h.$('#memoryResults').innerHTML,'');
  assert.equal(h.run('sessionAction'),false);
});

test('running tasks allow memory inspection but block mutation and export',async()=>{
  const h=harness();
  h.run("curSession='running-memory';busy=true;updateRun({status:'running'});currentConfig.memory_enabled=false;");
  h.route(async()=>json({memory:{notes:'Keep this note',enabled:true,files:[]},preview:'Saved preview'}));
  await h.$('#btnMemory').click();
  assert.equal(h.$('#memoryNotes').value,'Keep this note');
  assert(h.$('#memoryPreview').textContent.includes('全局设置已关闭记忆注入'));
  assert.equal(h.$('#memorySave').disabled,true);
  assert.equal(h.$('#memoryExport').disabled,true);
  const calls=h.requests.length;
  await h.$('#memorySave').onclick();await h.$('#memoryExport').onclick();
  assert.equal(h.requests.length,calls);
});

test('a terminal run unlocks memory actions without changing unsaved notes or their checkbox',async()=>{
  const h=harness();
  h.run("curSession='editing-memory';busy=true;updateRun({status:'running'});");
  h.route(async()=>json({memory:{notes:'Saved note',enabled:true,files:[]},preview:'Saved preview'}));
  await h.$('#btnMemory').click();
  assert.equal(h.$('#memorySave').disabled,true);
  assert.equal(h.$('#memoryExport').disabled,true);
  h.$('#memoryNotes').value='My unsaved edit';h.$('#memoryEnabled').checked=false;
  const requests=h.requests.length;
  h.run("updateRun({status:'completed'})");
  assert.equal(h.$('#memorySave').disabled,false);
  assert.equal(h.$('#memoryExport').disabled,false);
  assert.equal(h.$('#memoryNotes').value,'My unsaved edit');
  assert.equal(h.$('#memoryEnabled').checked,false);
  assert.equal(h.requests.length,requests,'Updating task state must not reload memory.');
});

test('a late memory response cannot overwrite another conversation panel',async()=>{
  const h=harness();let releaseA;
  h.route(async url=>{
    if(url==='/api/sessions/A/memory')return new Promise(resolve=>{releaseA=()=>resolve(json({memory:{notes:'A only',enabled:true,files:[]},preview:'A'}));});
    if(url==='/api/sessions/B/memory')return json({memory:{notes:'B only',enabled:true,files:[]},preview:'B'});
    return json([]);
  });
  h.run("curSession='A'");const pendingA=h.$('#btnMemory').click();
  await settleUntil(()=>!!releaseA,'First memory response is pending.');
  h.$('#memoryClose').click();
  // Closing the dialog permits selecting another conversation before its prior
  // HTTP response arrives. The second panel must remain scoped to that session.
  h.run("curSession='B'");await h.$('#btnMemory').click();
  assert.equal(h.$('#memoryNotes').value,'B only');
  releaseA();await pendingA;
  assert.equal(h.$('#memoryNotes').value,'B only');
});

test('deleting a conversation clears its memory UI and suppresses late search results',async()=>{
  const h=harness();let release;
  h.route(async url=>url.includes('/memory?q=')?new Promise(resolve=>{release=()=>resolve(json({results:[{source:'user',excerpt:'Deleted secret'}]}));}):
    json({memory:{notes:'Deleted note',enabled:true,files:[{path:'uploads/private.cif',availability:'present'}]},preview:'Deleted preview'}));
  h.run("curSession='A'");await h.$('#btnMemory').click();h.$('#memoryQuery').value='secret';
  const pending=h.$('#memorySearch').click();await settleUntil(()=>!!release,'Search is pending.');
  h.run("window.perfumerMemorySessionDeleted('A')");release();await pending;
  assert.equal(h.$('#memoryModal').style.display,'none');assert.equal(h.$('#memoryNotes').value,'');
  assert.equal(h.$('#memoryQuery').value,'');assert.equal(h.$('#memoryPreview').textContent,'');
  assert.equal(h.$('#memoryResults').textContent,'');assert.equal(h.$('#memoryFiles').children.length,0);
  assert.equal(h.$('#memorySave').disabled,true);assert.equal(h.$('#memoryExport').disabled,true);
});

test('deleting another conversation leaves the selected conversation memory intact',async()=>{
  const h=harness();h.route(async()=>json({memory:{notes:'B note',enabled:true,files:[]},preview:'B preview'}));
  h.run("curSession='B'");await h.$('#btnMemory').click();h.$('#memoryNotes').value='B unsaved edit';
  h.run("window.perfumerMemorySessionDeleted('A')");
  assert.equal(h.$('#memoryModal').style.display,'flex');assert.equal(h.$('#memoryNotes').value,'B unsaved edit');
  assert.equal(h.$('#memoryPreview').textContent,'B preview');assert.equal(h.$('#memorySave').disabled,false);
});

test('a failed memory load clears previous notes and never enables saving them into the new session',async()=>{
  const h=harness();
  h.route(async url=>url==='/api/sessions/A/memory'?json({memory:{notes:'A only',enabled:true,files:[]},preview:'A'}):
    {ok:false,json:async()=>({error:'Read failed'})});
  h.run("curSession='A'");await h.$('#btnMemory').click();
  assert.equal(h.$('#memoryNotes').value,'A only');
  h.$('#memoryClose').click();h.run("curSession='B'");await h.$('#btnMemory').click();
  assert.equal(h.$('#memoryNotes').value,'');
  assert.equal(h.$('#memorySave').disabled,true);
  assert.equal(h.$('#memoryExport').disabled,true);
  assert(h.$('#memoryError').textContent.includes('操作未完成'));
  const before=h.requests.length;await h.$('#memorySave').onclick();
  assert.equal(h.requests.length,before,'Even direct save invocation must reject an unloaded panel.');
});

for(const operation of ['save','search','export'])test(`late memory ${operation} completion cannot alter a different conversation`,async()=>{
  const h=harness();let release;
  h.route(async(url,options)=>{
    if(operation==='save'&&url==='/api/sessions/A/memory'&&options?.method==='POST')
      return new Promise(resolve=>{release=()=>resolve(json({ok:true}));});
    if(operation==='search'&&url.startsWith('/api/sessions/A/memory?q='))
      return new Promise(resolve=>{release=()=>resolve(json({results:[{source:'user',excerpt:'A result'}]}));});
    if(operation==='export'&&url==='/api/sessions/A/export')
      return {ok:true,blob:()=>new Promise(resolve=>{release=()=>resolve({bytes:'A bundle'});})};
    const id=url.includes('/A/')?'A':'B';
    return json({memory:{notes:id+' only',enabled:true,files:[]},preview:id});
  });
  h.run("curSession='A';replyLanguage='zh';uiLanguage='zh'");await h.$('#btnMemory').click();
  const button=h.$({save:'#memorySave',search:'#memorySearch',export:'#memoryExport'}[operation]);
  const pending=button.click();
  await settleUntil(()=>!!release,'Memory operation should remain pending.');
  h.$('#memoryClose').click();h.run("curSession='B';replyLanguage='en';uiLanguage='en'");await h.$('#btnMemory').click();
  assert.equal(h.$('#memoryTitle').textContent,'Conversation memory and files');
  h.$('#memoryResults').textContent='B result';
  release();await pending;
  assert.equal(h.$('#memoryNotes').value,'B only');
  assert.equal(h.$('#memoryError').textContent,'');
  assert.equal(h.$('#memoryResults').textContent,'B result');
  assert.equal(h.$('#memorySave').disabled,false);
  assert.equal(h.$('#memoryExport').disabled,false);
  if(operation==='export')assert.equal(h.context.document.body.children.length,0,'Closing the old panel must suppress its delayed download.');
  if(operation==='save')assert.equal(h.requests.filter(request=>request.url==='/api/sessions/B/memory'&&request.options?.method==='POST').length,0);
});
