const {contextBridge,ipcRenderer}=require('electron');
const subscribe=(channel,callback)=>{if(typeof callback!=='function')throw TypeError('A callback is required');const listener=(_event,value)=>callback(value);ipcRenderer.on(channel,listener);return()=>ipcRenderer.removeListener(channel,listener);};
contextBridge.exposeInMainWorld('perfumerDesktop',{
  getLanguage:()=>ipcRenderer.invoke('desktop:language'),setLanguage:value=>ipcRenderer.invoke('desktop:set-language',value),
  onLanguage:callback=>subscribe('desktop:language',callback),
  aboutInfo:()=>ipcRenderer.invoke('desktop:about-info'),openAbout:()=>ipcRenderer.invoke('desktop:open-about'),
  openSetup:options=>ipcRenderer.invoke('desktop:open-setup',{onboarding:options?.onboarding===true}),
  openSettings:options=>ipcRenderer.invoke('desktop:open-settings',{section:String(options?.section||''),session:options?.session?String(options.session):undefined,service:options?.service==='local'?'local':undefined}),
  settingsChanged:detail=>ipcRenderer.send('desktop:settings-changed',{kind:String(detail?.kind||''),session:detail?.session?String(detail.session):undefined}),
  onSettingsChanged:callback=>subscribe('desktop:settings-changed',callback),onSettingsOpen:callback=>subscribe('desktop:settings-open',callback),
  getDataFolder:()=>ipcRenderer.invoke('desktop:data-folder'),openDataFolder:()=>ipcRenderer.invoke('desktop:open-data-folder'),changeDataFolder:()=>ipcRenderer.invoke('desktop:change-data-folder'),onDataFolder:callback=>subscribe('desktop:data-folder',callback),
  close:()=>ipcRenderer.send('chrome:action','close'),
});
if(location.protocol==='file:'&&location.pathname.endsWith('/setup.html'))contextBridge.exposeInMainWorld('setup',{
  status:()=>ipcRenderer.invoke('setup:status'), browse:key=>ipcRenderer.invoke('setup:browse',key),
  save:config=>ipcRenderer.invoke('setup:save',config),verify:()=>ipcRenderer.invoke('setup:verify'),
  link:key=>ipcRenderer.invoke('setup:link',key),
  folder:()=>ipcRenderer.invoke('setup:folder'),continue:()=>ipcRenderer.invoke('setup:continue'),
  checkRuntime:()=>ipcRenderer.invoke('setup:runtime-check'),materialsDownload:()=>ipcRenderer.invoke('setup:materials-download'),
  qeStatus:()=>ipcRenderer.invoke('setup:qe-status'),qeCheck:()=>ipcRenderer.invoke('setup:qe-check'),qeInstall:()=>ipcRenderer.invoke('setup:qe-install'),
  qeVerify:()=>ipcRenderer.invoke('setup:qe-verify'),qeCancel:()=>ipcRenderer.invoke('setup:qe-cancel'),
  qePrerequisites:()=>ipcRenderer.invoke('setup:qe-prerequisites'),qeUse:()=>ipcRenderer.invoke('setup:qe-use'),
  onboarding:value=>ipcRenderer.invoke('setup:onboarding',value),openConnection:value=>ipcRenderer.invoke('setup:connection',value),
  onMode:callback=>subscribe('desktop:setup-mode',callback),
  storageStatus:()=>ipcRenderer.invoke('setup:storage-status'),chooseStorage:()=>ipcRenderer.invoke('setup:storage-choose'),migrateStorage:()=>ipcRenderer.invoke('setup:storage-migrate'),onStorageOpen:callback=>subscribe('desktop:storage-open',callback),
  modelUpdates:{status:()=>ipcRenderer.invoke('setup:update-status'),check:()=>ipcRenderer.invoke('setup:update-check'),download:()=>ipcRenderer.invoke('setup:update-download'),select:version=>ipcRenderer.invoke('setup:update-select',version),cancel:()=>ipcRenderer.invoke('setup:update-cancel')},
  relaxModelUpdates:{status:()=>ipcRenderer.invoke('setup:relax-update-status'),check:()=>ipcRenderer.invoke('setup:relax-update-check'),download:()=>ipcRenderer.invoke('setup:relax-update-download'),select:version=>ipcRenderer.invoke('setup:relax-update-select',version),cancel:()=>ipcRenderer.invoke('setup:relax-update-cancel'),import:()=>ipcRenderer.invoke('setup:relax-update-import')},
});
let chromeLanguage='en';
const chromeWords={file:['File','文件'],edit:['Edit','编辑'],view:['View','视图'],help:['Help','帮助'],minimize:['Minimize','最小化'],maximize:['Maximize or restore','最大化或还原'],close:['Close window','关闭窗口'],windowControls:['Window controls','窗口控制'],applicationMenu:['Application menu','应用菜单']};
function paintChrome(value){
  chromeLanguage=value==='zh'?'zh':'en';const label=key=>chromeWords[key][chromeLanguage==='zh'?1:0];
  const bar=document.getElementById('desktop-chrome');if(!bar)return;
  bar.setAttribute('aria-label',label('windowControls'));bar.querySelector('nav')?.setAttribute('aria-label',label('applicationMenu'));
  for(const button of bar.querySelectorAll('[data-menu]'))button.textContent=label(button.dataset.menu);
  for(const button of bar.querySelectorAll('[data-action]')){button.title=label(button.dataset.action);button.setAttribute('aria-label',button.title);}
}
ipcRenderer.on('desktop:language',(_event,state)=>{paintChrome(state.language);window.dispatchEvent(new CustomEvent('perfumer:language-sync',{detail:{language:state.language}}));});
ipcRenderer.on('desktop:open-connection',(_event,options)=>window.dispatchEvent(new CustomEvent('perfumer:open-connection',{detail:options})));
window.addEventListener('perfumer:language',event=>{const value=event.detail?.language;if(['en','zh'].includes(value)&&value!==chromeLanguage){paintChrome(value);ipcRenderer.send('desktop:web-language',value);}});
// Window chrome is created in the isolated preload; no general IPC or Node API
// is exposed to chat content. Window controls and menu choices use allowlists.
window.addEventListener('DOMContentLoaded',()=>{
  if(location.protocol==='file:'){
    const root=document.documentElement;root.dataset.desktopFocus='true';root.dataset.focusInput='pointer';
    document.addEventListener('pointerdown',()=>{root.dataset.focusInput='pointer';},true);
    document.addEventListener('keydown',event=>{
      const target=event.target,editing=target?.isContentEditable||target?.tagName==='TEXTAREA'||(target?.tagName==='INPUT'&&!['checkbox','radio','button','submit','reset','range','color','file'].includes(target.type));
      if(event.key==='Tab'||(!editing&&['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End','Enter',' '].includes(event.key)))root.dataset.focusInput='keyboard';
    },true);
  }
  // The frame follows the macOS convention: window controls lead, the title is
  // centred, and the workspace toolbar shares the same 44px row as the controls.
  // The Settings window is the workspace page in its settings view, framed like the other child windows.
  const settingsView=location.protocol.startsWith('http')&&new URLSearchParams(location.search).get('view')==='settings';
  const root=document.documentElement,child=settingsView||(location.protocol==='file:'&&/\/(?:setup|about)\.html$/.test(location.pathname));
  root.dataset.desktopShell=child?'child':location.protocol==='file:'?'launch':'workspace';
  const paintActive=()=>root.toggleAttribute('data-window-inactive',!document.hasFocus());
  window.addEventListener('focus',paintActive);window.addEventListener('blur',paintActive);paintActive();
  const bar=document.createElement('div');bar.id='desktop-chrome';bar.setAttribute('aria-label','Window controls');
  bar.style.opacity='0'; // The frame stylesheet reveals it, so it never appears unstyled.
  const lights=document.createElement('div');lights.className='chrome-lights';
  const icons={close:'<path d="m3.3 3.3 5.4 5.4M8.7 3.3 3.3 8.7"/>',minimize:'<path d="M2.6 6h6.8"/>',maximize:'<path class="solid" d="M3.2 8.8V4.6l4.2 4.2ZM8.8 3.2v4.2L4.6 3.2Z"/>'};
  for(const [action,label]of [['close','Close window'],['minimize','Minimize'],['maximize','Maximize or restore']]){
    const button=document.createElement('button');button.type='button';button.dataset.action=action;button.title=label;button.setAttribute('aria-label',label);button.innerHTML='<svg viewBox="0 0 12 12" aria-hidden="true">'+icons[action]+'</svg>';
    button.addEventListener('click',()=>ipcRenderer.send('chrome:action',action));lights.append(button);
  }
  bar.append(lights);
  const navigation=document.createElement('nav');navigation.className='chrome-menus';navigation.setAttribute('role','menubar');navigation.setAttribute('aria-label','Application menu');
  for(const [key,label]of [['file','File'],['edit','Edit'],['view','View'],['help','Help']]){
    const button=document.createElement('button');button.type='button';button.textContent=label;button.dataset.menu=key;button.setAttribute('role','menuitem');button.setAttribute('aria-haspopup','menu');
    button.addEventListener('click',()=>ipcRenderer.send('chrome:menu',{key,x:button.getBoundingClientRect().left}));
    button.addEventListener('keydown',event=>{const items=[...navigation.children],index=items.indexOf(button);if(['ArrowLeft','ArrowRight'].includes(event.key)){event.preventDefault();items[(index+(event.key==='ArrowLeft'?items.length-1:1))%items.length].focus();}if(event.key==='ArrowDown'){event.preventDefault();button.click();}});
    navigation.append(button);
  }
  if(!child)bar.append(navigation);else bar.classList.add('chrome-child');
  const space=document.createElement('div');space.className='chrome-drag-space';bar.append(space);
  // The centred title mirrors the document title; the workspace shows its
  // conversation title in the toolbar instead, so the stylesheet hides it there.
  const title=document.createElement('div');title.className='chrome-title';title.setAttribute('aria-hidden','true');bar.append(title);
  const paintTitle=()=>{title.textContent=(document.title||'Perfumer').replace(/[\x00-\x1f]/g,' ').slice(0,120);};
  const titleNode=document.querySelector('title');if(titleNode)new MutationObserver(paintTitle).observe(titleNode,{childList:true,characterData:true,subtree:true});paintTitle();
  document.body.prepend(bar);
  // The workspace toolbar starts where the control cluster ends when the sidebar is hidden.
  const paintInset=()=>root.style.setProperty('--chrome-inset',Math.ceil(navigation.isConnected?navigation.getBoundingClientRect().right:lights.getBoundingClientRect().right)+'px');
  new ResizeObserver(paintInset).observe(bar);paintInset();
  ipcRenderer.invoke('desktop:language').then(state=>paintChrome(state.language)).catch(()=>{});
});
