/* Distinguish navigation focus from pointer focus without removing edit focus. */
(() => {
  const root=document.documentElement;
  root.dataset.focusInput='pointer';
  document.addEventListener('pointerdown',()=>{root.dataset.focusInput='pointer';},true);
  document.addEventListener('keydown',event=>{
    const target=event.target,editing=target?.isContentEditable||target?.tagName==='TEXTAREA'||(target?.tagName==='INPUT'&&!['checkbox','radio','button','submit','reset','range','color','file'].includes(target.type));
    if(event.key==='Tab'||(!editing&&['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End','Enter',' '].includes(event.key)))root.dataset.focusInput='keyboard';
  },true);
})();
