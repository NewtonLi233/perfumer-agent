/* Actual Electron/Chromium focus behavior against production UI and an isolated API fixture. */
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),os=require('node:os'),assert=require('node:assert/strict');
const {_electron}=require('playwright');
const repo=path.resolve(__dirname,'../..'),out=process.env.PERFUMER_UI_TEST_ROOT||path.join(os.tmpdir(),'perfumer-focus-'+Date.now());
fs.mkdirSync(out,{recursive:true});
const profile=path.join(out,'profile-'+Date.now());
const config={...JSON.parse(fs.readFileSync(path.join(repo,'agent/perfumer/config.example.json'),'utf8')),builtin:false,ui_language:'en',provider:'custom',model:'focus-fixture',base_url:'http://127.0.0.1:9/v1'};
const session={id:'focus-session',title:'A saved conversation',events:[]};
const checks=[],errors=[];let app,page;
const send=(response,value,status=200)=>{response.writeHead(status,{'content-type':'application/json'});response.end(JSON.stringify(value));};
const server=http.createServer(async(request,response)=>{
  const url=new URL(request.url,'http://localhost');let body='';for await(const chunk of request)body+=chunk;
  if(url.pathname==='/api/config')return send(response,config);
  if(url.pathname==='/api/ui-state')return send(response,{selectedSession:null,selectedResults:{},revision:0});
  if(url.pathname==='/api/sessions')return send(response,[session]);
  if(url.pathname==='/api/archives')return send(response,[]);
  if(url.pathname==='/api/sessions/'+session.id+'/title'){session.title=JSON.parse(body).title;return send(response,session);}
  if(url.pathname==='/api/sessions/'+session.id+'/memory')return send(response,{memory:{notes:'Existing notes remain editable.',enabled:true,files:[]},preview:'Fixture summary'});
  if(url.pathname==='/api/sessions/'+session.id)return send(response,session);
  if(url.pathname==='/api/material-library'||url.pathname==='/api/runtime')return send(response,{available:false});
  if(url.pathname.startsWith('/api/'))return send(response,{});
  const relative=url.pathname==='/'?'agent/perfumer/web/index.html':url.pathname.startsWith('/web/')?'agent/perfumer'+url.pathname:null;
  if(!relative){response.writeHead(404);return response.end();}
  const file=path.resolve(repo,relative);
  if(!file.startsWith(repo+path.sep)||!fs.existsSync(file)){response.writeHead(404);return response.end();}
  response.writeHead(200,{'content-type':file.endsWith('.html')?'text/html':file.endsWith('.css')?'text/css':file.endsWith('.js')?'application/javascript':'application/octet-stream'});
  fs.createReadStream(file).pipe(response);
});
const report=()=>({mode:'Actual Electron source UI; isolated profile and local API fixture; no external connections',profile,checks,errors});
async function test(name,run){try{checks.push({name,passed:true,evidence:await run()});console.log('PASS '+name);}catch(error){checks.push({name,passed:false,error:error.stack});console.error('FAIL '+name+': '+error.message);}fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(report(),null,2));}
async function screenshot(name){await page.mouse.move(4,4);await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));const png=await app.evaluate(async({BrowserWindow})=>(await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString('base64'));fs.writeFileSync(path.join(out,name+'.png'),Buffer.from(png,'base64'));}
async function fieldState(selector){return page.locator(selector).evaluate(node=>{const css=getComputedStyle(node);return {focused:document.activeElement===node,value:node.value,start:node.selectionStart,end:node.selectionEnd,outline:css.outlineStyle,outlineWidth:css.outlineWidth,shadow:css.boxShadow,modality:document.documentElement.dataset.focusInput};});}
async function renameByPointer(){await page.locator('.srow.on .smore').click();await page.locator('#sessionMenuRename').click();await page.waitForFunction(()=>document.getElementById('renameDialog').open);}
async function setLanguage(language){await page.evaluate(language=>{uiLanguage=language;currentConfig.ui_language=language;refreshUILanguage();},language);}
(async()=>{try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const main=path.join(out,'main.cjs'),origin='http://127.0.0.1:'+server.address().port;
  fs.writeFileSync(main,`const {app,BrowserWindow,session}=require('electron');app.setPath('userData',${JSON.stringify(profile)});global.externalRequests=[];app.whenReady().then(()=>{session.defaultSession.webRequest.onBeforeRequest((details,callback)=>{const url=new URL(details.url);const external=!['127.0.0.1','localhost'].includes(url.hostname)&&!['data:','devtools:','about:'].includes(url.protocol);if(external)global.externalRequests.push(details.url);callback({cancel:external});});const w=new BrowserWindow({show:false,width:1360,height:960,webPreferences:{contextIsolation:true,backgroundThrottling:false}});w.loadURL(${JSON.stringify(origin)}).then(()=>w.showInactive());});`);
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
  app=await _electron.launch({executablePath:path.join(repo,'desktop/node_modules/electron/dist/electron.exe'),args:[main],env});page=await app.firstWindow();page.setDefaultTimeout(10000);page.on('pageerror',error=>errors.push(error.stack||error.message));
  await page.waitForFunction(()=>typeof currentConfig!=='undefined'&&currentConfig.model==='focus-fixture'&&document.querySelector('.srow'));
  await page.evaluate(()=>loadSession('focus-session'));
  await page.waitForFunction(()=>curSession==='focus-session'&&!sessionAction&&document.querySelector('.srow.on'));
  await test('Pointer-opened rename in both languages leaves a caret and preserves the complete existing title',async()=>{
    const states=[];
    for(const language of ['en','zh']){
      await setLanguage(language);await renameByPointer();
      const state=await fieldState('#renameInput');assert(state.focused);assert.equal(state.start,state.value.length);assert.equal(state.end,state.start);assert.equal(state.outline,'none');assert.equal(state.shadow,'none');assert.equal(state.modality,'pointer');
      assert.equal(await page.locator('#renameTitle').innerText(),language==='zh'?'重命名会话':'Rename conversation');
      await screenshot('rename-pointer-'+language);await page.keyboard.type(' +');assert.equal(await page.locator('#renameInput').inputValue(),state.value+' +');
      await page.keyboard.press('ArrowLeft');await page.keyboard.press('End');const edited=await fieldState('#renameInput');assert.equal(edited.outline,'none');assert.equal(edited.modality,'pointer');
      await page.keyboard.press('Control+A');const selected=await fieldState('#renameInput');assert.equal(selected.start,0);assert.equal(selected.end,selected.value.length);
      await page.locator('#renameCancel').click();states.push({language,...state,typingAppended:true,editingSpaceAndArrowsKeepsQuietFocus:true,manualSelectAll:true});
    }
    return states;
  });
  await test('Keyboard-opened rename keeps navigation focus visible; typing, save and Escape still work',async()=>{
    await setLanguage('en');await page.locator('.srow.on .smore').focus();await page.keyboard.press('Enter');
    await page.locator('#sessionMenuRename').focus();await page.keyboard.press('Enter');
    const state=await fieldState('#renameInput');assert(state.focused);assert.equal(state.start,state.end);assert.equal(state.outline,'solid');assert.equal(state.outlineWidth,'2px');assert.equal(state.modality,'keyboard');
    await screenshot('rename-keyboard-en');await page.keyboard.type(' revised');assert.equal(await page.locator('#renameInput').inputValue(),'A saved conversation revised');
    await page.keyboard.press('Tab');assert.equal(await page.evaluate(()=>document.activeElement.id),'renameCancel');
    assert.equal(await page.locator('#renameCancel').evaluate(node=>getComputedStyle(node).outlineWidth),'2px');
    await page.keyboard.press('Shift+Tab');assert.equal(await page.evaluate(()=>document.activeElement.id),'renameInput');
    await page.keyboard.press('End');await page.keyboard.press('Enter');await page.waitForFunction(()=>!document.getElementById('renameDialog').open);
    assert.equal(await page.locator('#chatTitle').innerText(),'A saved conversation revised');
    await renameByPointer();await page.keyboard.press('Escape');assert.equal(await page.locator('#renameDialog').evaluate(node=>node.open),false);
    return {state,savedTitle:session.title,tabNavigation:true,escapeClosed:true};
  });
  await test('Settings fields use quiet pointer focus and a visible keyboard ring without selecting values',async()=>{
    // The desktop Settings button opens a separate window showing this same dialog; test the dialog in place.
    await page.evaluate(()=>openSettings('connection',document.getElementById('btnCfg')));await page.waitForFunction(()=>settingsReady&&!settingsLoading);
    assert.equal(await page.locator('#cfClose').evaluate(node=>getComputedStyle(node).outlineStyle),'none');
    await page.locator('#cf_model').click();const pointer=await fieldState('#cf_model');assert(pointer.focused);assert.equal(pointer.start,pointer.end);assert.equal(pointer.outline,'none');assert.equal(pointer.shadow,'none');
    await screenshot('settings-pointer-en');await page.keyboard.press('Tab');await page.keyboard.press('Shift+Tab');
    const keyboard=await fieldState('#cf_model');assert(keyboard.focused);assert.equal(keyboard.outline,'solid');assert.equal(keyboard.outlineWidth,'2px');
    await screenshot('settings-keyboard-en');await page.keyboard.press('Escape');await page.waitForFunction(()=>document.getElementById('modal').style.display==='none');
    return {pointer,keyboard};
  });
  await test('Memory fields and deletion confirmation follow the same pointer and keyboard focus behavior',async()=>{
    // Memory & files is a Settings category.
    await page.evaluate(()=>openSettings('memory'));await page.waitForFunction(()=>settingsReady&&!settingsLoading&&!document.getElementById('memoryNotes').disabled);
    assert.equal(await page.locator('#cfClose').evaluate(node=>getComputedStyle(node).outlineStyle),'none');
    await page.locator('#memoryNotes').click();const pointer=await fieldState('#memoryNotes');assert.equal(pointer.start,pointer.end);assert.equal(pointer.outline,'none');
    await screenshot('memory-pointer-en');await page.keyboard.press('Tab');await page.keyboard.press('Shift+Tab');const keyboard=await fieldState('#memoryNotes');assert(keyboard.focused);assert.equal(keyboard.outline,'solid');
    await page.keyboard.press('Escape');await page.waitForFunction(()=>document.getElementById('modal').style.display==='none');
    await page.locator('.srow.on .smore').click();await page.locator('#sessionMenuDelete').click();
    await page.waitForFunction(()=>document.getElementById('deleteModal').style.display==='flex');
    assert.equal(await page.evaluate(()=>document.activeElement.id),'deleteCancel');assert.equal(await page.locator('#deleteCancel').evaluate(node=>getComputedStyle(node).outlineStyle),'none');
    await screenshot('delete-pointer-en');await page.keyboard.press('Tab');assert.equal(await page.evaluate(()=>document.activeElement.id),'deleteConfirm');assert.equal(await page.locator('#deleteConfirm').evaluate(node=>getComputedStyle(node).outlineWidth),'2px');
    await page.keyboard.press('Escape');await page.waitForFunction(()=>document.getElementById('deleteModal').style.display==='none');
    return {pointer,keyboard,deletePointerQuiet:true,deleteKeyboardVisible:true};
  });
  await test('No browser exceptions or external requests',async()=>{assert.deepEqual(errors,[]);const external=await app.evaluate(()=>global.externalRequests);assert.deepEqual(external,[]);return {errors,external};});
}catch(error){checks.push({name:'boot',passed:false,error:error.stack});}finally{
  if(app)await app.close();await new Promise(resolve=>server.close(resolve));fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(report(),null,2));
  const failed=checks.filter(check=>!check.passed).length;console.log(JSON.stringify({passed:checks.length-failed,failed,out}));if(failed)process.exitCode=1;
}})();
