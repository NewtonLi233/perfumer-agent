/* Real desktop pages and isolated preload; local IPC fixtures do not read user settings. */
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict'),{pathToFileURL}=require('node:url');
const {_electron}=require('playwright');
const desktop=path.resolve(__dirname,'..'),out=process.env.PERFUMER_UI_TEST_ROOT||path.join(os.tmpdir(),'perfumer-desktop-focus-'+Date.now());
fs.mkdirSync(out,{recursive:true});
const profile=path.join(out,'profile-'+Date.now()),checks=[],errors=[];let app,page;
const report=()=>({mode:'Actual desktop Setup/Welcome pages, preload and chrome stylesheet; isolated Electron profile and IPC fixtures',profile,checks,errors});
async function test(name,run){try{checks.push({name,passed:true,evidence:await run()});console.log('PASS '+name);}catch(error){checks.push({name,passed:false,error:error.stack});console.error('FAIL '+name+': '+error.message);}fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(report(),null,2));}
async function screenshot(name){await page.mouse.move(4,4);await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));const png=await app.evaluate(async({BrowserWindow})=>(await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString('base64'));fs.writeFileSync(path.join(out,name+'.png'),Buffer.from(png,'base64'));}
async function fieldState(){return page.locator('#python').evaluate(node=>({value:node.value,start:node.selectionStart,end:node.selectionEnd,focused:document.activeElement===node,outline:getComputedStyle(node).outlineStyle,outlineWidth:getComputedStyle(node).outlineWidth,modality:document.documentElement.dataset.focusInput}));}
(async()=>{try{
  const main=path.join(out,'main.cjs');
  fs.writeFileSync(main,`const {app,BrowserWindow,ipcMain,session}=require('electron'),fs=require('node:fs');app.setPath('userData',${JSON.stringify(profile)});let language='en',window;global.externalRequests=[];
  const state=()=>({language,profile:${JSON.stringify(path.join(out,'fixture-data'))},fields:{python:['Python executable','file']},checks:{python:'ready'},config:{python:'D:/Fixture/runtime/python/python.exe'},models:[],runtimeState:'ready',onboarding:{visible:false,step:1},chat:{configured:true},materials:{available:false},qe:{state:'unavailable'},updates:{enabled:false},relaxUpdates:{enabled:false,state:'disabled'},storage:{path:${JSON.stringify(path.join(out,'fixture-data'))},canChange:false}});
  ipcMain.handle('desktop:language',()=>({language}));ipcMain.handle('desktop:set-language',(_,value)=>{language=value;window.webContents.send('desktop:language',{language});return {language};});ipcMain.handle('setup:status',state);
  app.whenReady().then(()=>{session.defaultSession.webRequest.onBeforeRequest((details,callback)=>{const url=new URL(details.url),external=!['file:','data:','about:','devtools:'].includes(url.protocol);if(external)global.externalRequests.push(details.url);callback({cancel:external});});window=new BrowserWindow({show:false,width:1280,height:940,webPreferences:{preload:${JSON.stringify(path.join(desktop,'preload.cjs'))},contextIsolation:true,backgroundThrottling:false}});window.webContents.on('dom-ready',()=>window.webContents.insertCSS(fs.readFileSync(${JSON.stringify(path.join(desktop,'chrome.css'))},'utf8')));window.loadFile(${JSON.stringify(path.join(desktop,'setup.html'))}).then(()=>window.showInactive());});`);
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;app=await _electron.launch({executablePath:path.join(desktop,'node_modules/electron/dist/electron.exe'),args:[main],env});page=await app.firstWindow();page.setDefaultTimeout(10000);page.on('pageerror',error=>errors.push(error.stack||error.message));
  await page.waitForFunction(()=>document.querySelector('#python')&&document.querySelector('#desktop-chrome'));
  await test('Opening Setup in both languages neither selects an input nor draws a focus frame',async()=>{
    const states=[];
    for(const language of ['en','zh']){
      if(language==='zh'){await page.locator('#language').selectOption(language);await page.reload();await page.waitForFunction(()=>document.querySelector('#python')&&document.documentElement.lang==='zh');}
      const state=await fieldState();assert.equal(state.focused,false);assert.equal(state.start,state.end);assert.equal(state.outline,'none');
      assert.equal(await page.evaluate(()=>getSelection().toString()),'');await screenshot('setup-open-'+language);states.push({language,...state});
    }
    return states;
  });
  await test('Setup path fields have a single pointer border and retain keyboard navigation focus',async()=>{
    await page.locator('#setup-tab-advanced').click();await page.locator('#advanced-section summary').click();await page.locator('#python').click();
    const pointer=await fieldState();assert(pointer.focused);assert.equal(pointer.start,pointer.end);assert.equal(pointer.outline,'none');await screenshot('setup-field-pointer-zh');
    await page.keyboard.press('End');await page.keyboard.type(' test path');await page.keyboard.press('ArrowLeft');const edited=await fieldState();assert.equal(edited.outline,'none');assert.equal(edited.modality,'pointer');
    await page.keyboard.press('Tab');await page.keyboard.press('Shift+Tab');const keyboard=await fieldState();assert(keyboard.focused);assert.equal(keyboard.outline,'solid');assert.equal(keyboard.outlineWidth,'2px');await screenshot('setup-field-keyboard-zh');
    return {pointer,edited,keyboard};
  });
  await test('Welcome opens without selection or focused controls in both languages',async()=>{
    const states=[];
    for(const language of ['zh','en']){
      await page.evaluate(value=>window.perfumerDesktop.setLanguage(value),language);await page.goto(pathToFileURL(path.join(desktop,'welcome.html')).href);await page.waitForFunction(value=>document.documentElement.lang===value&&document.querySelector('#desktop-chrome'),language);
      const state=await page.evaluate(()=>({active:document.activeElement.tagName,selection:getSelection().toString(),fields:document.querySelectorAll('input,textarea').length,outlined:[...document.querySelectorAll(':focus')].filter(node=>getComputedStyle(node).outlineStyle!=='none').map(node=>node.id)}));
      assert.equal(state.selection,'');assert.equal(state.fields,0);assert.deepEqual(state.outlined,[]);await screenshot('welcome-open-'+language);states.push({language,...state});
    }
    return states;
  });
  await test('No browser exceptions or external requests',async()=>{assert.deepEqual(errors,[]);const external=await app.evaluate(()=>global.externalRequests);assert.deepEqual(external,[]);return {errors,external};});
}catch(error){checks.push({name:'boot',passed:false,error:error.stack});}finally{
  if(app)await app.close();fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(report(),null,2));const failed=checks.filter(check=>!check.passed).length;console.log(JSON.stringify({passed:checks.length-failed,failed,out}));if(failed)process.exitCode=1;
}})();
