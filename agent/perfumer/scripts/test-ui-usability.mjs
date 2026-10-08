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
function harness(){
  const elements=new Map(), requests=[], users=[], statuses=[];
  function element(){
    const listeners={}, children=new Map();
    return {value:'',textContent:'',innerHTML:'',style:{},disabled:false,hidden:false,
      scrollTop:0,scrollHeight:1000,clientHeight:200,
      classList:{add(){},remove(){},toggle(){}},
      addEventListener(type,callback){ listeners[type]=callback; },
      fire(type,event={}){ return listeners[type]?.(event); },
      click(){ if(!this.disabled) return this.onclick?.(); },
      querySelector(selector){ if(!children.has(selector)) children.set(selector,element()); return children.get(selector); },
      querySelectorAll(){ return []; }, setAttribute(){},
      appendChild(child){ this.scrollHeight+=50; return child; }};
  }
  const $=selector=>{ if(!elements.has(selector)) elements.set(selector,element()); return elements.get(selector); };
  const context=vm.createContext({$,navigator:{language:'zh-CN'},
    document:{querySelectorAll(){return [];},createElement:element,body:element()},
    msgs:$('#msgs'),console,Date,Math,JSON,encodeURIComponent,TextDecoder,
    localStorage:{getItem(){return null;},setItem(){},removeItem(){}},window:{},
    setTimeout(){},md:value=>value,requests,users,statuses,
    fetch:async(url,options)=>{ requests.push({url,options}); return {ok:true,json:async()=>[]}; },
    agentEl:null,agentAcc:'',lastBand:null,lastRelax:null,lastStruct:null,_bandChart:null,_relaxChart:null,
    clearArtifacts(){},closeArtifactsPanel(){},playShowcase(){},handleEvent(){},stopStream(){},updateContext(){},consume:async()=>{},
  });
  vm.runInContext(region('let busy=false','/* ---------- markdown'),context);
  vm.runInContext("uiLanguage='zh';const openTools={};let looseLog=null;const currentConfig={band_smoothing:true};",context);
  vm.runInContext(region('/* ---------- message DOM','const openTools='),context);
  vm.runInContext(region('/* ---------- NDJSON stream consume','/* ---------- endpoint config'),context);
  vm.runInContext('addUser=text=>users.push(text); addStatus=text=>statuses.push(text); consume=async()=>{};',context);
  return {context,$,requests,users,statuses,run:code=>vm.runInContext(code,context)};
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

test('upload captures its session, locks navigation immediately, then unlocks before auto-chat',async()=>{
  const h=harness(); let release;
  h.context.file={name:'单层 WSe2.cif',arrayBuffer:()=>new Promise(resolve=>{release=resolve;})};
  h.context.fetch=async(url,options)=>{ h.requests.push({url,options}); return {ok:true,json:async()=>({ok:true,path:'uploads/单层 WSe2 (2).cif',size:3})}; };
  h.run("curSession='upload_session'; replyLanguage='zh'; send=async(url,body)=>requests.push({url,body,locked:interactionLocked()});");
  const operation=h.run('uploadFile(file)');
  assert.equal(h.run('uploading'),true);
  assert.equal(h.$('#btnNew').disabled,true);
  h.$('#btnNew').onclick(); h.$('#btnDemo').onclick(); h.$('#btnShow').onclick();
  h.$('#inp').value='Should remain a draft'; h.$('#btnSend').onclick();
  assert.equal(h.run('curSession'),'upload_session');
  assert.equal(h.$('#inp').value,'Should remain a draft');
  assert.equal(h.requests.length,0);
  release(new Uint8Array([1,2,3]).buffer);
  await operation;
  assert(h.requests[0].url.includes('session=upload_session'));
  assert.equal(h.requests[1].body.session,'upload_session');
  assert.equal(h.requests[1].body.language,'zh');
  assert(h.requests[1].body.message.includes('单层 WSe2 (2).cif'));
  assert.equal(h.requests[1].locked,false);
  assert.equal(h.run('uploading'),false);
});

test('failed upload unlocks controls and never starts an automatic chat',async()=>{
  const h=harness();
  h.context.file={name:'WSe2.cif',arrayBuffer:async()=>{throw new Error('read failure');}};
  h.run("curSession='sample'");
  await h.run('uploadFile(file)');
  assert.equal(h.run('uploading'),false);
  assert.equal(h.$('#btnSend').disabled,false);
  assert.equal(h.requests.length,0);
  assert(h.statuses.at(-1).startsWith('上传失败'));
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
