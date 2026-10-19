import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {test} from 'node:test';

const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8').replace(/\r\n/g,'\n');
const script=[...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)]
  .find(match=>!/\bsrc\s*=/i.test(match[1])&&/^\s*const \$=/.test(match[2]))?.[2];
assert(script,'Find the inline application script independently of external scripts');
new vm.Script(script); // Parse the complete script, including untouched regions.
function region(start,end){ return script.slice(script.indexOf(start),script.indexOf(end,script.indexOf(start))); }
function harness({storage=new Map()}={}){
  const elements=new Map(), requests=[], users=[], statuses=[];let document;
  function element(tag='div'){
    const listeners={}, children=new Map(),classes=new Set(),attributes={};
    return {tagName:String(tag).toUpperCase(),children:[],value:'',textContent:'',innerHTML:'',style:{},dataset:{},disabled:false,hidden:false,isConnected:true,
      scrollTop:0,scrollHeight:1000,clientHeight:200,
      classList:{add:(...keys)=>keys.forEach(key=>classes.add(key)),remove:(...keys)=>keys.forEach(key=>classes.delete(key)),
        contains:key=>classes.has(key),toggle(key,on){if(on??!classes.has(key))classes.add(key);else classes.delete(key);}},
      addEventListener(type,callback){ (listeners[type]??=[]).push(callback); },
      fire(type,event={}){ for(const callback of listeners[type]||[])callback({target:this,preventDefault(){},stopPropagation(){},...event}); },
      click(event={stopPropagation(){}}){ if(!this.disabled) return this.onclick?.(event); },
      focus(){document.activeElement=this;},
      contains(target){return target===this||[...children.values()].some(child=>child.contains(target));},
      getBoundingClientRect(){return {left:0,top:0,right:180,bottom:36,width:180,height:90};},
      querySelector(selector){ if(!children.has(selector)) children.set(selector,element()); return children.get(selector); },
      querySelectorAll(selector){return selector==='button'?this.children.flatMap(child=>[...(child.tagName==='BUTTON'?[child]:[]),...child.querySelectorAll(selector)]):[];},
      setAttribute(key,value){attributes[key]=String(value);},getAttribute:key=>attributes[key],removeAttribute(key){delete attributes[key];},
      replaceChildren(...items){this.children=items;},
      appendChild(child){ this.children.push(child);this.scrollHeight+=50; return child; }};
  }
  const $=selector=>{ if(!elements.has(selector)) elements.set(selector,element()); return elements.get(selector); };
  document={...element(),querySelectorAll(){return [];},createElement:element,body:element(),activeElement:null};
  const window={...element(),innerWidth:1280,innerHeight:800};
  for(const selector of ['#sessionMenu','#runBar','#btnReconnect'])$(selector).hidden=true;
  const context=vm.createContext({$,navigator:{language:'zh-CN'},
    document,
    msgs:$('#msgs'),console,Date,Math,JSON,encodeURIComponent,TextDecoder,
    localStorage:{getItem:key=>storage.get(key)||null,setItem:(key,value)=>storage.set(key,String(value)),removeItem:key=>storage.delete(key)},window,
    setTimeout(){},setInterval(){return 1;},clearInterval(){},md:value=>value,requests,users,statuses,
    fetch:async(url,options)=>{ requests.push({url,options}); return {ok:true,json:async()=>[]}; },
    agentEl:null,agentAcc:'',lastBand:null,lastRelax:null,lastStruct:null,_bandChart:null,_relaxChart:null,
    clearArtifacts(){},closeArtifactsPanel(){},clearStructureView(){},playShowcase(){},handleEvent(){},stopStream(){},updateContext(){},consume:async()=>{},
  });
  vm.runInContext(fs.readFileSync(new URL('../web/result-store.js',import.meta.url),'utf8'),context);context.PerfumerResultStore=context.window.PerfumerResultStore;context.refreshResultPicker=()=>{};context.resultStatus=status=>status;context.resultStore=context.PerfumerResultStore.create(null);context.selectedResult=null;context._mol=null;context.navigationRevision=0;context.persistedSessions=new Set();
  vm.runInContext(region('let busy=false','/* ---------- markdown'),context);
  vm.runInContext("uiLanguage='zh';const openTools={};let looseLog=null;const currentConfig={band_smoothing:true};",context);
  vm.runInContext(region('/* ---------- message DOM','const openTools='),context);
  vm.runInContext(region('/* ---------- event stream handling','/* ---------- NDJSON stream consume'),context);
  vm.runInContext(region('/* ---------- NDJSON stream consume','/* ---------- endpoint config'),context);
  vm.runInContext('addUser=text=>users.push(text); addStatus=text=>statuses.push(text); const consumeActual=consume; consume=async()=>{};',context);
  return {context,$,document,storage,requests,users,statuses,run:code=>vm.runInContext(code,context)};
}

