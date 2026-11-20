/* Actual Electron renderer + production HTTP server, isolated data and official-contract MP mock. */
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
const {spawn}=require('node:child_process'),{pathToFileURL}=require('node:url'),{_electron}=require('playwright');
const root=path.resolve(__dirname,'../..'),out=path.resolve(process.env.PERFUMER_MP_TEST_ROOT||path.join(os.tmpdir(),'perfumer-mp-ui-'+Date.now()));
fs.mkdirSync(out,{recursive:true});const data=path.join(out,'isolated-data'),profile=path.join(out,'electron-profile');fs.mkdirSync(data,{recursive:true});
const fakeKey='FAKE_MP_ELECTRON_TEST_KEY',requests=[],checks=[],errors=[];let mpStatus=200,hold=false,app,page,child,logs='';
const seed={builtin:false,provider:'custom',base_url:'http://127.0.0.1:9/v1',model:'mp-ui-test',context_mode:'manual',context_length:131072,max_output_tokens:8192,ui_language:'en'};
fs.writeFileSync(path.join(data,'config.json'),JSON.stringify(seed));
const mock=http.createServer((req,res)=>{requests.push({path:req.url,method:req.method,keyValid:req.headers['x-api-key']===fakeKey});const send=()=>{if(!res.destroyed){res.writeHead(mpStatus,{'content-type':'application/json'});res.end(mpStatus===200?JSON.stringify({data:[{material_id:'mp-149',formula_pretty:'Si',nsites:2,symmetry:{symbol:'Fd-3m',number:227}}],meta:{total_doc:1}}):fakeKey);}};if(hold)setTimeout(send,1000);else send();});
const record=()=>fs.writeFileSync(path.join(out,'results.json'),JSON.stringify({mode:'Real Electron UI and production server; isolated profile; local Materials Project official-contract fixture; no real API key',checks,errors,requests},null,2));
async function test(name,fn){try{await fn();checks.push({name,passed:true});console.log('PASS '+name);}catch(error){checks.push({name,passed:false,error:error.stack});console.error('FAIL '+name+': '+error.message);}record();}
async function open(){await page.evaluate(()=>openSettings('connection',document.getElementById('btnCfg')));await page.waitForFunction(()=>settingsReady&&!settingsLoading);await page.locator('#settings-tab-web').click();}
async function save(){await page.locator('#cfSave').click();await page.waitForFunction(()=>document.querySelector('#modal').style.display==='none');}
async function screenshot(name){await page.locator('#cf_mp_enabled').scrollIntoViewIfNeeded();await page.locator('#cf_mp_test').scrollIntoViewIfNeeded();await page.mouse.move(2,2);await page.screenshot({path:path.join(out,name+'.png')});}
(async()=>{try{
  await new Promise(resolve=>mock.listen(0,'127.0.0.1',resolve));
  const free=http.createServer();await new Promise(resolve=>free.listen(0,'127.0.0.1',resolve));const port=free.address().port;await new Promise(resolve=>free.close(resolve));const origin='http://127.0.0.1:'+port;
  const bootstrap=path.join(out,'mp-contract-bootstrap.mjs');fs.writeFileSync(bootstrap,`import https from 'node:https';import http from 'node:http';https.request=(url,options,callback)=>{if(url.origin!=='https://api.materialsproject.org')throw Error('Unexpected external request');return http.request(new URL(url.pathname+url.search,'http://127.0.0.1:${mock.address().port}'),options,callback);};`);
  child=spawn(process.execPath,['--import',pathToFileURL(bootstrap).href,'src/server.mjs'],{cwd:path.join(root,'agent/perfumer'),windowsHide:true,env:{...process.env,PERFUMER_DATA_DIR:data,PERFUMER_PORT:String(port),PERFUMER_DESKTOP:'1'}});child.stdout.on('data',x=>logs+=x);child.stderr.on('data',x=>logs+=x);
  for(let i=0;i<100;i++){try{if((await fetch(origin+'/api/sessions')).ok)break;}catch{}if(child.exitCode!==null)throw Error(logs);await new Promise(r=>setTimeout(r,50));}
  const preload=path.join(out,'preload.cjs'),main=path.join(out,'main.cjs');
  fs.writeFileSync(preload,`const {contextBridge}=require('electron');contextBridge.exposeInMainWorld('perfumerDesktop',{getDataFolder:async()=>({path:${JSON.stringify(data)},canChange:true}),onDataFolder:()=>{},openDataFolder:async()=>({path:${JSON.stringify(data)}})});`);
  fs.writeFileSync(main,`const {app,BrowserWindow,session}=require('electron');app.setPath('userData',${JSON.stringify(profile)});app.whenReady().then(()=>{session.defaultSession.webRequest.onBeforeRequest((details,callback)=>{const url=new URL(details.url);callback({cancel:!['127.0.0.1','localhost'].includes(url.hostname)&&!['devtools:','data:','about:'].includes(url.protocol)});});const w=new BrowserWindow({show:false,width:1400,height:1000,webPreferences:{preload:${JSON.stringify(preload)},contextIsolation:true,backgroundThrottling:false}});w.loadURL(${JSON.stringify(origin)}).then(()=>w.showInactive());});`);
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;app=await _electron.launch({executablePath:path.join(root,'desktop/node_modules/electron/dist/electron.exe'),args:[main],env});page=await app.firstWindow();page.setDefaultTimeout(15000);page.on('pageerror',error=>errors.push(error.stack||error.message));await page.waitForFunction(()=>typeof currentConfig!=='undefined'&&currentConfig.model==='mp-ui-test');
  await test('MP controls appear in ordinary Research settings with matching action style',async()=>{
    await open();assert.equal(await page.locator('#settings-panel-web #cf_mp_key').count(),1);assert.equal(await page.locator('#cf_mp_key').getAttribute('type'),'password');assert.equal(await page.locator('#cf_mp_enabled').isChecked(),false);
    const metrics=await page.locator('#cf_mp_test').evaluate(n=>{const s=getComputedStyle(n);return {width:s.width,height:s.height,bg:s.backgroundColor};});assert.equal(metrics.width,'192px');assert.equal(metrics.height,'42px');assert.notEqual(metrics.bg,'rgba(0, 0, 0, 0)');await screenshot('materials-project-en');
  });
  await test('Save enables MP without contacting it; GET and reopened controls reveal no saved key',async()=>{
    await page.locator('#cf_mp_enabled').check();await page.locator('#cf_mp_key').fill(fakeKey);await save();assert.equal(requests.length,0);
    const response=await (await fetch(origin+'/api/config')).json();assert.equal(response.materials_project_enabled,true);assert.equal(response.materials_project_api_key,'');assert.equal(response.materials_project_api_key_set,true);assert(!JSON.stringify(response).includes(fakeKey));await open();assert.equal(await page.locator('#cf_mp_key').inputValue(),'');assert.match(await page.locator('#cf_mp_key_status').innerText(),/key is saved/);
  });
  await test('Blank save preserves the key and explicit Test retrieves only the fixed public test record',async()=>{
    await save();assert.equal(requests.length,0);assert.equal(JSON.parse(fs.readFileSync(path.join(data,'config.json'))).materials_project_api_key,fakeKey);await open();await page.locator('#cf_mp_test').click();await page.waitForFunction(()=>document.querySelector('#cf_mp_test_status').textContent.includes('Connected;'));assert.equal(requests.length,1);assert.equal(requests[0].method,'GET');assert(requests[0].keyValid);assert.match(requests[0].path,/material_ids=mp-149/);assert(!requests[0].path.includes(fakeKey));await screenshot('materials-project-tested-en');
  });
  await test('Authentication rejection is readable and never echoes provider error content or key',async()=>{
    mpStatus=401;await page.locator('#cf_mp_test').click();await page.waitForFunction(()=>document.querySelector('#cf_mp_test_status').textContent.includes('rejected'));assert(!await page.locator('#settingsBody').innerText().then(text=>text.includes(fakeKey)));mpStatus=200;
  });
  await test('Clear is explicit; Cancel preserves it, Save removes it, and missing-key test stays local',async()=>{
    await page.locator('#cf_mp_clear').check();await page.locator('#cfCancel').click();assert.equal(JSON.parse(fs.readFileSync(path.join(data,'config.json'))).materials_project_api_key,fakeKey);await open();assert.equal(await page.locator('#cf_mp_clear').isChecked(),false);await page.locator('#cf_mp_clear').check();await save();await open();assert.match(await page.locator('#cf_mp_key_status').innerText(),/No Materials/);const before=requests.length;await page.locator('#cf_mp_test').click();await page.waitForFunction(()=>document.querySelector('#cf_mp_test_status').textContent.includes('Enter your'));assert.equal(requests.length,before);
  });
  await test('Unsaved key can be tested; closing a running test prevents stale results and does not save it',async()=>{
    await page.locator('#cf_mp_key').fill(fakeKey);hold=true;const before=requests.length;await page.locator('#cf_mp_test').click();await page.waitForFunction(()=>document.querySelector('#cf_mp_test').disabled);while(requests.length===before)await new Promise(r=>setTimeout(r,10));await page.locator('#cfCancel').click();await open();await page.waitForTimeout(1100);hold=false;assert.equal(await page.locator('#cf_mp_test_status').innerText(),'');assert.equal(await page.locator('#cf_mp_key').inputValue(),'');assert.equal(JSON.parse(fs.readFileSync(path.join(data,'config.json'))).materials_project_api_key,'');
  });
  await test('Entering a key turns its service on; a saved key whose service is off says so under the field',async()=>{
    await page.locator('#cf_mp_enabled').uncheck();await page.locator('#cf_mp_key').fill(fakeKey);assert.equal(await page.locator('#cf_mp_enabled').isChecked(),true);
    await page.locator('#cf_mp_enabled').uncheck();await save();assert.equal(JSON.parse(fs.readFileSync(path.join(data,'config.json'))).materials_project_enabled,false);await open();
    assert.match(await page.locator('#cf_mp_key_status').innerText(),/saved, but Materials Project is switched off/);
    await page.locator('#cf_mp_enabled').check();assert.match(await page.locator('#cf_mp_key_status').innerText(),/leave blank to keep it/);
    assert.equal(await page.locator('#cf_web_search').isChecked(),false);await page.locator('#cf_google_key').fill('isolated-google-key');assert.equal(await page.locator('#cf_web_search').isChecked(),true);
    await page.locator('#cf_web_search').uncheck();await save();await open();assert.match(await page.locator('#cf_google_key_status').innerText(),/saved, but Google Search is switched off/);
    await page.locator('#cf_google_clear').check();await page.locator('#cf_mp_clear').check();await save();await open();assert.equal(requests.filter(item=>!/material_ids=mp-149/.test(item.path)).length,0);
  });
  await test('Chinese language preview translates controls and status; no browser errors or key logs',async()=>{
    await page.locator('#settings-tab-language').click();await page.locator('#cf_ui_language').selectOption('zh');await page.locator('#settings-tab-web').click();assert.match(await page.locator('#cf_mp_key_status').innerText(),/尚未保存/);assert.equal(await page.locator('#cf_mp_test').innerText(),'测试 Materials Project');await screenshot('materials-project-zh');await page.locator('#cfCancel').click();assert.deepEqual(errors,[]);assert(!logs.includes(fakeKey));
  });
}catch(error){errors.push(error.stack||String(error));console.error(error);}
finally{record();fs.writeFileSync(path.join(out,'server.log'),logs);if(app)await app.close().catch(()=>{});if(child){child.kill();await new Promise(resolve=>child.exitCode!==null?resolve():child.once('exit',resolve));}await new Promise(resolve=>mock.close(resolve));process.exitCode=errors.length||checks.some(x=>!x.passed)?1:0;}})();
