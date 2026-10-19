/** Real inline deletion handlers in a lightweight DOM. All fetches are isolated fixtures. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {test} from 'node:test';

const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8').replace(/\r\n/g,'\n');
const app=[...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)]
  .find(match=>!/\bsrc\s*=/i.test(match[1])&&/^\s*const \$=/.test(match[2]))?.[2];
assert(app);const boot=app.indexOf('/* ---------- boot:');assert(boot>0);
const modules=['ui-language','memory'].map(name=>fs.readFileSync(new URL(`../web/${name}.js`,import.meta.url),'utf8'));
for(const code of [app,...modules])new vm.Script(code);
const json=(value,status=200)=>({ok:status>=200&&status<300,status,json:async()=>structuredClone(value)});
const deleted=id=>json({ok:true,id,deleted:true,files_deleted:true});
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};
const session=(id,title=id)=>({id,title,turns:2,updated:Date.now(),run:{id:id+'-run',status:'completed'}});

function harness({language='en'}={}){
  const nodes=new Map(),requests=[],storage=new Map(),staticLabels=[];let document;
  function node(tag='div'){
    const queries=new Map(),classes=new Set(),attrs={},listeners={};let text='',markup='';
    const item={tagName:tag.toUpperCase(),dataset:{},children:[],style:{},disabled:false,hidden:false,isConnected:true,
      value:'',checked:false,options:[],scrollTop:0,scrollHeight:1000,clientHeight:360,
      classList:{add:(...keys)=>keys.forEach(key=>classes.add(key)),remove:(...keys)=>keys.forEach(key=>classes.delete(key)),
        contains:key=>classes.has(key),toggle(key,on){if(on??!classes.has(key))classes.add(key);else classes.delete(key);}},
      setAttribute(key,value){attrs[key]=String(value);},getAttribute:key=>attrs[key],removeAttribute(key){delete attrs[key];},
      focus(){document.activeElement=this;},
      contains(target){return target===this||this.children.some(child=>child.contains(target))||[...queries.values()].some(child=>child.contains(target));},
      getBoundingClientRect(){return {left:12,top:48,right:212,bottom:84,width:200,height:90};},
      addEventListener(name,callback){(listeners[name]??=[]).push(callback);},
      fire(name,event={}){for(const callback of listeners[name]||[])callback({target:this,preventDefault(){},stopPropagation(){},...event});},
      click(event={stopPropagation(){}}){if(!this.disabled)return this.onclick?.(event);},
      querySelector(selector){if(selector==='button:not(:disabled)')return this.querySelectorAll(selector)[0]||null;
        if(!queries.has(selector))queries.set(selector,node());return queries.get(selector);},
      querySelectorAll(selector){return this===$('#sessionMenu')&&selector==='button:not(:disabled)'?
        [$('#sessionMenuArchive'),$('#sessionMenuDelete')].filter(button=>!button.disabled):[];},
      appendChild(child){this.children.push(child);return child;},append(...children){this.children.push(...children);},
      replaceChildren(...children){this.children=children;text='';markup='';},add(option){this.options.push(option);},remove(){this.isConnected=false;},
    };
    Object.defineProperties(item,{
      textContent:{get:()=>text,set:value=>{text=String(value);item.children=[];}},
      innerHTML:{get:()=>markup,set:value=>{markup=String(value);for(const child of item.children)child.isConnected=false;item.children=[];queries.clear();}},
    });return item;
  }
  const $=selector=>{if(!nodes.has(selector))nodes.set(selector,node());return nodes.get(selector);};
  for(const match of html.matchAll(/data-ui="([^"]+)"/g)){const element=node();element.setAttribute('data-ui',match[1]);staticLabels.push(element);}
  const rows=()=>$('#chatlist').children.filter(item=>item.className?.split(' ').includes('srow'));
  const selectAll=selector=>selector==='[data-ui]'?staticLabels:selector==='#chatlist .srow'?rows():[];
  document={...node('document'),querySelector:$,querySelectorAll:selectAll,createElement:node,body:node('body'),documentElement:node('html'),activeElement:null};
  const window={...node('window'),innerWidth:1280,innerHeight:800};
  for(const selector of ['#sessionMenu','#runBar','#btnReconnect'])$(selector).hidden=true;
  const config={ui_language:language,band_smoothing:true,builtin:false,model:'fixture',base_url:'fixture',
    context_length:16384,max_output_tokens:2048,memory_enabled:true,auto_compact:true,ai_steps:100,ai_step_mode:'fixed'};
  let route=async url=>json(url==='/api/config'?config:[]);
  const context=vm.createContext({console,document,navigator:{language:'zh-CN'},window,
    Node:{[Symbol.hasInstance]:value=>!!value?.tagName},
    localStorage:{getItem:key=>storage.get(key)||null,setItem:(key,value)=>storage.set(key,String(value)),removeItem:key=>storage.delete(key)},
    ResizeObserver:class{observe(){}},Option:class{constructor(text,value){this.text=text;this.value=String(value);this.dataset={};}},
    marked:{setOptions(){},parse:value=>value},DOMPurify:{sanitize:value=>value},TextDecoder,TextEncoder,
    setTimeout:fn=>{queueMicrotask(fn);return 1;},clearTimeout(){},setInterval(){return 1;},clearInterval(){},URL:{createObjectURL:()=> 'blob:fixture',revokeObjectURL(){}},
    fetch:async(url,options)=>{requests.push({url,options});return route(url,options);},
  });
  vm.runInContext(fs.readFileSync(new URL('../web/result-store.js',import.meta.url),'utf8'),context);context.PerfumerResultStore=context.window.PerfumerResultStore;
  vm.runInContext(app.slice(0,boot),context);vm.runInContext(`uiLanguage=${JSON.stringify(language)}`,context);
  modules.forEach(code=>vm.runInContext(code,context));
  return {$,context,document,window,requests,storage,rows,route:handler=>{route=handler;},run:code=>vm.runInContext(code,context),
    openMenu(row=rows()[0]){row.querySelector('.smore').click();return $('#sessionMenu');},
    remove(row=rows()[0]){row.querySelector('.smore').click();return $('#sessionMenuDelete').click();},
    deletes:()=>requests.filter(request=>request.options?.method==='DELETE'&&request.url.endsWith('/permanent')),
    async list(items,archived=false){route=async()=>json(items);vm.runInContext(`showingArchives=${archived}`,context);await vm.runInContext('refreshChatlist()',context);},
    select(id){context.selected=id;vm.runInContext('curSession=selected;rememberSelection()',context);},
  };
}
function key(h,value,shiftKey=false){let prevented=false,stopped=false;h.$('#deleteModal').fire('keydown',{key:value,shiftKey,
  preventDefault(){prevented=true;},stopPropagation(){stopped=true;}});return {prevented,stopped};}

test('ordinary and archived rows expose localized archive/restore and deletion through the action menu',async()=>{
  const h=harness(),title='A full original title <not markup> '+ 'WSe2 '.repeat(30);
  await h.list([session('original',title)]);let row=h.rows()[0];
  assert.match(row.innerHTML,/class="smore"/);assert.doesNotMatch(row.innerHTML,/class="s(?:del|delete)"/);
  const more=row.querySelector('.smore'),remove=h.$('#sessionMenuDelete');
  assert.equal(more.getAttribute('aria-label'),'Conversation actions: '+title);
  let stopped=false;more.click({stopPropagation(){stopped=true;}});
  assert.equal(h.$('#sessionMenu').hidden,false);
  assert.equal(h.$('#sessionMenuArchive').querySelector('span').textContent,'Archive conversation');
  assert.equal(remove.querySelector('span').textContent,'Delete conversation');
  remove.click();
  assert(stopped);assert.equal(h.run('curSession'),null);assert.equal(h.deletes().length,0);
  assert.equal(h.$('#deleteSessionTitle').textContent,title);
  assert.equal(h.$('#deleteModal').style.display,'flex');assert.equal(h.document.activeElement,h.$('#deleteCancel'));
  assert.match(h.$('#deleteWarning').textContent,/memory, uploaded files and calculation results.*cannot be undone/);
  assert(key(h,'Tab').prevented);assert.equal(h.document.activeElement,h.$('#deleteConfirm'));
  key(h,'Tab',true);assert.equal(h.document.activeElement,h.$('#deleteCancel'));
  assert.deepEqual(key(h,'Escape'),{prevented:true,stopped:true});
  assert.equal(h.$('#deleteModal').style.display,'none');assert.equal(h.document.activeElement,more);
  assert.equal(h.deletes().length,0);assert.equal(h.run('sessionAction'),false);
  h.run("uiLanguage='zh'");await h.list([session('archived',title)],true);row=h.rows()[0];
  h.openMenu(row);
  assert.equal(h.$('#sessionMenuArchive').querySelector('span').textContent,'恢复会话');
  assert.equal(h.$('#sessionMenuArchive').title,'恢复到会话列表');
  assert.equal(remove.querySelector('span').textContent,'删除会话');remove.click();
  assert.equal(h.$('#deleteTitle').textContent,'永久删除此会话？');assert.match(h.$('#deleteWarning').textContent,/记忆、上传文件和计算结果，无法恢复/);
  h.$('#deleteCancel').click();assert.equal(h.deletes().length,0);assert.equal(h.run('showingArchives'),true);
});

test('busy, upload, session operations and unfinished streams cannot open deletion',async()=>{
  for(const lock of ['busy','uploading','sessionAction','streamActive']){
    const h=harness();await h.list([session('locked')]);h.run(`${lock}=true;syncInteractionState()`);
    h.context.fixture=session('locked');h.run('requestPermanentDelete(fixture)');
    assert.equal(h.run('deletePrompt'),null,lock);assert.equal(h.deletes().length,0);
    h.openMenu();
    assert.equal(h.$('#sessionMenuDelete').disabled,true,lock);
    assert.equal(h.$('#sessionMenuArchive').disabled,true,lock);
  }
  for(const status of ['queued','running','cancelling']){
    const h=harness();await h.list([{...session('active'),run:{status}}]);
    h.openMenu();assert.equal(h.$('#sessionMenuDelete').disabled,true);h.$('#sessionMenuDelete').click();
    assert.equal(h.run('deletePrompt'),null);assert.equal(h.deletes().length,0);
  }
});

test('only explicit confirmation sends one captured target request and locks pending interactions',async()=>{
  const h=harness(),pending=deferred();await h.list([session('target / id','To delete')]);
  h.select('kept');h.remove();
  assert.equal(h.$('#btnNew').disabled,true);
  h.openMenu();assert.equal(h.$('#sessionMenu').hidden,true,'The row menu stays closed while deletion confirmation is open');
  h.route((url,options)=>options?.method==='DELETE'?pending.promise:json([]));
  const deleting=h.$('#deleteConfirm').click();h.$('#deleteConfirm').click();h.run('confirmPermanentDelete()');
  assert.equal(h.deletes().length,1);assert.equal(h.deletes()[0].url,'/api/sessions/target%20%2F%20id/permanent');
  assert.deepEqual(JSON.parse(h.deletes()[0].options.body),{confirm:true});assert.equal(h.deletes()[0].options.headers['Content-Type'],'application/json');
  assert.equal(h.$('#deleteCancel').disabled,true);assert.equal(h.$('#deleteConfirm').disabled,true);
  assert.equal(h.$('#btnSend').disabled,true);assert.equal(h.run('interactionLocked()'),true);
  assert.equal(h.document.activeElement,h.$('#deleteModal'));key(h,'Escape');key(h,'Tab');
  assert.equal(h.$('#deleteModal').style.display,'flex');assert.equal(h.document.activeElement,h.$('#deleteModal'));
  pending.resolve(deleted('target / id'));await deleting;
  assert.equal(h.run('curSession'),'kept');assert.equal(h.storage.get('perfumer.session'),'kept');
  assert.equal(h.run('interactionLocked()'),false);assert.equal(h.$('#deleteModal').style.display,'none');
  assert.equal(h.deletes().length,1);
});

test('deleting current session clears artifacts, memory, input, run cursor and saved selection',async()=>{
  const h=harness();await h.list([session('current')]);h.select('current');
  h.route(async url=>url.includes('/memory?')?json({memory:{notes:'private notes',enabled:true,files:[{path:'uploads/private.cif',availability:'present'}]},preview:'private memory'}):json([]));
  await h.$('#btnMemory').click();h.$('#memoryQuery').value='private search';h.$('#memoryResults').textContent='private result';
  h.run("lastBand={fixture:1};lastRelax={fixture:2};lastStruct={fixture:3};lastMotion={fixture:4};agentAcc='private answer';lastEventSeq=8;updateRun({id:'old-run',status:'completed'})");
  h.$('#msgs').innerHTML='private messages';h.$('#jsonview').textContent='private raw result';h.$('#inp').value='private unsent message';
  h.remove();
  h.route(async(url,options)=>options?.method==='DELETE'?deleted('current'):json([]));await h.$('#deleteConfirm').click();
  assert.equal(h.run('curSession'),null);assert.equal(h.run('currentRun'),null);assert.equal(h.run('lastEventSeq'),0);
  assert.equal(h.run('eventSession'),null);assert.equal(h.run('agentAcc'),'');assert.equal(h.run('agentEl'),null);
  for(const name of ['lastBand','lastRelax','lastStruct'])assert.equal(h.run(name),null);
  assert.equal(h.run('lastMotion'),undefined);assert.equal(h.storage.has('perfumer.session'),false);
  assert.equal(h.$('#memoryModal').style.display,'none');assert.equal(h.$('#memoryNotes').value,'');assert.equal(h.$('#memoryQuery').value,'');
  for(const name of ['#memoryPreview','#memoryResults','#memoryFiles','#memoryError'])assert.equal(h.$(name).textContent,'');
  assert.equal(h.$('#memorySave').disabled,true);assert.equal(h.$('#memoryExport').disabled,true);
  assert(!h.$('#msgs').innerHTML.includes('private'));assert.match(h.$('#msgs').innerHTML,/What material will you explore/);
  assert.equal(h.$('#inp').value,'');assert.equal(h.$('#runBar').hidden,true);assert.equal(h.$('#chatTitle').textContent,'New conversation');
  assert.equal(h.document.activeElement,h.$('#inp'));assert.equal(h.$('#btnSend').disabled,false);
});

test('deleting an archived conversation preserves another conversation and memory panel',async()=>{
  const h=harness();await h.list([session('old-archive')],true);h.select('current');
  h.route(async()=>json({memory:{notes:'keep this',enabled:true,files:[]},preview:'keep preview'}));await h.$('#btnMemory').click();
  h.$('#msgs').innerHTML='kept messages';h.$('#jsonview').textContent='kept raw result';h.$('#inp').value='kept draft';
  h.run('lastBand={preserved:true}');h.remove();
  h.route(async(url,options)=>options?.method==='DELETE'?deleted('old-archive'):json([]));await h.$('#deleteConfirm').click();
  assert.equal(h.run('showingArchives'),true);assert.equal(h.run('curSession'),'current');assert.equal(h.run('lastBand.preserved'),true);
  assert.equal(h.$('#msgs').innerHTML,'kept messages');assert.equal(h.$('#jsonview').textContent,'kept raw result');
  assert.equal(h.$('#inp').value,'kept draft');assert.equal(h.$('#memoryModal').style.display,'flex');
  assert.equal(h.$('#memoryNotes').value,'keep this');assert.equal(h.storage.get('perfumer.session'),'current');
  assert.equal(h.requests.at(-1).url,'/api/archives');
});

test('server rejection or lost response preserves context; retry requires full deletion confirmation',async()=>{
  for(const status of [409,500,'network']){
    const h=harness({language:'zh'});await h.list([session('current')]);h.select('current');
    h.$('#msgs').innerHTML='preserved messages';h.$('#jsonview').textContent='preserved result';h.run('lastRelax={preserved:true}');
    h.remove();h.route(async()=>{if(status==='network')throw new Error('network down');return json({error:'fixture',code:status===409?'SESSION_ACTIVE':'DELETE_INCOMPLETE'},status);});
    await h.$('#deleteConfirm').click();
    assert.equal(h.run('curSession'),'current');assert.equal(h.storage.get('perfumer.session'),'current');
    assert.equal(h.$('#msgs').innerHTML,'preserved messages');assert.equal(h.$('#jsonview').textContent,'preserved result');
    assert.equal(h.run('lastRelax.preserved'),true);assert.equal(h.$('#deleteConfirm').disabled,false);assert.equal(h.$('#deleteCancel').disabled,false);
    assert.match(h.$('#deleteError').textContent,status===409?/仍在运行/:status==='network'?/未能确认删除结果/:/删除未完成，请重试/);
    assert.equal(h.document.activeElement,h.$('#deleteCancel'));assert.equal(h.deletes().length,1);
    if(status==='network'){
      h.route(async(url,options)=>options?.method==='DELETE'?json({error:'gone'},410):json([]));await h.$('#deleteConfirm').click();
      assert.equal(h.run('curSession'),'current');assert.equal(h.deletes().length,2);assert.equal(h.run('sessionAction'),true);
      assert.equal(h.$('#msgs').innerHTML,'preserved messages');assert.equal(h.$('#jsonview').textContent,'preserved result');
      assert.equal(h.$('#deleteConfirm').disabled,false);assert.match(h.$('#deleteError').textContent,/删除未完成，请重试/);
      h.route(async(url,options)=>options?.method==='DELETE'?deleted('current'):json([]));await h.$('#deleteConfirm').click();
      assert.equal(h.run('curSession'),null);assert.equal(h.deletes().length,3);assert.equal(h.run('sessionAction'),false);
    }else{h.$('#deleteCancel').click();assert.equal(h.run('sessionAction'),false);assert.equal(h.run('curSession'),'current');}
  }
});

test('incomplete, mismatched or non-200 deletion receipts never clear the current conversation',async()=>{
  const receipt={ok:true,id:'current',deleted:true,files_deleted:true};
  const invalid=[json({ok:true}),json({...receipt,id:'another'}),json({...receipt,ok:false}),
    json({...receipt,deleted:false}),json({...receipt,files_deleted:false}),json({...receipt,files_deleted:'true'}),
    json(receipt,202),json(receipt,410),json(null)];
  for(const response of invalid){
    const h=harness();await h.list([session('current')]);h.select('current');
    h.$('#msgs').innerHTML='preserved messages';h.$('#jsonview').textContent='preserved result';
    h.run('lastRelax={preserved:true}');h.remove();
    h.route(async()=>response);await h.$('#deleteConfirm').click();
    assert.equal(h.run('curSession'),'current');assert.equal(h.storage.get('perfumer.session'),'current');
    assert.equal(h.run('lastRelax.preserved'),true);assert.equal(h.$('#msgs').innerHTML,'preserved messages');
    assert.equal(h.$('#jsonview').textContent,'preserved result');assert.equal(h.$('#deleteModal').style.display,'flex');
    assert.equal(h.$('#deleteError').textContent,'Deletion did not finish. Please retry.');
    assert.equal(h.$('#deleteConfirm').disabled,false);h.$('#deleteCancel').click();
  }
});

test('409 only claims a running computation for explicit active-worker error codes',async()=>{
  for(const code of ['SESSION_ACTIVE','SESSION_WORKER_ACTIVE','WORKER_STATUS_UNAVAILABLE','STORAGE_CHANGED','SESSION_ID_MISMATCH']){
    const h=harness();await h.list([session('current')]);h.select('current');h.remove();
    h.route(async()=>json({error:'fixture raw error',code},409));await h.$('#deleteConfirm').click();
    assert.equal(h.$('#deleteError').textContent,['SESSION_ACTIVE','SESSION_WORKER_ACTIVE'].includes(code)?
      'This conversation is still running. Wait for the run to finish before deleting it.':'Deletion did not finish. Please retry.');
    assert.equal(h.$('#deleteSessionTitle').textContent,'current');assert.equal(h.$('#deleteConfirm').disabled,false);
    assert.equal(h.run('curSession'),'current');h.$('#deleteCancel').click();assert.equal(h.run('sessionAction'),false);
  }
});

test('late memory and chat-list responses cannot resurrect deleted data',async()=>{
  const h=harness(),memory=deferred(),oldList=deferred();await h.list([session('current')]);h.select('current');
  h.route(async url=>url.includes('/memory?')?memory.promise:oldList.promise);
  const reading=h.$('#btnMemory').click(),listing=h.run('refreshChatlist()');
  h.remove();
  h.route(async(url,options)=>options?.method==='DELETE'?deleted('current'):json([]));await h.$('#deleteConfirm').click();
  memory.resolve(json({memory:{notes:'late secret',enabled:true,files:[]},preview:'late secret'}));oldList.resolve(json([session('current')]));
  await Promise.all([reading,listing]);
  assert.equal(h.$('#memoryNotes').value,'');assert.equal(h.$('#memoryPreview').textContent,'');
  assert.equal(h.$('#memoryModal').style.display,'none');assert.equal(h.rows().length,0);assert.equal(h.run('curSession'),null);
});