test('Chinese IME confirmation never sends, normal Enter sends, Shift+Enter stays multiline',()=>{
  const h=harness(); let clicks=0; h.$('#btnSend').onclick=()=>clicks++;
  const event=extra=>({key:'Enter',shiftKey:false,preventDefault(){},...extra});
  h.$('#inp').fire('keydown',event({isComposing:true}));
  h.$('#inp').fire('keydown',event({keyCode:229}));
  h.$('#inp').fire('compositionstart');
  h.$('#inp').fire('keydown',event());
  assert.equal(clicks,0);
  h.$('#inp').fire('compositionend');
  h.$('#inp').fire('keydown',event({shiftKey:true}));
  assert.equal(clicks,0);
  h.$('#inp').fire('keydown',event());
  assert.equal(clicks,1);
});

test('streaming follows the bottom but does not pull readers away from earlier messages',()=>{
  const h=harness(), pane=h.$('#msgs'), body=h.$('#agent');
  pane.scrollTop=150;
  h.context.agent=body;
  h.run("setAgent(agent,'partial reply')");
  assert.equal(pane.scrollTop,150);
  pane.scrollTop=800;
  h.run("setAgent(agent,'continued reply')");
  assert.equal(pane.scrollTop,1000);
});

test('upload only saves an attachment, preserves the draft and focus, and never starts an automatic chat',async()=>{
  const h=harness(); let release;
  h.context.file={name:'单层 WSe2.cif',arrayBuffer:()=>new Promise(resolve=>{release=resolve;})};
  h.context.fetch=async(url,options)=>{ h.requests.push({url,options}); return {ok:true,json:async()=>url.startsWith('/api/upload')?{ok:true,path:'uploads/单层 WSe2 (2).cif',size:3}:[]}; };
  h.run("curSession='upload_session'; replyLanguage='zh'; send=async(url,body)=>requests.push({url,body,locked:interactionLocked()});");
  h.$('#inp').focus();
  h.$('#chatTitle').textContent='Si / Ge research';
  const operation=h.run('uploadFile(file)');
  assert.equal(h.run('uploading'),true);
  assert.equal(h.$('#btnNew').disabled,true);
  h.$('#btnNew').onclick();
  await h.run("loadSession('other_session')");
  h.$('#inp').value='Should remain a draft'; h.$('#btnSend').onclick();
  assert.equal(h.run('curSession'),'upload_session');
  assert.equal(h.$('#inp').value,'Should remain a draft');
  assert.equal(h.requests.length,0);
  release(new Uint8Array([1,2,3]).buffer);
  await operation;
  assert(h.requests[0].url.includes('session=upload_session'));
  assert.equal(h.requests[1].url,'/api/sessions');
  assert.equal(h.requests.length,2);
  assert.equal(h.users.length,0);
  assert.equal(h.$('#inp').value,'Should remain a draft');
  assert.equal(h.document.activeElement,h.$('#inp'));
  assert.equal(h.$('#composerAttachments').hidden,false);
  assert.equal(h.$('#composerAttachments').children[0].children[0].textContent,'单层 WSe2.cif');
  assert.equal(h.$('#chatTitle').textContent,'Si / Ge research','Uploading preserves the conversation title');
  assert.equal(h.$('#composerAttachments').children[0].children[0].title,'uploads/单层 WSe2 (2).cif');
  assert.equal(h.run('pendingAttachments()[0].path'),'uploads/单层 WSe2 (2).cif');
  assert.equal(h.run('uploading'),false);
});

test('late upload success or failure never changes a replacement conversation or new-chat view',async()=>{
  for(const destination of ['other',null])for(const success of [true,false]){
    const h=harness();let finishUpload,startedUpload;
    const uploadStarted=new Promise(resolve=>{startedUpload=resolve;});
    h.context.file={name:'original.cif',arrayBuffer:async()=>new Uint8Array([1]).buffer};
    h.context.fetch=async(url,options)=>{
      h.requests.push({url,options});
      if(url.startsWith('/api/upload'))return new Promise(resolve=>{finishUpload=resolve;startedUpload();});
      return {ok:true,json:async()=>[]};
    };
    h.run("curSession='original';queueAttachment('other',{path:'uploads/keep.cif'})");
    const operation=h.run('uploadFile(file)');await uploadStarted;
    assert.equal(h.run('uploading'),true);
    h.context.destination=destination;h.run('curSession=destination;rememberSelection()');
    h.$('#chatTitle').textContent='Replacement view';h.$('#inp').value='New draft';h.$('#jsonview').textContent='Other results';
    const newFocus=h.$('#anotherControl');newFocus.focus();
    finishUpload({ok:success,status:success?200:500,json:async()=>success?{ok:true,path:'uploads/original.cif',filename:'original.cif',size:1}:{error:'upload fixture failed'}});
    await operation;
    assert.equal(h.run('curSession'),destination);
    assert.equal(h.$('#chatTitle').textContent,'Replacement view');assert.equal(h.$('#inp').value,'New draft');
    assert.equal(h.$('#jsonview').textContent,'Other results');assert.equal(h.document.activeElement,newFocus);
    assert.equal(h.statuses.length,0);assert.equal(h.users.length,0);
    assert.equal(h.run("pendingAttachments('original').length"),success?1:0);
    assert.equal(h.run("pendingAttachments('other')[0].path"),'uploads/keep.cif');
    assert.equal(h.$('#composerAttachments').hidden,destination===null);
    assert(!h.requests.some(request=>request.url==='/api/chat'));
  }
});

