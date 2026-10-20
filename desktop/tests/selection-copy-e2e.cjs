/* Exercise native Copy/Paste roles without reading or changing the user's clipboard. */
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {_electron}=require('playwright');
const desktop=path.resolve(__dirname,'..'),root=process.env.PERFUMER_UI_TEST_ROOT||path.join(os.tmpdir(),'perfumer-selection-copy');
fs.mkdirSync(root,{recursive:true});const profile=fs.mkdtempSync(path.join(root,'profile-'));
fs.mkdirSync(path.join(profile,'data'));fs.writeFileSync(path.join(profile,'data/config.json'),JSON.stringify({builtin:false,provider:'custom',base_url:'http://127.0.0.1:1/v1',model:'copy-menu-test',ui_language:'en',max_output_tokens:8192,memory_enabled:false}));
let app;const checks=[];
(async()=>{try{
 const env={...process.env,PERFUMER_DESKTOP_DATA_DIR:profile};delete env.ELECTRON_RUN_AS_NODE;
 app=await _electron.launch({executablePath:process.env.PERFUMER_UI_TEST_EXE||path.join(desktop,'node_modules/electron/dist/electron.exe'),args:process.env.PERFUMER_UI_TEST_EXE?[]:[desktop],env,timeout:30000});
 let page;for(let i=0;i<200;i++){page=app.windows().find(p=>p.url().startsWith('http:'));if(page)break;await new Promise(r=>setTimeout(r,100));}assert(page);
 await page.waitForFunction(()=>typeof currentConfig!=='undefined'&&currentConfig.model==='copy-menu-test');
 await app.evaluate(({BrowserWindow,Menu})=>{
   const window=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().startsWith('http:'));
   global.copyCheck={menus:[],copies:0,pastes:0};const original=window.webContents.copy.bind(window.webContents),originalPaste=window.webContents.paste.bind(window.webContents);
   window.webContents.copy=()=>{global.copyCheck.copies++;};
   window.webContents.paste=()=>{global.copyCheck.pastes++;};
   // Fix clipboard availability only; native right-click supplies selection/editability.
   const context=(_event,params)=>{params.editFlags.canPaste=true;};window.webContents.prependListener('context-menu',context);
   const popup=Menu.prototype.popup;
   Menu.prototype.popup=function(options){global.copyCheck.menus.push(this.items.map(item=>({id:item.id,label:item.label,role:item.role,enabled:item.enabled})));global.copyCheck.menu=this;global.copyCheck.window=options.window;};
   global.copyCheck.restore=()=>{window.webContents.copy=original;window.webContents.paste=originalPaste;window.webContents.removeListener('context-menu',context);Menu.prototype.popup=popup;};
   window.focus();window.webContents.focus();
 });
 async function rightClickTitle(){await page.locator('#chatTitle').evaluate(element=>{const selection=getSelection();selection.removeAllRanges();const range=document.createRange();range.selectNodeContents(element);selection.addRange(range);});await page.locator('#chatTitle').click({button:'right'});}
 await rightClickTitle();
 let state=await app.evaluate(()=>({menus:global.copyCheck.menus,copies:global.copyCheck.copies}));assert.equal(state.menus.length,1);assert.deepEqual(state.menus[0],[{id:'copy-selection',label:'Copy',role:'copy',enabled:true}]);
 await app.evaluate(()=>{const c=global.copyCheck;c.menu.getMenuItemById('copy-selection').click({},c.window,c.window.webContents);});
 assert.equal(await app.evaluate(()=>global.copyCheck.copies),1);checks.push('Native right-click produces an enabled Copy item and dispatches copy to the selected webContents.');
 await page.evaluate(()=>window.perfumerDesktop.setLanguage('zh'));await rightClickTitle();
 state=await app.evaluate(()=>({menus:global.copyCheck.menus,copies:global.copyCheck.copies}));assert.equal(state.menus.at(-1)[0].label,'复制');checks.push('The native menu follows the current Chinese language.');
 await page.evaluate(()=>getSelection().removeAllRanges());await page.locator('#chatTitle').click({button:'right'});
 assert.equal(await app.evaluate(()=>global.copyCheck.menus.length),2);checks.push('No selection does not create an empty copy menu.');
 await page.evaluate(()=>window.perfumerDesktop.setLanguage('en'));
 await page.locator('#inp').fill('Paste fixture');await page.locator('#inp').evaluate(input=>input.setSelectionRange(input.value.length,input.value.length));await page.locator('#inp').click({button:'right'});
 state=await app.evaluate(()=>global.copyCheck.menus.at(-1));assert.deepEqual(state,[{id:'paste-text',label:'Paste',role:'paste',enabled:true}]);
 await app.evaluate(()=>{const c=global.copyCheck;c.menu.getMenuItemById('paste-text').click({},c.window,c.window.webContents);});assert.equal(await app.evaluate(()=>global.copyCheck.pastes),1);checks.push('An editable field offers Paste with no selection and dispatches the native paste role.');
 await page.locator('#inp').evaluate(input=>input.setSelectionRange(0,input.value.length));await page.locator('#inp').click({button:'right'});state=await app.evaluate(()=>global.copyCheck.menus.at(-1));assert.deepEqual(state.map(item=>item.role),['copy','paste']);checks.push('Selected editable text offers both Copy and Paste.');
 await page.evaluate(()=>window.perfumerDesktop.setLanguage('zh'));await page.locator('#inp').click({button:'right'});state=await app.evaluate(()=>global.copyCheck.menus.at(-1));assert.equal(state.find(item=>item.role==='paste').label,'粘贴');checks.push('The Paste label follows the current Chinese language.');
 await page.evaluate(()=>openSettings('connection'));await page.waitForFunction(()=>settingsReady&&!settingsLoading);await page.locator('#cf_key').fill('test-password-only');await page.locator('#cf_key').evaluate(input=>input.setSelectionRange(0,input.value.length));await page.locator('#cf_key').click({button:'right'});state=await app.evaluate(()=>global.copyCheck.menus.at(-1));assert.deepEqual(state.map(item=>item.role),['paste']);checks.push('Password fields allow Paste without exposing a Copy menu.');
 await page.locator('#cfCancel').click();await page.locator('#inp').evaluate(input=>{input.readOnly=true;input.setSelectionRange(0,input.value.length);});await page.locator('#inp').click({button:'right'});state=await app.evaluate(()=>global.copyCheck.menus.at(-1));assert(!state.some(item=>item.role==='paste'));checks.push('Read-only text never offers Paste.');
 await app.evaluate(()=>global.copyCheck.restore());
 fs.writeFileSync(path.join(root,'selection-copy.json'),JSON.stringify({passed:true,checks,clipboardAvailability:'controlled as available in the native event',clipboardRead:false,clipboardChanged:false},null,2));console.log('PASS native copy and paste: '+checks.length+' checks');
 }catch(error){fs.writeFileSync(path.join(root,'selection-copy.json'),JSON.stringify({passed:false,checks,error:error.stack},null,2));console.error(error);process.exitCode=1;}finally{if(app)await app.close();}})();
