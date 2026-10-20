import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {test} from 'node:test';
const source=fs.readFileSync(new URL('../web/selection-state.js',import.meta.url),'utf8');
const copy=value=>JSON.parse(JSON.stringify(value));
const deferred=()=>{let resolve;const promise=new Promise(done=>resolve=done);return {promise,resolve};};
const response=(state,status=200)=>({ok:status>=200&&status<300,status,json:async()=>copy(state)});
function harness(initial={selectedSession:'a',selectedResults:{a:'result-a'},revision:0}){
  let server=copy(initial),onGet=null,onPost=null;const requests=[],storage=new Map();
  const context=vm.createContext({window:{},structuredClone,localStorage:{getItem:key=>storage.get(key)||null,setItem:(key,value)=>storage.set(key,value),removeItem:key=>storage.delete(key)},
    fetch:async(url,options)=>{assert.equal(url,'/api/ui-state');if(!options)return onGet?onGet():response(server);
      const patch=JSON.parse(options.body);requests.push(patch);if(onPost)return onPost(patch);
      if(patch.expected_revision!==server.revision)return response({state:server},409);
      if(Object.hasOwn(patch,'selectedSession'))server.selectedSession=patch.selectedSession;
      for(const [id,result] of Object.entries(patch.selectedResults||{})){if(result===null)delete server.selectedResults[id];else server.selectedResults[id]=result;}
      for(const [id,view] of Object.entries(patch.selectedResultViews||{})){if(view===null)delete server.selectedResultViews[id];else server.selectedResultViews[id]=view;}
      server.revision++;return response(server);
    }});
  vm.runInContext(source,context);return {api:context.window.PerfumerSelection,requests,storage,get server(){return copy(server);},set server(value){server=copy(value);},onGet(fn){onGet=fn;},onPost(fn){onPost=fn;}};
}
test('serial writes keep the latest session and material after a delayed old acknowledgement',async()=>{
  const h=harness();await h.api.load();const first=deferred();h.onPost(()=>first.promise);
  h.api.setSession('b');h.api.setResult('b','b-first');h.api.setSession('c');h.api.setResult('c','c-latest');
  assert.equal(h.requests.length,1,'Only one in-flight write');assert.equal(h.api.state.selectedSession,'c');
  h.server={selectedSession:'b',selectedResults:{a:'result-a'},revision:1};h.onPost(null);first.resolve(response(h.server));await h.api.flush();
  assert.equal(h.server.selectedSession,'c');assert.equal(h.server.selectedResults.c,'c-latest');assert.equal(h.server.selectedResults.b,'b-first');
  assert.equal(h.api.state.selectedSession,'c','Acknowledgement must not replace current UI intent');assert.equal(h.requests[1].expected_revision,1);
});
test('revision conflict retries the newer intention rather than replaying an obsolete selection',async()=>{
  const h=harness();await h.api.load();const first=deferred();h.onPost(()=>first.promise);
  h.api.setSession('b');h.api.setResult('b','b-old');h.api.setSession('c');h.api.setResult('c','c-new');
  h.server={selectedSession:'external',selectedResults:{external:'other'},revision:8};h.onPost(null);first.resolve(response({state:h.server},409));await h.api.flush();
  assert.equal(h.requests[1].expected_revision,8);assert.equal(h.requests[1].selectedSession,'c');assert.equal(h.server.selectedSession,'c');assert.equal(h.server.selectedResults.c,'c-new');
});
test('late startup state never overrides a New chat action issued while GET is pending',async()=>{
  const h=harness(),get=deferred();h.onGet(()=>get.promise);const load=h.api.load();h.api.setSession(null);
  get.resolve(response(h.server));await load;await h.api.flush();assert.equal(h.api.state.selectedSession,null);assert.equal(h.server.selectedSession,null);
});
test('deleting a session clears its pending selection even when an older save finishes later',async()=>{
  const h=harness();await h.api.load();const first=deferred();h.onPost(()=>first.promise);
  h.api.setResult('a','old-result');h.api.forget('a');h.server={selectedSession:'a',selectedResults:{a:'old-result'},revision:1};h.onPost(null);first.resolve(response(h.server));await h.api.flush();
  assert.equal(h.server.selectedSession,null);assert.equal(h.server.selectedResults.a,undefined);assert.equal(h.api.result('a'),null);
});
test('unsaved new sessions stay local until server creation succeeds',async()=>{
  const h=harness({selectedSession:null,selectedResults:{},revision:0});await h.api.load();h.api.setSession('draft',false);await h.api.flush();assert.equal(h.requests.length,0);
  h.api.setSession('draft',true);await h.api.flush();assert.equal(h.server.selectedSession,'draft');
});
test('older servers retain localStorage fallback without writing unsupported state APIs',async()=>{
  const h=harness();h.storage.set('perfumer.session','legacy-local');h.onGet(()=>response({},404));const loaded=await h.api.load();assert.equal(loaded.selectedSession,'legacy-local');
  h.api.setResult('legacy-local','legacy-result');await h.api.flush();assert.equal(h.requests.length,0);assert.equal(h.api.result('legacy-local'),'legacy-result');
});

test('per-pane views survive queued writes and cannot be mutated by their callers',async()=>{
  const h=harness({selectedSession:'a',selectedResults:{},selectedResultViews:{},revision:0});await h.api.load();
  const first=deferred();h.onPost(()=>first.promise);
  const old={pane:'p-band',selections:{'p-band':'band-one'}};h.api.setResultView('a',old);old.selections['p-band']='mutated';
  const latest={pane:'p-relax',selections:{'p-band':'band-one','p-relax':'relax-two'}};h.api.setResultView('a',latest);
  h.server={...h.server,revision:1};h.onPost(null);first.resolve(response(h.server));await h.api.flush();
  assert.deepEqual(h.server.selectedResultViews.a,latest);const returned=h.api.resultView('a');returned.selections['p-band']='mutated';
  assert.equal(h.api.resultView('a').selections['p-band'],'band-one');
  h.api.forget('a');await h.api.flush();assert.equal(h.api.resultView('a'),null);assert.equal(h.server.selectedResultViews.a,undefined);
});

test('older servers keep pane memory locally and receive only supported result patches',async()=>{
  const h=harness();await h.api.load();const view={pane:'p-relax',selections:{'p-relax':'relax-one'}};
  h.api.setResultView('a',view);h.api.setResult('a','relax-one');await h.api.flush();
  assert.deepEqual(h.api.resultView('a'),view);assert.equal(h.server.selectedResults.a,'relax-one');assert(h.requests.every(patch=>!Object.hasOwn(patch,'selectedResultViews')));
});
