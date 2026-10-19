/* Categorized settings share one form, so changing tabs never discards edits. */
(() => {
  const body=document.getElementById('settingsBody'),nav=document.createElement('nav');nav.id='settingsTabs';nav.setAttribute('role','tablist');
  body.before(nav);
  const starts=new Map([
    [document.getElementById('settingsConnection'),'connection'],
    [body.querySelector('label[for="cf_context_mode"]'),'context'],
    [document.getElementById('settingsWeb'),'web'],
    [body.querySelector('[data-ui="calculationSettings"]'),'calculation'],
    [body.querySelector('[data-ui="appearanceSettings"]').parentElement,'appearance'],
    [document.getElementById('cfDataFolder'),'data']
  ]);
  const labels={connection:['模型接入','Connection'],context:['会话','Conversation'],web:['搜索','Research'],calculation:['计算','Calculation'],appearance:['显示','Appearance'],data:['数据','Data']};
  const panels=new Map();let panel;
  for(const node of [...body.children]){
    if(node.id==='cf_error')continue;
    if(starts.has(node)){
      const id=starts.get(node);panel=document.createElement('section');panel.id='settings-panel-'+id;panel.setAttribute('role','tabpanel');panel.setAttribute('aria-labelledby','settings-tab-'+id);panels.set(id,panel);body.insertBefore(panel,node);
      const button=document.createElement('button');button.type='button';button.id='settings-tab-'+id;button.dataset.category=id;button.setAttribute('role','tab');button.setAttribute('aria-controls',panel.id);button.onclick=()=>select(id);nav.append(button);
    }
    panel?.append(node);
  }
  for(const id of ['settingsContext'])document.getElementById(id).open=true;
  body.querySelector('[data-ui="appearanceSettings"]').parentElement.open=true;
  let current='connection';
  function select(id){
    if(!panels.has(id))id='connection';current=id;
    for(const [key,value] of panels){value.hidden=key!==id;const tab=document.getElementById('settings-tab-'+key);tab.setAttribute('aria-selected',String(key===id));tab.tabIndex=key===id?0:-1;}
    body.scrollTop=0;
  }
  function refresh(){nav.setAttribute('aria-label',ui('设置分类','Settings categories'));for(const button of nav.children)button.textContent=ui(...labels[button.dataset.category]);select(current);}
  nav.addEventListener('keydown',event=>{const tabs=[...nav.children],index=tabs.indexOf(document.activeElement);let next;if(event.key==='ArrowRight')next=tabs[(index+1)%tabs.length];if(event.key==='ArrowLeft')next=tabs[(index+tabs.length-1)%tabs.length];if(event.key==='Home')next=tabs[0];if(event.key==='End')next=tabs.at(-1);if(next){event.preventDefault();next.click();next.focus();}});
  window.PerfumerSettingsTabs={select,refresh};refresh();
})();
