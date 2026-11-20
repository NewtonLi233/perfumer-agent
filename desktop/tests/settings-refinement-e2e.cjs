/* Render production web assets in Electron against an isolated local fixture. */
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const {_electron}=require('playwright');
const repo=path.resolve(__dirname,'../..');
const out='D:/PerfumerUIRelease20261019/settings-evidence';
fs.mkdirSync(out,{recursive:true});
const profile=path.join(out,'profile-'+Date.now());
const config={...JSON.parse(fs.readFileSync(path.join(repo,'agent/perfumer/config.example.json'),'utf8')),builtin:false,builtin_supported:false,ui_language:'en',provider:'custom',base_url:'http://127.0.0.1:9/v1',model:'fixture-model',context_mode:'manual',band_smoothing:true};
const saves=[],requests=[],errors=[],checks=[];
let app,page;
const send=(res,value,status=200)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));};
const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');let body='';for await(const chunk of req)body+=chunk;
  requests.push({path:url.pathname,method:req.method});
  if(url.pathname==='/api/config'){
    if(req.method==='POST'){const value=JSON.parse(body);saves.push(value);Object.assign(config,value);}
    return send(res,config);
  }
  if(url.pathname==='/api/sessions'||url.pathname==='/api/archives')return send(res,[]);
  if(url.pathname==='/api/ui-state')return send(res,{selectedSession:null,selectedResults:{},revision:0});
  if(url.pathname==='/api/material-library'||url.pathname==='/api/runtime')return send(res,{available:false});
  if(url.pathname==='/api/connection/context')return send(res,{context:{effective_context_length:131072,model_context_limit:131072,source:'api'}});
  if(url.pathname==='/api/connection/test')return send(res,{ok:true,latency_ms:5,context:{effective_context_length:131072,model_context_limit:131072,source:'api'}});
  if(url.pathname.startsWith('/api/'))return send(res,{});
  const relative=url.pathname==='/'?'agent/perfumer/web/index.html':url.pathname.startsWith('/web/')?'agent/perfumer'+url.pathname:null;
  if(!relative){res.writeHead(404);return res.end();}
  const filename=path.resolve(repo,relative);
  if(!filename.startsWith(repo+path.sep)||!fs.existsSync(filename)){res.writeHead(404);return res.end();}
  res.writeHead(200,{'content-type':filename.endsWith('.html')?'text/html':filename.endsWith('.css')?'text/css':filename.endsWith('.js')?'application/javascript':'application/octet-stream'});
  fs.createReadStream(filename).pipe(res);
});
const report=()=>({mode:'Actual Electron/Chromium render of the source web UI; isolated profile, local HTTP API and desktop IPC fixtures; no model/API connection',profile,checks,errors,saves,requests});
async function test(name,fn){try{const evidence=await fn();checks.push({name,passed:true,evidence});console.log('PASS '+name);}catch(error){checks.push({name,passed:false,error:error.stack});console.error('FAIL '+name+': '+error.message);}fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(report(),null,2));}
async function screenshot(name){
  await page.mouse.move(4,4);await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  const png=await app.evaluate(async({BrowserWindow})=>(await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString('base64'));
  fs.writeFileSync(path.join(out,name+'.png'),Buffer.from(png,'base64'));
}
async function open(){await page.evaluate(()=>openSettings('connection',document.getElementById('btnCfg')));await page.waitForFunction(()=>settingsReady&&!settingsLoading);}
async function select(id){await page.locator('#settings-tab-'+id).click();}
(async()=>{try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  const preload=path.join(out,'preload.cjs'),main=path.join(out,'main.cjs');
  fs.writeFileSync(preload,`const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('perfumerDesktop',{getDataFolder:()=>ipcRenderer.invoke('settings-fixture','getDataFolder'),onDataFolder:fn=>ipcRenderer.invoke('settings-fixture','getDataFolder').then(fn),openDataFolder:()=>ipcRenderer.invoke('settings-fixture','openDataFolder'),changeDataFolder:()=>ipcRenderer.invoke('settings-fixture','changeDataFolder'),openAbout:()=>ipcRenderer.invoke('settings-fixture','openAbout'),openSetup:args=>ipcRenderer.invoke('settings-fixture','openSetup',args)});`);
  fs.writeFileSync(main,`const {app,BrowserWindow,ipcMain,session}=require('electron');app.setPath('userData',${JSON.stringify(profile)});global.fixtureCalls=[];global.externalRequests=[];let folder=${JSON.stringify(path.join(out,'fixture-data'))};ipcMain.handle('settings-fixture',(_,method,args)=>{global.fixtureCalls.push({method,args});if(method==='changeDataFolder')folder=${JSON.stringify(path.join(out,'changed-fixture-data'))};return {path:folder,canChange:true};});app.whenReady().then(()=>{session.defaultSession.webRequest.onBeforeRequest((details,callback)=>{const url=new URL(details.url);const external=!['127.0.0.1','localhost'].includes(url.hostname)&&!['devtools:','data:','about:'].includes(url.protocol);if(external)global.externalRequests.push(details.url);callback({cancel:external});});const w=new BrowserWindow({show:false,width:1400,height:950,webPreferences:{preload:${JSON.stringify(preload)},contextIsolation:true,backgroundThrottling:false}});w.loadURL(${JSON.stringify(origin)}).then(()=>w.showInactive());});`);
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
  app=await _electron.launch({executablePath:path.join(repo,'desktop/node_modules/electron/dist/electron.exe'),args:[main],env});
  page=await app.firstWindow();page.setDefaultTimeout(10000);page.on('pageerror',error=>errors.push(error.stack||error.message));
  await page.waitForFunction(()=>typeof currentConfig!=='undefined'&&currentConfig.model==='fixture-model');
  await test('Language category contains only the interface language control; smoothing lives in Data',async()=>{
    await open();await select('language');
    assert.equal(await page.locator('#settings-tab-language').innerText(),'Language');
    assert.equal(await page.locator('#settings-tab-appearance').count(),0);
    assert.equal(await page.locator('[data-ui="replyLanguageHelp"]').count(),0);
    assert(await page.locator('#cf_ui_language').isVisible());assert(!await page.locator('#cf_band_smoothing').isVisible());
    await screenshot('settings-language-en');await select('data');
    assert(await page.locator('#cf_band_smoothing').isVisible());
    assert(await page.locator('[data-ui="smoothingHelp"]').isVisible());
    assert(!await page.locator('#cf_ui_language').isVisible());
    assert.equal(await page.locator('#settings-panel-data #cf_band_smoothing').count(),1);
    await screenshot('settings-data-en');return {language:true,smoothingInData:true,removedHelp:true};
  });
  await test('Secondary action buttons share dimensions, colors and borders; disclosure controls keep native behavior',async()=>{
    const ids=['cfLocalService','cfTest','cfOpenDataFolder','cfChangeDataFolder','cfOnboarding','cfAbout'];
    const metrics=[];
    assert(!await page.locator('#cfEndpointToggle').isVisible());
    assert.equal(await page.locator('#cfEndpointToggle').evaluate(n=>n.classList.contains('settings-secondary')),true);
    for(const category of ['connection','data']){
      await select(category);
      metrics.push(...await page.evaluate(ids=>ids.map(id=>document.getElementById(id)).filter(n=>n.getClientRects().length).map(n=>{const s=getComputedStyle(n);return {id:n.id,width:s.width,height:s.height,bg:s.backgroundColor,border:s.border,radius:s.borderRadius,padding:s.padding,font:s.font};}),ids));
    }
    assert.equal(metrics.length,ids.length);
    for(const item of metrics)assert.deepEqual(Object.fromEntries(Object.entries(item).filter(([k])=>k!=='id')),Object.fromEntries(Object.entries(metrics[0]).filter(([k])=>k!=='id')));
    assert.equal(metrics[0].width,'192px');assert.equal(metrics[0].height,'42px');
    await select('connection');assert(!await page.locator('#cfEndpointToggle').isVisible());
    await page.evaluate(()=>{currentConfig.builtin_supported=true;PerfumerConnection.refresh();});
    const endpoint=await page.locator('#cfEndpointToggle').evaluate(n=>{const s=getComputedStyle(n);return {id:n.id,width:s.width,height:s.height,bg:s.backgroundColor,border:s.border,radius:s.borderRadius,padding:s.padding,font:s.font};});
    assert.deepEqual({...endpoint,id:metrics[0].id},metrics[0]);
    await page.locator('#cfEndpointToggle').click();assert.equal(await page.locator('#cfBuiltin').evaluate(n=>n.classList.contains('on')),true);
    await page.locator('#cfEndpointToggle').click();assert.equal(await page.locator('#cfBuiltin').evaluate(n=>n.classList.contains('on')),false);
    await page.evaluate(()=>{currentConfig.builtin_supported=false;PerfumerConnection.refresh();});
    assert(!await page.locator('#cfEndpointToggle').isVisible());
    assert.equal(await page.locator('#cfSave').evaluate(n=>n.classList.contains('settings-secondary')),false);
    assert.equal(await page.locator('#cfCancel').evaluate(n=>n.classList.contains('settings-secondary')),false);
    await select('web');const summary=page.locator('summary[data-ui="googleAdvanced"]');
    await summary.click();assert(await page.locator('#cf_google_model').isVisible());await summary.click();assert(!await page.locator('#cf_google_model').isVisible());
    await summary.focus();await page.keyboard.press('Enter');assert(await page.locator('#cf_google_model').isVisible());
    await screenshot('settings-research-en');await select('context');await screenshot('settings-conversation-en');
    return metrics;
  });
  await test('Fields and drop-downs share one size; a drop-down draws its own list and Escape closes only that list',async()=>{
    await select('connection');const field=page.locator('#cf_token_field');
    const sizes=await page.evaluate(()=>['cf_provider','cf_base','cf_key','cf_model','cf_token_field'].map(id=>{const n=document.getElementById(id),s=getComputedStyle(n);return [n.getBoundingClientRect().height,s.borderRadius,s.borderTopWidth,s.paddingLeft,s.fontSize].join(' ');}));
    assert.equal(new Set(sizes).size,1,sizes.join(' | '));assert.match(sizes[0],/^42 10px /);
    assert.equal(await field.evaluate(n=>getComputedStyle(n).appearance),'base-select');
    const open=()=>page.waitForFunction(()=>document.querySelector('#cf_token_field').matches(':open'));
    await field.click();await open();await screenshot('settings-dropdown-open-en');
    await page.keyboard.press('ArrowDown');await page.keyboard.press('Enter');
    assert.equal(await field.inputValue(),'max_completion_tokens');assert.equal(await field.evaluate(n=>n.matches(':open')),false);
    await field.click();await open();await page.keyboard.press('Escape');
    assert.equal(await field.evaluate(n=>n.matches(':open')),false);
    assert.equal(await page.evaluate(()=>document.querySelector('#modal').style.display),'flex','Escape closed the list, not Settings');
    await field.selectOption('max_tokens');assert.equal(await field.inputValue(),'max_tokens');
    return {sizes};
  });
  await test('Unsaved edits survive categories; language previews immediately and Cancel restores saved state',async()=>{
    await select('connection');await page.locator('#cf_model').fill('unsaved-model');
    await select('data');await page.locator('#cf_band_smoothing').uncheck();
    await select('language');await page.locator('#cf_ui_language').selectOption('zh');
    assert.equal(await page.locator('#settings-tab-language').innerText(),'语言');assert.equal(await page.locator('html').getAttribute('lang'),'zh');
    assert.equal(config.ui_language,'en');assert.equal(saves.length,0);
    await screenshot('settings-language-zh');await select('data');await screenshot('settings-data-zh');
    await select('connection');assert.equal(await page.locator('#cf_model').inputValue(),'unsaved-model');
    await page.locator('#cfCancel').click();assert.equal(await page.locator('html').getAttribute('lang'),'en');
    await open();assert.equal(await page.locator('#cf_model').inputValue(),'fixture-model');
    await select('data');assert.equal(await page.locator('#cf_band_smoothing').isChecked(),true);
    return {preservedAcrossTabs:true,immediateChinese:true,cancelRestored:true};
  });
  await test('Save persists moved smoothing and language values alongside other edited settings',async()=>{
    await select('connection');await page.locator('#cf_model').fill('saved-model');
    await select('data');await page.locator('#cf_band_smoothing').uncheck();
    await select('language');await page.locator('#cf_ui_language').selectOption('zh');await page.locator('#cfSave').click();
    await page.waitForFunction(()=>document.querySelector('#modal').style.display==='none');
    assert.equal(saves.length,1);assert.equal(config.ui_language,'zh');assert.equal(config.band_smoothing,false);assert.equal(config.model,'saved-model');
    await open();await select('language');assert.equal(await page.locator('#cf_ui_language').inputValue(),'zh');
    await select('data');assert.equal(await page.locator('#cf_band_smoothing').isChecked(),false);
    assert.equal(await page.locator('#bandSmoothing').isChecked(),false);return saves[0];
  });
  await test('Secondary action handlers still activate their intended desktop and connection operations',async()=>{
    await page.locator('#cfOpenDataFolder').click();await page.locator('#cfChangeDataFolder').click();
    await page.waitForFunction(()=>document.getElementById('cfDataPath').textContent.includes('changed-fixture-data'));
    await page.locator('#cfOnboarding').click();await page.locator('#cfAbout').click();
    const calls=await app.evaluate(()=>global.fixtureCalls);
    for(const method of ['openDataFolder','changeDataFolder','openSetup','openAbout'])assert(calls.some(c=>c.method===method));
    assert.deepEqual(calls.find(c=>c.method==='openSetup').args,{onboarding:true});
    await select('connection');await page.locator('#cfLocalService').click();assert.equal(await page.locator('#cf_base').inputValue(),'http://127.0.0.1:11434/v1');
    await page.locator('#cf_model').fill('fixture-local-model');await page.locator('#cfTest').click();
    await page.waitForFunction(()=>document.getElementById('cf_test_status').textContent.includes('连接成功'));
    assert(requests.some(r=>r.path==='/api/connection/test'&&r.method==='POST'));await screenshot('settings-connection-zh');
    return calls;
  });
  await test('150 percent narrow-window settings keep buttons within the viewport in both languages',async()=>{
    await app.evaluate(({BrowserWindow})=>{const w=BrowserWindow.getAllWindows()[0];w.setBounds({x:20,y:20,width:1024,height:700});w.webContents.setZoomFactor(1.5);});
    await page.waitForFunction(()=>innerWidth<800);const layouts=[];
    for(const language of ['zh','en']){
      await select('language');await page.locator('#cf_ui_language').selectOption(language);await select('data');
      const bounds=await page.evaluate(()=>{const card=document.getElementById('settingsCard').getBoundingClientRect(),body=document.getElementById('settingsBody');return {viewport:{width:innerWidth,height:innerHeight},card:{left:card.left,right:card.right},body:{client:body.clientWidth,scroll:body.scrollWidth},buttons:['cfSave','cfCancel'].map(id=>({id,...document.getElementById(id).getBoundingClientRect().toJSON()}))};});
      assert(bounds.card.left>=0&&bounds.card.right<=bounds.viewport.width+1);assert(bounds.body.scroll<=bounds.body.client+1);
      for(const b of bounds.buttons)assert(b.bottom<=bounds.viewport.height&&b.left>=0);
      await screenshot('settings-data-narrow-'+language);
      await page.locator('#cfAbout').scrollIntoViewIfNeeded();await screenshot('settings-actions-narrow-'+language);
      layouts.push({language,...bounds});
    }
    return layouts;
  });
  await test('No browser exceptions or external network requests',async()=>{assert.deepEqual(errors,[]);const external=await app.evaluate(()=>global.externalRequests);assert.deepEqual(external,[]);return {browserErrors:errors,externalRequests:external};});
}catch(error){checks.push({name:'boot',passed:false,error:error.stack});}finally{
  if(app)await app.close();await new Promise(resolve=>server.close(resolve));
  fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(report(),null,2));
  const failures=checks.filter(c=>!c.passed);console.log(JSON.stringify({passed:checks.length-failures.length,failed:failures.length,out}));if(failures.length)process.exitCode=1;
}})();
