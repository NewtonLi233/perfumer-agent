/** Execute the actual desktop navigation handlers without Electron or a user profile. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const main=fs.readFileSync(new URL('../main.cjs',import.meta.url),'utf8');
const origin='http://127.0.0.1:43127';
function harness(){
  const handlers={},downloads=[],external=[];let open;
  const win={webContents:{on:(event,callback)=>handlers[event]=callback,setWindowOpenHandler:callback=>open=callback,downloadURL:url=>downloads.push(url)}};
  const context=vm.createContext({URL,origin,welcomeURL:'file:///isolated/welcome.html',shell:{openExternal:url=>external.push(url)}});
  vm.runInContext(main.slice(main.indexOf('function allowedMainURL('),main.indexOf('function hardStop('))+main.slice(main.indexOf('function secure('),main.indexOf('function showSetup(')),context);
  context.secure(win,context.allowedMainURL);
  return {downloads,external,navigate(url){let prevented=false;handlers['will-navigate']({preventDefault(){prevented=true;}},url);return prevented;},open:url=>open({url}),webview(){let prevented=false;handlers['will-attach-webview']({preventDefault(){prevented=true;}});return prevented;}};
}
test('exact session result ZIP links invoke native download and prevent navigation in both link modes',()=>{
  for(const suffix of ['', '?scope=all', '?scope=latest'])for(const mode of ['navigate','open']){
    const h=harness(),url=origin+'/api/sessions/smvbyba31cv3q/results.zip'+suffix;
    const result=h[mode](url);assert.equal(mode==='navigate'?result:result.action,mode==='navigate'?true:'deny');
    assert.deepEqual(h.downloads,[url]);assert.deepEqual(h.external,[]);
  }
  const h=harness();h.navigate(origin+'/api/sessions/'+('a'.repeat(120))+'/results.zip');assert.equal(h.downloads.length,1);
});
test('ZIP routing rejects hostile or unrelated paths, credentials, fragments and unrecognized queries',()=>{
  const paths=['/api/sessions//results.zip','/api/sessions/../results.zip','/api/sessions/a/b/results.zip',
    '/api/sessions/%2e%2e/results.zip','/api/sessions/%61/results.zip','/api/sessions/a%2fb/results.zip',
    '/api/sessions/a/results.zip/','/api/sessions/a/results.zip.exe','/api/sessions/a/results.zip%00',
    '/api/sessions/a/memory','/api/sessions/a/export','/api/sessions/a/cancel','/api/config',
    '/api/sessions/'+('a'.repeat(121))+'/results.zip','/api/sessions/汉字/results.zip',
    '/api/sessions/a/results.zip?scope=all&scope=latest','/api/sessions/a/results.zip?scope=invalid',
    '/api/sessions/a/results.zip?scope=latest&path=../../config.json','/api/sessions/a/results.zip?token=secret',
    '/api/sessions/a/results.zip?scope=%6catest','/api/sessions/a/results.zip?','/api/sessions/a/results.zip#x',
    '/api/sessions/a/results.zip#','/api/sessions/b/../a/results.zip'];
  for(const url of [...paths.map(p=>origin+p),'http://user:pass@127.0.0.1:43127/api/sessions/a/results.zip'])for(const mode of ['navigate','open']){
    const h=harness(),result=h[mode](url);assert.equal(mode==='navigate'?result:result.action,mode==='navigate'?true:'deny',url);
    assert.deepEqual(h.downloads,[],url);assert.deepEqual(h.external,[],url);
  }
});
test('cross-origin ZIP links are never treated as internal downloads; existing external, artifact and workspace rules stay intact',()=>{
  for(const url of ['https://example.test/api/sessions/a/results.zip','http://127.0.0.1:43128/api/sessions/a/results.zip']){
    const h=harness();assert.equal(h.navigate(url),true);assert.deepEqual(h.downloads,[]);assert.deepEqual(h.external,[url]);
  }
  for(const url of ['javascript:alert(1)','file:///C:/private/config.json','https://user:pass@example.test/api/sessions/a/results.zip']){
    const h=harness();assert.equal(h.navigate(url),true);assert.deepEqual(h.downloads,[]);assert.deepEqual(h.external,[]);
  }
  const h=harness(),artifact=origin+'/artifacts/a/band.csv';assert.equal(h.navigate(artifact),true);assert.deepEqual(h.downloads,[artifact]);
  assert.equal(h.navigate(origin+'/'),false);assert.equal(h.navigate(origin+'/index.html'),false);assert.equal(h.navigate(origin+'/api/sessions/a'),true);assert.equal(h.webview(),true);
});
