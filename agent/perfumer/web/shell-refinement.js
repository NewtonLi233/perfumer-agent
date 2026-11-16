/* Shell conveniences: keyboard shortcuts and navigation that mirrors the sidebar. */
(() => {
  const el=id=>document.getElementById(id),desktop=window.perfumerDesktop;
  const startChat=()=>{if(typeof newChat==='function')newChat();else el('btnNew').click();el('inp').focus({preventScroll:true});};
  el('hdrNew').onclick=startChat;
  // Dependencies, runtime checks and model updates live in the desktop Setup window.
  const setup=el('btnSetup');setup.hidden=typeof desktop?.openSetup!=='function';
  setup.onclick=()=>{Promise.resolve(desktop?.openSetup?.({onboarding:false})).catch(()=>{});};
  const blocked=()=>['modal','memoryModal','deleteModal'].some(id=>el(id).style.display==='flex')||el('renameDialog').open||!el('sessionMenu').hidden;
  const typing=node=>node?.isContentEditable||['INPUT','TEXTAREA','SELECT'].includes(node?.tagName);
  document.addEventListener('keydown',event=>{
    if(event.defaultPrevented||event.isComposing||event.altKey||event.shiftKey||blocked())return;
    const command=event.ctrlKey||event.metaKey,key=String(event.key).toLowerCase();
    if(command&&key==='n'){event.preventDefault();startChat();}
    else if(command&&key==='b'){event.preventDefault();el('sbToggle').click();}
    else if(command&&key==='.'){
      event.preventDefault();
      if(document.body.classList.contains('artifacts-on'))closeArtifactsPanel();else if(hasArtifactsNow())openArtifacts();
    }else if(!command&&key==='/'&&!typing(event.target)){event.preventDefault();el('inp').focus({preventScroll:true});}
  });
})();