test('a delayed user confirmation consumes only attachments belonging to its request session',async()=>{
  const h=harness();let acceptRequest;
  h.run("curSession='first';queueAttachment('first',{path:'uploads/same.cif'});queueAttachment('second',{path:'uploads/same.cif'});consume=consumeActual;refreshChatlist=async()=>{};");
  h.context.fetch=async(url,options)=>{h.requests.push({url,options});return new Promise(resolve=>{acceptRequest=resolve;});};
  const sending=h.run("send('/api/chat',{session:'first',message:'Inspect it',attachments:['uploads/same.cif']})");
  h.run("curSession='second';rememberSelection();lastEventSeq=7");
  let read=0;
  const data=new TextEncoder().encode(JSON.stringify({type:'user',seq:50,text:'Inspect it',attachments:['uploads/same.cif']})+'\n');
  acceptRequest({ok:true,body:{getReader:()=>({read:async()=>read++?{done:true}:{done:false,value:data}})}});
  await sending;
  assert.equal(h.run("pendingAttachments('first').length"),0);
  assert.equal(h.run("pendingAttachments('second').length"),1);
  assert.equal(h.run('lastEventSeq'),7,'An old stream must not change the active session cursor');
  assert.equal(h.$('#composerAttachments').children.length,1);
});

test('explicit send keeps the question separate from paths and consumes attachments only after the user event',async()=>{
  const h=harness();
  h.run("curSession='sample';queueAttachment(curSession,{path:'uploads/中文名称.cif'});refreshChatlist=async()=>{};");
  h.$('#inp').value='Predict its band structure.';
  await h.$('#btnSend').click();
  assert.deepEqual(JSON.parse(h.requests[0].options.body),{session:'sample',message:'Predict its band structure.',attachments:['uploads/中文名称.cif']});
  assert.equal(h.run('pendingAttachments().length'),1,'A successful response alone is not a saved user-event acknowledgment');
  h.run("handleEvent({type:'user',seq:1,text:'Predict its band structure.',attachments:['uploads/中文名称.cif']})");
  assert.equal(h.run('pendingAttachments().length'),0);
  assert.equal(h.$('#composerAttachments').hidden,true);
});

test('attachment-only send works and an HTTP rejection leaves attachments available for retry',async()=>{
  const h=harness();
  h.run("curSession='sample';queueAttachment(curSession,{path:'uploads/WSe2.cif'});refreshChatlist=async()=>{};");
  h.context.fetch=async(url,options)=>{h.requests.push({url,options});return {ok:false,status:400,json:async()=>({error:'fixture rejection'})};};
  await h.$('#btnSend').click();
  assert.deepEqual(JSON.parse(h.requests[0].options.body),{session:'sample',message:'',attachments:['uploads/WSe2.cif']});
  assert.equal(h.run('pendingAttachments().length'),1);
  assert.equal(h.$('#composerAttachments').querySelectorAll('button')[0].disabled,false);
  await h.$('#btnSend').click();
  assert.equal(h.requests.length,2);
  assert.equal(h.run('pendingAttachments().length'),1);
});

