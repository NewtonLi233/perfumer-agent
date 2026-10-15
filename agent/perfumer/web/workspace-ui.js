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

  const modal=document.querySelector('#modal');
  let settingsTrigger=null;
  ['btnCfg','btnModelSettings','contextStat'].forEach(id=>document.getElementById(id).addEventListener('click',event=>{
    settingsTrigger=event.currentTarget;
    requestAnimationFrame(()=>document.querySelector('#cfBuiltin').focus());
  }));
  ['cfCancel','cfSave'].forEach(id=>document.getElementById(id).addEventListener('click',()=>{
    if(modal.style.display==='none')settingsTrigger?.focus();
  }));
  modal.addEventListener('click',event=>{
    if(event.target===modal&&!document.querySelector('#cfSave').disabled)document.querySelector('#cfCancel').click();
  });
  modal.addEventListener('keydown',event=>{
    if(event.key==='Escape'&&!document.querySelector('#cfSave').disabled){event.preventDefault();document.querySelector('#cfCancel').click();return;}
    if(event.key!=='Tab')return;
    const focusable=[...modal.querySelectorAll('button,input,select,summary,a[href],[tabindex="0"]')].filter(element=>!element.disabled&&element.getClientRects().length);
    if(!focusable.length)return;
    const first=focusable[0],last=focusable[focusable.length-1];
    if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus();}
    if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus();}
  });

})();
