const {app,BrowserWindow,Menu,dialog,ipcMain,shell,session,screen} = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const {fork,spawn} = require('node:child_process');
const {pathToFileURL} = require('node:url');
const {randomBytes} = require('node:crypto');
const S = require('./settings.cjs');
const modelAssets = require('./model-assets.cjs');
const {createRuntimeStatus} = require('./runtime-status.cjs');
const starterMaterials = require('./starter-materials.cjs');
const {createInstaller: createQEInstaller} = require('./qe-installer.cjs');
const I=require('./i18n.js');
const {createOnboarding}=require('./onboarding.cjs');
const {createStorage}=require('./profile-storage.cjs');
const {childBounds}=require('./window-placement.cjs');
const launchStarted=Date.now();
const isCandidate=require('./package.json').perfumerCandidate===true;
app.setName(isCandidate?'Perfumer Candidate':'Perfumer');
app.setAppUserModelId(isCandidate?'org.perfumer.desktop.candidate':'org.perfumer.desktop');
const storage=createStorage({defaultProfile:app.getPath('userData'),appData:app.getPath('appData'),localAppData:process.env.LOCALAPPDATA,isPackaged:app.isPackaged,override:process.env.PERFUMER_DESKTOP_DATA_DIR||(isCandidate?path.join(app.getPath('appData'),'Perfumer Candidate'):undefined),testBootstrap:!app.isPackaged?process.env.PERFUMER_DESKTOP_TEST_BOOTSTRAP_DIR:undefined,developmentRoot:path.join(__dirname,'test-results','development-storage'),installDir:app.isPackaged?path.dirname(process.execPath):path.resolve(__dirname,'..'),onProgress:broadcastStorage});
const {profile,data,managedDataDir}=storage;
app.setPath('userData',profile);app.setPath('sessionData',storage.cache);
fs.mkdirSync(data,{recursive:true});
const settingsFile=path.join(profile,'desktop-settings.json');
const root=app.isPackaged?path.join(process.resourcesPath,'perfumer'):path.resolve(__dirname,'..');
const setupURL=pathToFileURL(path.join(__dirname,'setup.html')).href;
const welcomeURL=pathToFileURL(path.join(__dirname,'welcome.html')).href;
const aboutURL=pathToFileURL(path.join(__dirname,'about.html')).href;
const configFile=path.join(data,'config.json');
const onboarding=createOnboarding(path.join(profile,'desktop-onboarding.json'));
// Existing profiles have already entered their connection settings. Introduce
// onboarding only on a new profile; the File menu always permits re-entry.
if(fs.existsSync(configFile)&&!fs.existsSync(path.join(profile,'desktop-onboarding.json')))onboarding.defer();
let mainWindow,setupWindow,aboutWindow,settingsWindow=null,backend,origin,closing=false,exiting=false,backendExit,backendQEConfig,setupGuide=false,migrating=false;
let language='en',modelUpdater,relaxModelUpdater;
try{language=I.language(JSON.parse(fs.readFileSync(configFile,'utf8')).ui_language);}catch{}
const t=(key,values)=>I.t(key,language,values);
const desktopToken=randomBytes(32).toString('hex');
const setupChildren=new Set();
const dependencyRun=(exe,args,options={})=>S.run(exe,args,{...options,onChild:child=>{setupChildren.add(child);child.once('close',()=>setupChildren.delete(child));}});
const logFile=path.join(profile,'desktop.log');
if(fs.existsSync(logFile)&&fs.statSync(logFile).size>2*1024*1024)fs.renameSync(logFile,logFile+'.previous');
const log=text=>fs.appendFileSync(logFile,new Date().toISOString()+' '+text+'\n');
const runtimeStatus=createRuntimeStatus({root,run:dependencyRun,log});
let qeInstaller;
function qe() {
  const included=S.bundled(root);
  if(!included)return null;
  return qeInstaller ||= createQEInstaller({dataDir:managedDataDir,python:included.python});
}
function qeStatus() {
  const state=qe()?.status()||{state:'unavailable',message:'QE installation requires the complete desktop package.'};
  const saved=S.read(settingsFile).qe_config,selected=backendQEConfig||saved||path.join(managedDataDir,'qe-config.json');
  const same=(a,b)=>!!a&&!!b&&path.resolve(a).toLowerCase()===path.resolve(b).toLowerCase();
  const active=state.state==='ready'&&(same(selected,state.configPath)||(state.defaultActivated&&same(selected,path.join(managedDataDir,'qe-config.json'))));
  return {...state,active,windowsRestartRequired:!!state.restartRequired,restartRequired:!active&&same(saved,state.configPath)};
}
function updates(){
  if(!modelUpdater){const {createUpdater}=require('./model-updates.cjs');modelUpdater=createUpdater({root,dataDir:managedDataDir});}
  return modelUpdater;
}
function relaxUpdates(){
  if(!relaxModelUpdater){const {createUpdater}=require('./relax-model-updates.cjs');relaxModelUpdater=createUpdater({root,dataDir:managedDataDir});}
  return relaxModelUpdater;
}
function trusted(event,kind){
  const win=BrowserWindow.fromWebContents(event.sender);
  if(!win||event.senderFrame!==event.sender.mainFrame)return false;
  const url=event.senderFrame.url;
  if(kind==='about')return win===aboutWindow&&url===aboutURL;
  if(kind==='main')return win===mainWindow&&allowedMainURL(url);
  if(kind==='settings')return win===settingsWindow&&allowedSettingsURL(url);
  return win===setupWindow?url===setupURL:win===aboutWindow?url===aboutURL:win===settingsWindow?allowedSettingsURL(url):win===mainWindow&&allowedMainURL(url);
}
function broadcastLanguage(value,{exclude}={}){
  if(!['en','zh'].includes(value))return;
  language=value;buildMenu();
  setupWindow?.setTitle('Perfumer — '+t(setupGuide?'guide':'setup'));
  aboutWindow?.setTitle(t('about'));
  for(const win of [mainWindow,setupWindow,aboutWindow,settingsWindow])if(win&&win!==exclude&&!win.isDestroyed())win.webContents.send('desktop:language',{language});
}
function publicError(error){
  log(error.stack||error.message||String(error));
  const code=error.code||'';
  const key=/DOWNLOAD_(HASH|SIZE|RANGE)|SIGNATURE|HASH_MISMATCH/.test(code)?'hashFailed':/DOWNLOAD|NETWORK|TIMEOUT/.test(code)?'networkFailed':/BUSY|LOCK/.test(code)?'busy':/OWNERSHIP|COLLISION/.test(code)?'ownership':/ENOENT|PATH|FILE_TYPE/.test(code)?'pathInvalid':'operationFailed';
  return Error(t(key));
}
function showAbout(){
  if(migrating)return;
  if(aboutWindow&&!aboutWindow.isDestroyed()){aboutWindow.show();aboutWindow.focus();return;}
  aboutWindow=new BrowserWindow({...placeChild({width:1080,height:900,minWidth:800,minHeight:650}),title:'Perfumer',frame:false,roundedCorners:true,accentColor:false,backgroundColor:'#fff',parent:mainWindow,webPreferences:{preload:path.join(__dirname,'preload.cjs'),sandbox:true,contextIsolation:true,nodeIntegration:false}});
  aboutWindow.setMenu(null);secure(aboutWindow,url=>url===aboutURL);aboutWindow.on('closed',()=>{aboutWindow=null;});void aboutWindow.loadURL(aboutURL);
}
const SETTINGS_SECTIONS=['connection','context','web','calculation','language','data','memory','archives','import','dependencies'];
function allowedSettingsURL(url){
  try{const parsed=new URL(url);return !!origin&&parsed.origin===origin&&parsed.pathname==='/'&&parsed.searchParams.get('view')==='settings'&&!parsed.hash;}catch{return false;}
}
// Settings opens beside the workspace like Dependencies & models: its own frame, traffic lights and title.
function showSettings(options={}){
  if(migrating||!origin||!mainWindow)return;
  const section=SETTINGS_SECTIONS.includes(options.section)?options.section:'connection';
  const session=/^[A-Za-z0-9_-]{1,120}$/.test(options.session||'')?options.session:undefined;
  const service=options.service==='local'?'local':undefined;
  if(settingsWindow&&!settingsWindow.isDestroyed()){settingsWindow.webContents.send('desktop:settings-open',{section,session,service});settingsWindow.show();settingsWindow.focus();return;}
  const query=new URLSearchParams({view:'settings',section});if(session)query.set('session',session);if(service)query.set('service',service);
  settingsWindow=new BrowserWindow({...placeChild({width:980,height:760,minWidth:560,minHeight:520}),title:'Perfumer',
    frame:false,roundedCorners:true,accentColor:false,backgroundColor:'#ffffff',parent:mainWindow,webPreferences:{preload:path.join(__dirname,'preload.cjs'),sandbox:true,contextIsolation:true,nodeIntegration:false}});
  settingsWindow.setMenu(null);secure(settingsWindow,allowedSettingsURL);
  settingsWindow.webContents.on('page-title-updated',(event,title)=>{event.preventDefault();settingsWindow?.setTitle('Perfumer — '+String(title||'').replace(/[\x00-\x1f]/g,' ').slice(0,80));});
  settingsWindow.on('closed',()=>{settingsWindow=null;restoreSavedLanguage();});
  void settingsWindow.loadURL(origin+'/?'+query);
}
// However Settings closed (Save, Cancel or its window control), the windows show the saved language afterwards.
function restoreSavedLanguage(){if(closing||exiting)return;try{const saved=JSON.parse(fs.readFileSync(configFile,'utf8')).ui_language;if(['en','zh'].includes(saved)&&saved!==language)broadcastLanguage(saved);}catch{}}
function placeChild(size){const bounds=mainWindow.getBounds();return childBounds(bounds,screen.getDisplayMatching(bounds).workArea,size);}
function broadcastStorage(value){for(const win of [mainWindow,setupWindow])if(win&&!win.isDestroyed())win.webContents.send('desktop:data-folder',value);}
function buildMenu(){
  if(!app.isReady())return;
  const role=(key,name=key)=>({label:t(key),role:name});
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {label:t('file'),submenu:[{label:t('settings')+'…',accelerator:'CmdOrCtrl+,',click:()=>showSettings()},{label:t('setup')+'…',click:()=>showSetup()},{label:t('revisit'),click:()=>showSetup({onboarding:true})},{label:t('folder'),click:()=>shell.openPath(profile)},{type:'separator'},{label:t('exit'),accelerator:'Alt+F4',click:()=>void quit()}]},
    {label:t('edit'),submenu:[role('undo'),role('redo'),{type:'separator'},role('cut'),role('copy'),role('paste'),role('selectAll')]},
    {label:t('view'),submenu:[role('reload'),role('resetZoom'),role('zoomIn'),role('zoomOut'),role('fullscreen','togglefullscreen')]},
    {label:t('help'),submenu:[{label:t('installGuide'),click:()=>shell.openPath(path.join(root,'DESKTOP-INSTALL.md'))},{label:t('notices'),click:()=>shell.openPath(path.join(root,'THIRD_PARTY_NOTICES.md'))},{label:t('about'),click:showAbout}]}
  ]));
}
function allowedMainURL(url) {
  if(url===welcomeURL)return true;
  try{const parsed=new URL(url);return parsed.origin===origin&&['/','/index.html'].includes(parsed.pathname);}catch{return false;}
}
function hardStop(child) {
  if(!child?.pid||child.exitCode!==null)return Promise.resolve();
  return new Promise(resolve=>{
    if(process.platform==='win32'){
      const killer=spawn('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
      killer.once('error',()=>resolve());killer.once('close',()=>resolve());
    }else{child.kill('SIGKILL');resolve();}
  });
}
function secure(win,allowed) {
  win.webContents.on('dom-ready',()=>{void win.webContents.insertCSS(fs.readFileSync(path.join(__dirname,'chrome.css'),'utf8'));});
  win.webContents.on('context-menu',(_event,params)=>{
    const items=[];
    if(params.selectionText&&params.editFlags?.canCopy!==false)items.push({id:'copy-selection',label:t('copy'),role:'copy',enabled:true});
    if(params.isEditable)items.push({id:'paste-text',label:t('paste'),role:'paste',enabled:params.editFlags?.canPaste!==false});
    if(items.length)Menu.buildFromTemplate(items).popup({window:win});
  });
  const follow=url=>{
    try{
      const parsed=new URL(url);
      if(parsed.origin===origin&&parsed.pathname.startsWith('/artifacts/')){win.webContents.downloadURL(url);return true;}
      const resultsZip=parsed.origin===origin&&!parsed.username&&!parsed.password&&!parsed.hash&&
        /^\/api\/sessions\/[a-zA-Z0-9_-]{1,120}\/results\.zip$/.test(parsed.pathname)&&
        ['', '?scope=all', '?scope=latest'].includes(parsed.search)&&url===origin+parsed.pathname+parsed.search;
      if(resultsZip){win.webContents.downloadURL(url);return true;}
      if(parsed.origin!==origin&&['https:','http:'].includes(parsed.protocol)&&!parsed.username&&!parsed.password){void shell.openExternal(url);return true;}
    }catch{}
    return false;
  };
  win.webContents.setWindowOpenHandler(({url})=>{follow(url);return {action:'deny'};});
  win.webContents.on('will-navigate',(event,url)=>{if(follow(url)||!allowed(url))event.preventDefault();});
  win.webContents.on('will-attach-webview',event=>event.preventDefault());
}
function showSetup(options={}) {
  if(migrating){setupWindow?.show();setupWindow?.focus();return;}
  setupGuide=options.onboarding===true;
  if(setupWindow&&!setupWindow.isDestroyed()){setupWindow.webContents.send('desktop:setup-mode',{onboarding:setupGuide});setupWindow.setTitle('Perfumer — '+t(setupGuide?'guide':'setup'));setupWindow.show();setupWindow.focus();return;}
  setupWindow=new BrowserWindow({...placeChild({width:1040,height:820,minWidth:820,minHeight:640}),title:'Perfumer',
    frame:false,roundedCorners:true,accentColor:false,backgroundColor:'#ffffff',parent:mainWindow,webPreferences:{preload:path.join(__dirname,'preload.cjs'),sandbox:true,contextIsolation:true,nodeIntegration:false}});
  setupWindow.setMenu(null);secure(setupWindow,url=>url===setupURL);setupWindow.loadURL(setupURL);
  setupWindow.on('close',event=>{if(migrating){event.preventDefault();return;}if(setupGuide&&onboarding.read().status==='pending')onboarding.defer();});
  setupWindow.on('closed',()=>{setupWindow=null;});
}
function setupHandler(name,fn){ipcMain.handle('setup:'+name,async(event,...args)=>{
  if(event.sender!==setupWindow?.webContents||event.senderFrame!==event.sender.mainFrame||event.senderFrame.url!==setupURL)throw Error('Unauthorized setup request.');
  if(migrating&&!['status','storage-status'].includes(name))throw Error(t('storageBusy'));
  try{return await fn(...args);}catch(error){throw publicError(error);}
});}
ipcMain.handle('desktop:language',(event)=>{if(!trusted(event))throw Error('Unauthorized desktop request.');return {language};});
ipcMain.handle('desktop:set-language',async(event,value)=>{
  if(!trusted(event)||!['en','zh'].includes(value)||!origin||migrating)throw Error('Unauthorized language request.');
  try{const response=await fetch(origin+'/api/config',{method:'POST',headers:{'Content-Type':'application/json','x-perfumer-desktop-token':desktopToken},body:JSON.stringify({ui_language:value})});if(!response.ok)throw Error('Language save failed');broadcastLanguage(value);return {language};}catch(error){throw publicError(error);}
});
// A language chosen in the workspace or the Settings window is previewed in every window; Save keeps it, Cancel or closing Settings returns to the saved one.
ipcMain.on('desktop:web-language',(event,value)=>{if((trusted(event,'main')||trusted(event,'settings'))&&['en','zh'].includes(value)&&value!==language)broadcastLanguage(value,{exclude:BrowserWindow.fromWebContents(event.sender)});});
ipcMain.handle('desktop:about-info',event=>{if(!trusted(event,'about'))throw Error('Unauthorized about request.');return {version:app.getVersion(),language};});
ipcMain.handle('desktop:open-about',event=>{if(!trusted(event))throw Error('Unauthorized desktop request.');showAbout();});
ipcMain.handle('desktop:open-setup',(event,options)=>{if(!trusted(event))throw Error('Unauthorized desktop request.');showSetup({onboarding:options?.onboarding===true});});
ipcMain.handle('desktop:open-settings',(event,options)=>{if(!trusted(event,'main'))throw Error('Unauthorized desktop request.');showSettings(options||{});});
ipcMain.on('desktop:settings-changed',(event,detail)=>{
  if(!trusted(event,'settings')||!mainWindow||mainWindow.isDestroyed())return;
  const kind=['config','open-session'].includes(detail?.kind)?detail.kind:null;if(!kind)return;
  const session=/^[A-Za-z0-9_-]{1,120}$/.test(detail?.session||'')?detail.session:undefined;
  mainWindow.webContents.send('desktop:settings-changed',{kind,session});
});
ipcMain.handle('desktop:data-folder',event=>{if(!trusted(event))throw Error('Unauthorized desktop request.');return storage.info();});
ipcMain.handle('desktop:open-data-folder',event=>{if(!trusted(event))throw Error('Unauthorized desktop request.');return shell.openPath(profile);});
ipcMain.handle('desktop:change-data-folder',event=>{if(!trusted(event))throw Error('Unauthorized desktop request.');showSetup();if(setupWindow.webContents.isLoading())setupWindow.webContents.once('did-finish-load',()=>setupWindow?.webContents.send('desktop:storage-open'));else setupWindow.webContents.send('desktop:storage-open');return storage.info();});
ipcMain.on('chrome:action',(event,action)=>{
  const win=BrowserWindow.fromWebContents(event.sender);
  if(!trusted(event)||migrating)return;
  if(action==='minimize')win.minimize();
  if(action==='maximize')win.isMaximized()?win.unmaximize():win.maximize();
  if(action==='close')win.close();
});
ipcMain.on('chrome:menu',(event,selection)=>{
  const win=BrowserWindow.fromWebContents(event.sender);
  if(!trusted(event,'main')||migrating)return;
  const index={file:0,edit:1,view:2,help:3}[selection?.key];
  if(index===undefined||!Number.isFinite(selection.x))return;
  const width=win.getContentBounds().width;
  Menu.getApplicationMenu()?.items[index]?.submenu?.popup({window:win,x:Math.max(0,Math.min(width-1,Math.round(selection.x))),y:38});
});
async function status(){
  const saved=S.read(settingsFile), config=Object.fromEntries(Object.entries(saved).filter(([key])=>Object.hasOwn(S.optionalFields,key))), checks={};
  for(const key of Object.keys(S.optionalFields))checks[key]=!config[key]?'notConfigured':fs.existsSync(config[key])?'selected':'fileMissing';
  const included=S.bundled(root);
  const runtime=runtimeStatus.snapshot();
  const models=S.scienceFiles.filter(file=>file.key!=='mace_norm').map(file=>({name:file.name,status:included&&fs.existsSync(included[file.key])&&fs.statSync(included[file.key]).size===file.size?'included':'missing'}));
  let chat={configured:false,context:131072,mode:'auto'};try{const c=JSON.parse(fs.readFileSync(configFile,'utf8'));chat={configured:!!c.builtin||!!(c.base_url&&c.model&&!c.model.startsWith('REPLACE_WITH_')),context:c.context_length,mode:c.context_mode};}catch{}
  return {language,onboarding:{...onboarding.read(),visible:setupGuide},chat,config,checks,fields:S.optionalFields,profile,data,storage:storage.info(),runtime:runtime.message,runtimeState:runtime.state,models,qe:qeStatus(),materials:starterMaterials.status(),updates:updates().status(),relaxUpdates:relaxUpdates().status()};
}
setupHandler('status',status);
setupHandler('runtime-check',()=>runtimeStatus.check());
setupHandler('materials-download',()=>shell.openExternal(starterMaterials.downloadURL()));
setupHandler('qe-status',()=>qeStatus());
setupHandler('qe-check',async()=>{if(!qe())throw Error('The bundled runtime is missing.');await qe().checkPrerequisites();return qeStatus();});
setupHandler('qe-install',async()=>{if(!qe())throw Error('The bundled runtime is missing.');await qe().install();return qeStatus();});
setupHandler('qe-verify',async()=>{if(!qe())throw Error('The bundled runtime is missing.');await qe().verify();return qeStatus();});
setupHandler('qe-cancel',async()=>{await qe()?.cancel();return qeStatus();});
setupHandler('qe-prerequisites',async()=>{if(!qe())throw Error('The bundled runtime is missing.');return qe().installPrerequisites();});
setupHandler('qe-use',()=>{
  const state=qeStatus();if(state.state!=='ready')throw Error('Install and verify the managed QE environment first.');
  const saved=Object.fromEntries(Object.entries(S.read(settingsFile)).filter(([key])=>Object.hasOwn(S.optionalFields,key)));
  S.save(settingsFile,{...saved,qe_config:state.configPath});
  return t('qeSelected');
});
setupHandler('browse',async key=>{
  if(!Object.hasOwn(S.optionalFields,key))throw Error('Unknown optional field');
  const result=await dialog.showOpenDialog(setupWindow,{title:t(key),properties:[S.optionalFields[key][1]==='directory'?'openDirectory':'openFile']});
  return result.canceled?null:result.filePaths[0];
});
setupHandler('save',async config=>{
  if(!config||typeof config!=='object'||Object.keys(config).some(key=>!Object.hasOwn(S.optionalFields,key)))throw Error('Only optional component paths can be changed.');
  try{S.save(settingsFile,config);}catch(error){log(error.message);return Promise.reject(Object.assign(Error(t('pathInvalid')),{code:'INVALID_PATH'}));}return t('saved');
});
setupHandler('verify',async()=>{
  const included=S.bundled(root);
  if(!included)throw Error('The scientific bundle is missing. Reinstall the complete desktop package.');
  return modelAssets.verifyAssets({files:S.scienceFiles,included});
});
const helpLinks={git:'https://git-scm.com/download/win',qe:'https://learn.microsoft.com/en-us/windows/wsl/install'};
setupHandler('link',key=>{if(!Object.hasOwn(helpLinks,key))throw Error('Unknown link');return shell.openExternal(helpLinks[key]);});
setupHandler('folder',()=>shell.openPath(profile));
setupHandler('continue',()=>{mainWindow.show();mainWindow.focus();});
setupHandler('onboarding',({action,step}={})=>{
  if(action==='step')return onboarding.step(step);
  if(action==='defer'){const result=onboarding.defer();setupWindow.hide();mainWindow.show();mainWindow.focus();return result;}
  if(action==='complete'){const result=onboarding.complete();setupWindow.hide();mainWindow.show();mainWindow.focus();return result;}
  throw Error('Invalid onboarding action');
});
setupHandler('connection',options=>{const section=['context','web'].includes(options?.section)?options.section:'connection';const service=['local','api'].includes(options?.service)?options.service:undefined;if(setupGuide){onboarding.step(2);onboarding.defer();}setupWindow.hide();mainWindow.show();mainWindow.focus();mainWindow.webContents.send('desktop:open-connection',{section,service,onboarding:setupGuide});});
setupHandler('update-status',()=>updates().status());
setupHandler('update-check',()=>updates().check());
setupHandler('update-download',()=>updates().download());
setupHandler('update-cancel',()=>updates().cancel());
setupHandler('update-select',version=>{if(typeof version!=='string'||version.length>100||!(version==='bundled'||updates().status().installed.some(item=>item.version===version)))throw Error('Invalid model version');return updates().select(version);});
setupHandler('relax-update-status',()=>relaxUpdates().status());
setupHandler('relax-update-check',()=>relaxUpdates().check());
setupHandler('relax-update-download',()=>relaxUpdates().download());
setupHandler('relax-update-cancel',()=>relaxUpdates().cancel());
setupHandler('relax-update-select',version=>{if(typeof version!=='string'||version.length>100||!(version==='bundled'||relaxUpdates().status().installed.some(item=>item.version===version)))throw Error('Invalid model version');return relaxUpdates().select(version);});
setupHandler('relax-update-import',async()=>{
  if(relaxUpdates().status().running)throw Object.assign(Error('Model operation in progress'),{code:'BUSY'});
  const chosen=await dialog.showOpenDialog(setupWindow,{title:t('relaxImport'),properties:['openDirectory']});if(chosen.canceled)return relaxUpdates().status();
  const bundle=require('./relax-model-updates.cjs').inspectPackage(chosen.filePaths[0]);
  const choice=await dialog.showMessageBox(setupWindow,{type:'question',title:t('relaxTrustTitle'),message:bundle.release.label,detail:t('relaxTrustDetail',{fingerprint:bundle.fingerprint}),buttons:[t('relaxTrustCancel'),t('relaxTrustImport')],defaultId:0,cancelId:0,noLink:true});
  if(choice.response!==1)return relaxUpdates().status();
  return relaxUpdates().importPackage(chosen.filePaths[0],{fingerprint:bundle.fingerprint,manifestSHA256:bundle.manifestSHA256});
});
setupHandler('storage-status',()=>storage.info());
setupHandler('storage-choose',async()=>{
  if(!storage.info().canChange)return storage.info();
  const result=await dialog.showOpenDialog(setupWindow,{title:t('storageChoose'),properties:['openDirectory','createDirectory']});
  if(result.canceled)return storage.info();
  try{return storage.choose(result.filePaths[0]);}catch(error){return {...storage.info(),selectionError:error.code||'INVALID_DESTINATION'};}
});
async function waitStopped(child,timeout=5000){
  if(!child||child.exitCode!==null||child.signalCode!==null)return;
  await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Object.assign(Error('Process did not stop'),{code:'QUIESCE_FAILED'})),timeout);child.once('exit',()=>{clearTimeout(timer);resolve();});});
}
async function quiesceForMigration(){
  qe()?.assertIdleForMigration();
  await modelUpdater?.cancel();await relaxModelUpdater?.cancel();await qeInstaller?.cancel();
  await Promise.all([...setupChildren].map(async child=>{await hardStop(child);await waitStopped(child);}));
  if(backend?.connected)backend.send({type:'shutdown'});
  const result=await Promise.race([backendExit,new Promise(resolve=>setTimeout(()=>resolve(null),25000))]);
  if(!result||result.code!==0){await hardStop(backend);await waitStopped(backend);throw Object.assign(Error('Workspace shutdown was not acknowledged'),{code:'QUIESCE_FAILED'});}
  fs.rmSync(path.join(profile,'desktop-instance.json'),{force:true});
}
setupHandler('storage-migrate',async()=>{
  if(!storage.info().canChange)return storage.info();
  try{qe()?.assertIdleForMigration();}catch(error){return {...storage.info(),migration:{...storage.info().migration,phase:'failed',errorCode:error.code,message:error.message}};}
  aboutWindow?.close();settingsWindow?.close();migrating=true;mainWindow.setEnabled(false);
  try{
    await storage.migrate({quiesce:quiesceForMigration,resume:async()=>{
      // Reopen the same workspace after a failed copy; no geometry is changed.
      if(backend?.exitCode===null){await hardStop(backend);await waitStopped(backend);}
      await startBackend();
    }});
    // The pointer and ready receipt are durable before a replacement process is
    // requested. Quitting here cannot select an incomplete destination.
    app.relaunch();exiting=true;setTimeout(()=>app.exit(0),250);
    return storage.info();
  }catch(error){
    log('Profile migration failed: '+(error.code||'MIGRATION_FAILED'));
    if(storage.info().migration.phase==='restarting'){storage.rollbackActivation();await startBackend();}
    migrating=false;
    if(backend?.exitCode===null&&origin)await mainWindow.loadURL(origin).catch(()=>{});
    return {...storage.info(),migration:{...storage.info().migration,phase:'failed',errorCode:error.code||'MIGRATION_FAILED'}};
  }finally{if(!exiting){migrating=false;mainWindow.setEnabled(true);broadcastStorage(storage.info());}}
});
let lastBackendRestart=0,workspaceLoaded=false;
async function startBackend(){
  const config=path.join(data,'config.json');
  if(!fs.existsSync(config)){const initial=JSON.parse(fs.readFileSync(path.join(root,'agent','perfumer','config.example.json'),'utf8'));initial.ui_language=language;fs.writeFileSync(config,JSON.stringify(initial,null,2),{flag:'wx'});}
  const environment={...S.environment(root,data,S.read(settingsFile),managedDataDir),PERFUMER_DESKTOP_TOKEN:desktopToken};
  backendQEConfig=environment.PERFUMER_QE_CONFIG;
  backend=fork(path.join(root,'agent','perfumer','src','server.mjs'),[],{execPath:process.execPath,cwd:data,
    env:environment,windowsHide:true,stdio:['ignore','pipe','pipe','ipc']});
  backend.stdout.on('data',b=>log(b.toString()));backend.stderr.on('data',b=>log(b.toString()));
  backendExit=new Promise(resolve=>backend.once('exit',(code)=>{
    log('Backend exited: '+code);resolve({code});
    if(closing||migrating)return;
    const recent=Date.now()-lastBackendRestart<120000;
    if(recent||!workspaceLoaded){dialog.showErrorBox(t('stopped'),t('stoppedDetail',{path:logFile}));app.quit();return;}
    // Start the service again and reload the workspace; the interrupted run is marked as such in its conversation.
    lastBackendRestart=Date.now();log('Restarting the local service after an unexpected exit.');
    startBackend().then(()=>{if(!closing&&mainWindow&&!mainWindow.isDestroyed()){settingsWindow?.close();return mainWindow.loadURL(origin);}})
      .catch(error=>{log(error.stack||error.message);if(!closing){dialog.showErrorBox(t('stopped'),t('stoppedDetail',{path:logFile}));app.quit();}});
  }));
  const ready=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('Local service startup timed out. See '+logFile)),30000);
    backend.once('error',e=>{clearTimeout(timer);reject(e);});
    backend.once('exit',code=>{clearTimeout(timer);reject(Error('Local service exited during startup: '+code));});
    backend.on('message',m=>{if(m?.type==='ready'){clearTimeout(timer);resolve(m);}});
  });
  origin='http://127.0.0.1:'+ready.port;
  fs.writeFileSync(path.join(profile,'desktop-instance.json'),JSON.stringify({pid:process.pid,backendPid:backend.pid,origin,data,version:app.getVersion()}));
}
async function quit(){
  if(closing||migrating)return;
  closing=true;
  mainWindow?.setTitle(t('stopping'));
  fs.unwatchFile(configFile);
  await modelUpdater?.cancel();
  await relaxModelUpdater?.cancel();
  await qeInstaller?.cancel();
  await Promise.all([...setupChildren].map(hardStop));
  if(backend?.connected)backend.send({type:'shutdown'});
  if(backend){await Promise.race([backendExit,new Promise(r=>setTimeout(r,25000))]);await hardStop(backend);}
  fs.rmSync(path.join(profile,'desktop-instance.json'),{force:true});
  exiting=true;app.quit();
}
if(!app.requestSingleInstanceLock()){app.quit();}else{
  app.on('second-instance',()=>{mainWindow?.restore();mainWindow?.show();mainWindow?.focus();});
  app.on('before-quit',event=>{if(!exiting){event.preventDefault();void quit();}});
  app.on('window-all-closed',()=>{void quit();});
  app.whenReady().then(async()=>{
    session.defaultSession.setPermissionRequestHandler((_wc,_p,callback)=>callback(false));
    session.defaultSession.setPermissionCheckHandler(()=>false);
    session.defaultSession.webRequest.onBeforeRequest((details,callback)=>callback({cancel:migrating&&new URL(details.url).origin===origin}));
    session.defaultSession.webRequest.onBeforeSendHeaders((details,callback)=>{
      if(new URL(details.url).origin===origin)details.requestHeaders['x-perfumer-desktop-token']=desktopToken;
      callback({requestHeaders:details.requestHeaders});
    });
    const workArea=screen.getPrimaryDisplay().workArea,fit=(wanted,available)=>Math.max(480,Math.min(wanted,available));
    mainWindow=new BrowserWindow({width:fit(1440,workArea.width),height:fit(960,workArea.height),minWidth:fit(1024,workArea.width),minHeight:fit(700,workArea.height),title:'Perfumer',backgroundColor:'#fff',frame:false,roundedCorners:true,accentColor:false,
      webPreferences:{preload:path.join(__dirname,'preload.cjs'),sandbox:true,contextIsolation:true,nodeIntegration:false}});
    secure(mainWindow,allowedMainURL);
    mainWindow.on('close',event=>{if(!exiting){event.preventDefault();void quit();}});
    mainWindow.webContents.on('page-title-updated',(event,title)=>{
      event.preventDefault();
      const current=mainWindow.webContents.getURL();
      mainWindow.setTitle(origin&&current.startsWith(origin+'/')?String(title||'Perfumer').replace(/[\x00-\x1f]/g,' ').slice(0,240):'Perfumer');
    });
    if(!fs.existsSync(configFile))language=app.getLocale().toLowerCase().startsWith('zh')?'zh':'en';
    buildMenu();
    fs.watchFile(configFile,{interval:500,persistent:false},()=>{try{const value=JSON.parse(fs.readFileSync(configFile,'utf8')).ui_language;if(['en','zh'].includes(value)&&value!==language)broadcastLanguage(value);}catch{}});
    mainWindow.setMenuBarVisibility(false);
    await mainWindow.loadURL(welcomeURL);
    log('Startup window visible after '+(Date.now()-launchStarted)+' ms');
    if(closing)return;
    await startBackend();
    if(closing)return;
    await mainWindow.loadURL(origin);workspaceLoaded=true;
    log('Workspace loaded after '+(Date.now()-launchStarted)+' ms');
    if(onboarding.needsIntroduction()&&!closing)showSetup({onboarding:true});
  }).catch(async error=>{if(closing)return;log(error.stack||error.message);dialog.showErrorBox(t('startFailed'),t('startFailedDetail',{path:logFile}));await quit();});
}