test('pending attachments restore per session, preserve duplicate filenames, and persist local removal without deleting files',()=>{
  const h=harness(),events=[
    {type:'upload',path:'uploads/old.cif'},
    {type:'user',text:'Earlier request',attachments:['uploads/old.cif']},
    {type:'upload',path:'uploads/legacy.cif'},
    {type:'user',source:'upload',text:'I uploaded the structure file "uploads/legacy.cif" to the workspace. Read it.'},
    {type:'upload',path:'uploads/<img onerror=alert(1)>.cif'},
    {type:'upload',path:'uploads/sample.cif'},
    {type:'upload',path:'uploads/sample (2).cif',original_name:'sample.cif'},
  ];
  h.context.events=events;h.run("curSession='first';restorePendingAttachments(curSession,events)");
  assert.equal(h.run('pendingAttachments().length'),3);
  const firstChip=h.$('#composerAttachments').children[0];
  assert.equal(firstChip.children[0].textContent,'<img onerror=alert(1)>.cif');
  assert.equal(firstChip.children[0].innerHTML,'','The filename is assigned as text, never markup');
  firstChip.children[1].click();
  assert.equal(h.run('pendingAttachments().length'),2);assert.equal(h.requests.length,0);
  h.run("curSession='second';rememberSelection()");assert.equal(h.$('#composerAttachments').hidden,true);
  h.run("curSession='first';rememberSelection()");assert.equal(h.$('#composerAttachments').children.length,2);
  const restored=harness({storage:h.storage});restored.context.events=events;
  restored.run("curSession='first';restorePendingAttachments(curSession,events)");
  assert.deepEqual(JSON.parse(restored.run('JSON.stringify(pendingAttachments().map(file=>file.path))')),['uploads/sample.cif','uploads/sample (2).cif']);
  assert.equal(restored.$('#composerAttachments').children[1].children[0].textContent,'sample.cif','Restored attachments display the original name while keeping distinct storage paths');
  restored.run("uiLanguage='en';renderComposerAttachments()");
  assert.match(restored.$('#composerAttachments').querySelectorAll('button')[0].getAttribute('aria-label'),/^Remove attachment/);
});

test('pending attachment removal is locked during operations and more than 20 attachments stay queued',async()=>{
  const h=harness();
  h.run("curSession='sample';queueAttachment(curSession,{path:'uploads/sample.cif'})");
  for(const lock of ['busy','uploading','sessionAction']){
    h.run(`${lock}=true;syncInteractionState()`);
    const button=h.$('#composerAttachments').querySelectorAll('button')[0];assert.equal(button.disabled,true);button.click();
    assert.equal(h.run('pendingAttachments().length'),1);h.run(`${lock}=false;syncInteractionState()`);
  }
  h.run("updateRun({id:'active',status:'running'})");
  assert.equal(h.$('#composerAttachments').querySelectorAll('button')[0].disabled,true);
  h.run("updateRun(null);for(let i=0;i<20;i++)queueAttachment(curSession,{path:'uploads/extra'+i+'.cif'})");
  await h.$('#btnSend').click();
  assert.equal(h.requests.length,0);assert.equal(h.run('pendingAttachments().length'),21);
  assert.match(h.statuses.at(-1),/20/);
});

test('failed upload unlocks controls and never starts an automatic chat',async()=>{
  const h=harness();
  h.context.file={name:'WSe2.cif',arrayBuffer:async()=>{throw new Error('read failure');}};
  h.run("curSession='sample'");
  await h.run('uploadFile(file)');
  assert.equal(h.run('uploading'),false);
  assert.equal(h.$('#btnSend').disabled,false);
  assert.equal(h.requests.length,0);
  assert(h.statuses.at(-1).includes('上传失败'));
});

test('busy archive/restore is blocked; idle actions use soft archive and restore endpoints',async()=>{
  const h=harness();
  h.run("refreshChatlist=async()=>{}; loadSession=async id=>requests.push({loaded:id}); busy=true;");
  await h.run("changeSessionArchive({id:'old_session'},false)");
  assert.equal(h.requests.length,0);
  h.run('busy=false');
  await h.run("changeSessionArchive({id:'old_session'},false)");
  assert.equal(h.requests[0].options.method,'DELETE');
  assert.equal(h.requests[0].url,'/api/sessions/old_session');
  await h.run("changeSessionArchive({id:'old_session'},true)");
  assert.equal(h.requests[1].options.method,'POST');
  assert.equal(h.requests[1].url,'/api/sessions/old_session/restore');
  assert.equal(h.requests[2].loaded,'old_session');
  assert.equal(h.run('sessionAction'),false);
});

test('the archive list has a persistent entry point and send completion refreshes the list',async()=>{
  const h=harness();
  assert(html.includes('id="btnArchives"'));
  await h.$('#btnArchives').onclick();
  await Promise.resolve();
  assert.equal(h.requests[0].url,'/api/archives');
  h.run('refreshChatlist=async()=>requests.push({refreshed:true})');
  await h.run("send('/api/chat',{session:'sample',message:'hello'})");
  assert.equal(h.requests.at(-1).refreshed,true);
  assert.equal(h.run('busy'),false);
});

test('error replies show the actual classified message as text and retain diagnostics',()=>{
  const h=harness();
  h.run("handleEvent({type:'error',message:'无法连接本地 LLM 服务。<img src=x>',raw_message:'fetch failed',diagnostics:{code:'ECONNREFUSED'}})");
  const reply=h.$('#msgs').children.at(-1).querySelector('.body');
  assert.equal(reply.textContent,'⚠ 无法连接本地 LLM 服务。<img src=x>');
  assert.equal(reply.innerHTML,'');
  assert.equal(JSON.parse(h.$('#jsonview').textContent).diagnostics.code,'ECONNREFUSED');
});
