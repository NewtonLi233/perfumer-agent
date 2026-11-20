/* Small accessibility and responsive enhancements for the white workspace. */
(() => {
  const tabs=[...document.querySelectorAll('.atab')];
  document.querySelector('#artabs').setAttribute('role','tablist');
  function syncTabs(){
    tabs.forEach((tab,index)=>{
      const selected=tab.classList.contains('on');
      tab.id=`result-tab-${index}`;
      tab.setAttribute('role','tab');
      tab.setAttribute('aria-selected',String(selected));
      tab.setAttribute('aria-controls',tab.dataset.pane);
      tab.tabIndex=selected?0:-1;
      const pane=document.getElementById(tab.dataset.pane);
      pane.setAttribute('role','tabpanel');
      pane.setAttribute('aria-labelledby',tab.id);
    });
  }
  tabs.forEach((tab,index)=>{
    tab.addEventListener('click',syncTabs);
    tab.addEventListener('keydown',event=>{
      let destination;
      if(event.key==='ArrowRight')destination=tabs[(index+1)%tabs.length];
      if(event.key==='ArrowLeft')destination=tabs[(index+tabs.length-1)%tabs.length];
      if(event.key==='Home')destination=tabs[0];
      if(event.key==='End')destination=tabs[tabs.length-1];
      if(event.key==='Enter'||event.key===' ')destination=tab;
      if(destination){event.preventDefault();destination.click();destination.focus();}
    });
  });
  syncTabs();

  // In a narrow Results column the tab row does not scroll: the selected tab keeps its text and the others show
  // their icons, each with its name as a tooltip. A still narrower column shows icons only.
  const tabBar=document.querySelector('#artabs');
  function fitTabs(){
    tabs.forEach(tab=>{const name=tab.querySelector('span')?.textContent.trim()||'';tab.title=name;tab.setAttribute('aria-label',name);});
    if(!tabBar.clientWidth)return;
    tabBar.classList.remove('compact','icons');
    if(tabBar.scrollWidth<=tabBar.clientWidth+1)return;
    tabBar.classList.add('compact');
    if(tabBar.scrollWidth>tabBar.clientWidth+1)tabBar.classList.add('icons');
  }
  new ResizeObserver(fitTabs).observe(tabBar);
  window.addEventListener('perfumer:language',fitTabs);
  tabs.forEach(tab=>tab.addEventListener('click',fitTabs));
  fitTabs();

  // Keep asynchronous Save/Load paths and every close mechanism on the same focus lifecycle.
  const triggers=new Map(),opened=new Set(),background=new Map();let backgroundScroll=null;
  const dialogs=['modal','memoryModal','deleteModal'].map(id=>document.getElementById(id));
  function captureScroll(){return [document.documentElement,document.body,...['main','stage','sidebar'].map(id=>document.getElementById(id))].map(node=>({node,left:node.scrollLeft,top:node.scrollTop}));}
  function restoreScroll(snapshot){for(const {node,left,top} of snapshot||[]){node.scrollLeft=left;node.scrollTop=top;}}
  function revealWithin(id,node){
    const scroller=id==='modal'?document.getElementById('settingsBody'):document.getElementById(id)?.querySelector('.card');
    if(!scroller?.contains(node))return;
    // Opening a connection starts at its heading. Only this inner scroller moves.
    if(id==='modal'&&node.id==='cf_provider'){scroller.scrollTop=0;return;}
    if(id==='modal'&&node.id==='cf_web_search'){
      scroller.scrollTop+=document.getElementById('settingsWeb').getBoundingClientRect().top-scroller.getBoundingClientRect().top-16;return;
    }
    const item=node.getBoundingClientRect(),view=scroller.getBoundingClientRect(),label=node.labels?.[0]?.getBoundingClientRect();
    const top=Math.min(item.top,label?.top??item.top),gap=16;
    if(top<view.top+gap)scroller.scrollTop+=top-view.top-gap;
    else if(item.bottom>view.bottom-gap)scroller.scrollTop+=item.bottom-view.bottom+gap;
  }
  function focusWithin(id,node){node?.focus({preventScroll:true});revealWithin(id,node);}
  window.PerfumerDialogs={remember(id,trigger){triggers.set(id,trigger||document.activeElement);if(!opened.size)backgroundScroll=captureScroll();},focusWithin,revealWithin};
  function synchronize(){
    const visible=dialogs.filter(dialog=>dialog.style.display==='flex');let returnTo;
    for(const dialog of dialogs){
      if(visible.includes(dialog)&&!opened.has(dialog.id)){
        if(!opened.size&&!backgroundScroll)backgroundScroll=captureScroll();opened.add(dialog.id);
        if(dialog.id==='modal'){window.PerfumerWorkspace?.clampSettings();void refreshDataFolder();}
        if(dialog.id!=='deleteModal'){
          const first=dialog.querySelector('.dialog-close');first?.focus({preventScroll:true});
        }
      }else if(!visible.includes(dialog)&&opened.delete(dialog.id)){
        returnTo=triggers.get(dialog.id);triggers.delete(dialog.id);
      }
    }
    if(!visible.length&&backgroundScroll){
      const snapshot=backgroundScroll;backgroundScroll=null;restoreScroll(snapshot);
      requestAnimationFrame(()=>{if(!dialogs.some(item=>item.style.display==='flex')){if(returnTo?.isConnected)returnTo.focus({preventScroll:true});restoreScroll(snapshot);}});
    }
    for(const node of [document.getElementById('sidebar'),document.getElementById('main')]){
      if(visible.length){if(!background.has(node))background.set(node,node.inert);node.inert=true;}
      else if(background.has(node)){node.inert=background.get(node);background.delete(node);}
    }
  }
  // Settings draws the list of a drop-down itself. While one is open Escape closes that list, not the dialog.
  const listOpen=()=>{try{return !!document.querySelector('select:open');}catch{return false;}};
  for(const dialog of dialogs){
    new MutationObserver(synchronize).observe(dialog,{attributes:true,attributeFilter:['style']});
    if(dialog.id==='deleteModal')continue; // The destructive dialog also locks Escape while submitting.
    const close=()=>document.getElementById(dialog.id==='modal'?'cfClose':'memoryDismiss').click();
    dialog.addEventListener('click',event=>{if(event.target===dialog)close();});
    dialog.addEventListener('keydown',event=>{
      if(event.key==='Escape'){if(listOpen())return;event.preventDefault();event.stopPropagation();close();return;}
      if(event.key!=='Tab')return;
      const focusable=[...dialog.querySelectorAll('button,input,textarea,select,summary,a[href],[tabindex="0"]')].filter(node=>!node.matches(':disabled')&&!node.closest('[inert]')&&node.getClientRects().length);
      if(!focusable.length){event.preventDefault();return;}
      const first=focusable[0],last=focusable.at(-1);
      if(event.shiftKey&&(document.activeElement===first||!dialog.contains(document.activeElement))){event.preventDefault();focusWithin(dialog.id,last);}
      if(!event.shiftKey&&(document.activeElement===last||!dialog.contains(document.activeElement))){event.preventDefault();focusWithin(dialog.id,first);}
    });
  }
  document.addEventListener('keydown',event=>{
    // Disabling a pending action can leave focus on body. Escape still belongs
    // to the visible dialog; its normal close control preserves submit locks.
    const visible=dialogs.findLast(dialog=>dialog.style.display==='flex');
    if(event.key==='Escape'&&visible){
      if(listOpen())return;
      event.preventDefault();document.getElementById(({modal:'cfClose',memoryModal:'memoryDismiss',deleteModal:'deleteDismiss'})[visible.id]).click();return;
    }
    if(event.key==='Escape'&&!opened.size&&document.getElementById('rescol').contains(document.activeElement)){
      event.preventDefault();document.getElementById('panelClose').click();document.getElementById('panelReopen').focus({preventScroll:true});
    }
  });

  window.addEventListener('perfumer:open-connection',async event=>{
    const section=['context','web'].includes(event.detail?.section)?event.detail.section:'connection';
    if(window.PerfumerSettingsWindow?.open){window.PerfumerSettingsWindow.open(section,{service:event.detail?.service});return;}
    if(document.getElementById('cfCancel').disabled)return;
    const opened=await openSettings(['context','web'].includes(event.detail?.section)?event.detail.section:'connection',document.getElementById('btnCfg'),{service:event.detail?.service});
    if(opened===true&&event.detail?.service==='local'&&document.getElementById('modal').style.display==='flex')document.getElementById('cfLocalService').click();
  });
  window.addEventListener('perfumer:language-sync',event=>{
    const language=event.detail?.language;if(!['en','zh'].includes(language))return;
    languageRevision++;currentConfig.ui_language=language;uiLanguage=language;
    document.getElementById('cf_ui_language').value=language;
    window.PerfumerConnection?.cancelTest();refreshUILanguage();
  });
  const desktop=window.perfumerDesktop;
  let folderState=null,folderPending=false,folderError=false;
  const folderRow=document.getElementById('cfDataFolder'),folderStatus=document.getElementById('cfDataFolderStatus');
  function renderFolder(){
    folderRow.hidden=typeof desktop?.getDataFolder!=='function';if(folderRow.hidden)return;
    document.getElementById('cfDataPath').textContent=folderState?.path||ui('正在读取…','Loading…');
    const migration=folderState?.migration,active=migration?.phase&&!['idle','complete','completed','failed','cancelled'].includes(migration.phase);
    document.getElementById('cfChangeDataFolder').disabled=folderPending||folderState?.canChange!==true||!!active;
    document.getElementById('cfOpenDataFolder').disabled=folderPending||!folderState?.path;
    folderStatus.textContent=folderError?ui('文件夹操作未完成，请重试。','The folder operation did not finish. Please try again.'):
      folderState?.reason==='EXPLICIT_PROFILE_OVERRIDE'?ui('此位置由外部启动参数指定，无法在这里更改。','This location was specified by the launcher and cannot be changed here.'):
      active?ui('正在迁移个人数据…','Moving personal data…')+(Number.isFinite(migration.total)&&migration.total>0?` ${Math.min(100,Math.round((migration.bytes||0)/migration.total*100))}%`:''):
      migration?.errorCode?ui('文件夹操作未完成，请在桌面设置中查看详情。','The folder operation did not finish. See desktop settings for details.'):'';
  }
  async function refreshDataFolder(){
    if(typeof desktop?.getDataFolder!=='function')return;
    try{folderState=await desktop.getDataFolder();folderError=false;renderFolder();}
    catch{folderError=true;renderFolder();}
  }
  for(const [id,method] of [['cfOpenDataFolder','openDataFolder'],['cfChangeDataFolder','changeDataFolder']])document.getElementById(id).onclick=async()=>{
    if(folderPending||typeof desktop?.[method]!=='function')return;folderPending=true;folderError=false;renderFolder();
    try{await desktop[method]();await refreshDataFolder();}
    catch{folderError=true;}
    finally{folderPending=false;renderFolder();}
  };
  desktop?.onDataFolder?.(value=>{folderState=value;folderError=false;renderFolder();});
  window.addEventListener('perfumer:language',renderFolder);renderFolder();
  document.getElementById('desktopSettings').hidden=!(desktop?.openAbout||desktop?.openSetup);
  for(const [id,method,args] of [['cfAbout','openAbout',undefined],['cfOnboarding','openSetup',{onboarding:true}]]){
    const button=document.getElementById(id);button.hidden=typeof desktop?.[method]!=='function';
    button.onclick=async()=>{
      try{await desktop?.[method]?.(args);}
      catch{document.getElementById('cf_error').textContent=ui('暂时无法打开桌面窗口，请重试。','Could not open the desktop window. Please try again.');}
    };
  }

})();
