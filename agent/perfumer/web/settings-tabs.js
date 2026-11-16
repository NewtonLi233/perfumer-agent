/* Categorized settings share one form, so changing tabs never discards edits. */
(() => {
  const body=document.getElementById('settingsBody'),nav=document.createElement('nav');nav.id='settingsTabs';nav.setAttribute('role','tablist');
  body.before(nav);
  const starts=new Map([
    [document.getElementById('settingsConnection'),'connection'],
    [body.querySelector('label[for="cf_context_mode"]'),'context'],
    [document.getElementById('settingsWeb'),'web'],
    [body.querySelector('[data-ui="calculationSettings"]'),'calculation'],
    [document.getElementById('settingsLanguage'),'language'],
    [document.getElementById('settingsDataDisplay'),'data'],
    [document.getElementById('settingsMemory'),'memory'],
    [document.getElementById('settingsArchives'),'archives'],
    [document.getElementById('settingsImport'),'import'],
    [document.getElementById('settingsDependencies'),'dependencies']
  ]);
  const labels={connection:['模型接入','Connection'],context:['会话','Conversation'],web:['搜索','Research'],calculation:['计算','Calculation'],language:['语言','Language'],data:['数据','Data'],
    memory:['记忆与文件','Memory & files'],archives:['已归档会话','Archived conversations'],import:['导入会话','Import conversation'],dependencies:['依赖与模型','Dependencies & models']};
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
  let current='connection';
  function select(id){
    if(!panels.has(id)||document.getElementById('settings-tab-'+id)?.hidden)id='connection';current=id;card?.setAttribute('data-category',id);
    for(const [key,value] of panels){value.hidden=key!==id;const tab=document.getElementById('settings-tab-'+key);tab.setAttribute('aria-selected',String(key===id));tab.tabIndex=key===id?0:-1;}
    body.scrollTop=0;
    window.dispatchEvent(new CustomEvent('perfumer:settings-category',{detail:{category:id}}));
  }
  // Categories sit in a sidebar beside the content, as in Dependencies & models;
  // a narrow dialog stacks them above it (the card carries .settings-compact).
  const card=document.getElementById('settingsCard');
  function orient(){nav.setAttribute('aria-orientation',card?.classList.contains('settings-compact')?'horizontal':'vertical');}
  function refresh(){
    nav.setAttribute('aria-label',ui('设置分类','Settings categories'));orient();
    for(const button of nav.children)button.textContent=ui(...labels[button.dataset.category]);
    // A category whose content does not open with its own section heading shows the category name.
    for(const [id,panel] of panels){panel.dataset.title=ui(...labels[id]);panel.toggleAttribute('data-headless',!panel.firstElementChild?.classList.contains('settings-section'));}
    select(current);
  }
  nav.addEventListener('keydown',event=>{const tabs=[...nav.children],index=tabs.indexOf(document.activeElement);let next;if(['ArrowRight','ArrowDown'].includes(event.key))next=tabs[(index+1)%tabs.length];if(['ArrowLeft','ArrowUp'].includes(event.key))next=tabs[(index+tabs.length-1)%tabs.length];if(event.key==='Home')next=tabs[0];if(event.key==='End')next=tabs.at(-1);if(next){event.preventDefault();next.click();next.focus();}});
  window.PerfumerSettingsTabs={select,refresh,orient};refresh();
})();
