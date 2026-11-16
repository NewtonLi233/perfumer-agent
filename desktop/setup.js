const element=id=>document.getElementById(id),pending=new Set();
let language='en',state={},lastQE={},lastUpdate={},lastRelaxUpdate={},lastStorage={},qeTimer,updateTimer,relaxUpdateTimer,guide=false,step=1,lastMessage=null,verification=null;
let setupCategory='models';
const setupCategories={models:{labels:['模型与运行','Models and runtime'],sections:['workspace-section','science-section','qe-section','materials-section']},connection:{labels:['模型接入与搜索','Connection and search'],sections:['connection-section','web-section']},updates:{labels:['模型更新','Model updates'],sections:['updates-section','relax-updates-section']},data:{labels:['个人数据','Personal data'],sections:['data-section']},advanced:{labels:['高级','Advanced'],sections:['advanced-section']}};
function paintSetupTabs(){
  const nav=element('setup-tabs');nav.hidden=guide;nav.setAttribute('aria-label',language==='zh'?'设置分类':'Settings categories');nav.replaceChildren();
  for(const [id,category] of Object.entries(setupCategories)){const button=document.createElement('button');button.type='button';button.id='setup-tab-'+id;button.setAttribute('role','tab');button.setAttribute('aria-selected',String(id===setupCategory));button.tabIndex=id===setupCategory?0:-1;button.textContent=category.labels[language==='zh'?0:1];button.onclick=()=>{setupCategory=id;paintGuide();element('setup-content').scrollTop=0;document.getElementById(button.id).focus({preventScroll:true});};nav.append(button);}
  if(!guide)for(const [id,category] of Object.entries(setupCategories))for(const section of category.sections){element(section).hidden=id!==setupCategory;element(section).setAttribute('aria-labelledby','setup-tab-'+id);}
}
element('setup-tabs').addEventListener('keydown',event=>{const tabs=[...element('setup-tabs').children],index=tabs.indexOf(document.activeElement);let next;if(['ArrowRight','ArrowDown'].includes(event.key))next=tabs[(index+1)%tabs.length];if(['ArrowLeft','ArrowUp'].includes(event.key))next=tabs[(index+tabs.length-1)%tabs.length];if(event.key==='Home')next=tabs[0];if(event.key==='End')next=tabs.at(-1);if(next){event.preventDefault();next.click();}});
const t=(key,values)=>PerfumerI18n.t(key,language,values);
function message(key){lastMessage=key;element('output').hidden=!key;element('output').textContent=key?t(key):'';}
function paintLanguage(){
  document.documentElement.lang=language;element('language').value=language;
  for(const node of document.querySelectorAll('[data-i18n]'))node.textContent=t(node.dataset.i18n);
  document.title='Perfumer — '+t(guide?'guide':'setup');element('page-title').textContent=t(guide?'guide':'setup');element('page-subtitle').textContent=t(guide?'guideIntro':'subtitle');
  element('onboarding').querySelector('nav').setAttribute('aria-label',t('guide'));
  for(const input of document.querySelectorAll('.field input'))input.placeholder=t('pathPlaceholder');
  for(const label of document.querySelectorAll('.field label'))label.textContent=t(label.htmlFor);
  for(const button of document.querySelectorAll('.field button'))button.textContent=t('browse');
  for(const check of document.querySelectorAll('[data-check]'))check.textContent=t(check.dataset.check);
  message(lastMessage);paintModels();paintRuntime();paintQE(lastQE);paintUpdates(lastUpdate);paintRelaxUpdates(lastRelaxUpdate);paintGuide();paintStorage(lastStorage);
  element('chat-status').textContent=t(state.chat?.configured?'chatReady':'chatMissing');
  element('materials-status').textContent=t(state.materials?.available?'materialsAvailable':'materialsUnavailable');
  if(verification)paintVerification();
}
async function action(id,fn){
  if(pending.has(id))return;
  const button=element(id);pending.add(id);button.disabled=true;button.setAttribute('aria-busy','true');
  try{await fn();}catch(error){if(id.startsWith('qe-'))paintQE({...lastQE,running:false,state:'failed',message:error?.message||t('operationFailed')});else message('operationFailed');}
  finally{pending.delete(id);button.removeAttribute('aria-busy');button.disabled=false;paintQE(lastQE);paintUpdates(lastUpdate);paintRelaxUpdates(lastRelaxUpdate);paintStorage(lastStorage);}
}
function paintModels(){
  const cards=element('model-cards');cards.replaceChildren();
  for(const model of state.models||[]){const card=document.createElement('div');card.className='model-card';const name=document.createElement('h3');name.textContent=model.name;const status=document.createElement('span');status.className='status';status.textContent=t(model.status);card.append(name,status);cards.append(card);}
}
function paintVerification(){element('output').hidden=false;element('output').textContent=verification.map(item=>item.name+': '+t(item.status)).join('\n');}
function paintRuntime(){element('runtime-status').textContent=t({included:'runtimeIncluded',checking:'runtimeChecking',ready:'runtimeReady',missing:'runtimeMissing',failed:'runtimeFailed'}[state.runtimeState]||'reading');}
function paintQE(value){
  lastQE=value||{};const s=lastQE,busy=s.running||['qe-install','qe-verify','qe-prerequisites','qe-check'].some(id=>pending.has(id)),ready=s.state==='ready';
  const phase={prerequisites:'qePrerequisites','wsl-check':'wslCheck','wsl-elevation':'wslElevation','wsl-install':'wslInstall','wsl-features':'wslFeatures','wsl-verify':'wslVerify','restart-required':'wslRestart','distribution-check':'qeDistributionCheck','distribution-start':'qeDistributionStart',download:'qeDownload',pseudopotentials:'qePseudos',prepare:'qePrepare',import:'qeImport',packages:'qePackages',verify:'qeChecking'};
  const windowsBusy=busy&&String(s.phase||'').startsWith('wsl-');
  const key=busy?(phase[s.phase]||'working'):{prerequisite:'qePrerequisiteHint','restart-required':'wslRestart','wsl-ready':'wslReady',ready:'qeReady',failed:'qeFailed',cancelled:'qeCancelled',interrupted:'qeCancelled',unavailable:'qeUnavailable'}[s.state]||'qeIdle';
  element('qe-status').textContent=t(key);element('qe-duration').hidden=ready||s.state==='unavailable';
  element('qe-section').dataset.state=busy?'working':s.state||'idle';
  element('qe-install').disabled=!!busy||ready||['unavailable','restart-required'].includes(s.state);element('qe-install').textContent=t(['cancelled','interrupted','failed','prerequisite','wsl-ready'].includes(s.state)?'qeResume':'qeInstall');
  element('qe-cancel').hidden=!busy||windowsBusy;element('qe-cancel').disabled=pending.has('qe-cancel');element('qe-verify').hidden=!ready;element('qe-verify').disabled=!!busy;
  element('qe-use').hidden=!ready||s.active||s.restartRequired;element('qe-use').disabled=!!busy||pending.has('qe-use');
  element('qe-prerequisite').hidden=!['prerequisite','restart-required','failed','cancelled','interrupted'].includes(s.state)&&!String(s.phase||'').startsWith('wsl-');
  element('qe-prerequisites').disabled=!!busy||s.state==='restart-required';
  element('qe-check').disabled=!!busy;
  const nextKeys={'restart':'wslRestartNext','restart-windows':'wslRestartNext','retry':'wslRetryNext','install-wsl':'qePrerequisiteHint','continue-qe':'wslReady','resume-qe':'wslReady'};
  const next=s.state==='restart-required'?t('wslRestartNext'):nextKeys[s.nextAction]?t(nextKeys[s.nextAction]):typeof s.nextAction==='string'?s.nextAction:'';
  element('qe-next-action').textContent=next;
  const detail=[s.message,s.error?.details||s.error?.message].filter(v=>typeof v==='string'&&v.trim()).filter((v,i,a)=>a.indexOf(v)===i);
  element('qe-detail').textContent=detail.join('\n');element('qe-detail').hidden=!detail.length;
  element('qe-error-code').textContent=s.error?.code?String(s.error.code):'';
  element('qe-active-note').textContent=s.state==='restart-required'?'':t(windowsBusy?'wslBackground':s.restartRequired?'qeRestart':ready?(s.active?'qeActive':'qeKeep'):'qeBackground');
  const progress=element('qe-progress');progress.hidden=!busy;progress.setAttribute('aria-label',t(key));
  if(busy&&Number.isFinite(s.progress?.percent)&&s.progress.source==='wsl-output'){progress.max=100;progress.value=Math.max(0,Math.min(100,s.progress.percent));element('qe-progress-label').textContent=progress.value+'% · '+t(key);}
  else if(busy&&s.progress?.total){progress.max=s.progress.total;progress.value=s.progress.bytes;element('qe-progress-label').textContent=Math.min(100,Math.floor(100*s.progress.bytes/s.progress.total))+'% · '+s.progress.download+' · '+(s.progress.bytes/1048576).toFixed(1)+' / '+(s.progress.total/1048576).toFixed(1)+' MB';}
  else{progress.removeAttribute('value');element('qe-progress-label').textContent=busy?t('stageProgress',{stage:t(key)}):'';}
  paintGuideSummary();
  if(s.running)watchQE();
}
function watchQE(){if(qeTimer)return;qeTimer=setInterval(async()=>{try{const s=await window.setup.qeStatus();paintQE(s);if(!s.running&&!['qe-install','qe-verify','qe-prerequisites','qe-check'].some(id=>pending.has(id))){clearInterval(qeTimer);qeTimer=null;}}catch{clearInterval(qeTimer);qeTimer=null;message('qeFailed');}},750);}
function modelReleaseLabel(item){
  const version=item?.releaseVersion||(item?.version==='bundled'?'':item?.version);
  const name=item?.label||(version?'':t('updateBundled'));
  return [name,version].filter(Boolean).join(' · ')||t('updateBundled');
}
function installedChoices(s){
  const bundled=[s.current,s.selected,...(s.installed||[])].find(item=>item?.version==='bundled');
  return [{version:'bundled',releaseVersion:bundled?.releaseVersion,label:t('updateBundled')},...(s.installed||[]).filter(item=>item.version!=='bundled')];
}
function paintUpdates(value){
  lastUpdate=value||{};const s=lastUpdate,busy=!!s.running||['update-check','update-download','update-select'].some(id=>pending.has(id));
  element('update-status').textContent=t(!s.enabled?'updateDisabled':{idle:'updateIdle',checking:'updateChecking',available:'updateAvailable','up-to-date':'updateUpToDate',downloading:'updateDownloading',validating:'updateValidating',ready:'updateReady',cancelled:'updateCancelled',failed:'updateFailed'}[s.state]||'updateIdle');
  element('update-current').textContent=t('updateCurrent',{version:modelReleaseLabel(s.current)})+' · '+t('updateSelected',{version:modelReleaseLabel(s.selected)});
  element('update-check').disabled=!s.enabled||busy;element('update-download').hidden=!s.available;element('update-download').disabled=busy;
  element('update-cancel').hidden=!s.running;element('update-cancel').disabled=pending.has('update-cancel');
  const select=element('update-version'),previous=select.value;select.replaceChildren();
  const versions=installedChoices(s);
  for(const item of versions){const option=document.createElement('option');option.value=item.version;option.textContent=modelReleaseLabel(item);select.append(option);}
  select.value=versions.some(item=>item.version===previous)?previous:(s.selected?.version||'bundled');select.disabled=busy;element('update-select').disabled=busy||versions.length<2;
  element('update-restart').hidden=!s.restartRequired;
  const progress=element('update-progress');progress.hidden=!s.progress?.total;progress.setAttribute('aria-label',t('updateDownloading'));
  if(s.progress?.total){progress.max=s.progress.total;progress.value=s.progress.bytes;element('update-progress-label').textContent=Math.floor(100*s.progress.bytes/s.progress.total)+'% · '+s.progress.asset;}else element('update-progress-label').textContent='';
  if(s.running)watchUpdates();
}
function watchUpdates(){if(updateTimer)return;updateTimer=setInterval(async()=>{try{const s=await window.setup.modelUpdates.status();paintUpdates(s);if(!s.running){clearInterval(updateTimer);updateTimer=null;}}catch{clearInterval(updateTimer);updateTimer=null;message('updateFailed');}},750);}
function paintRelaxUpdates(value){
  lastRelaxUpdate=value||{};const s=lastRelaxUpdate,busy=!!s.running||['relax-update-check','relax-update-download','relax-update-select','relax-update-import'].some(id=>pending.has(id));
  element('relax-update-status').textContent=t(s.state==='disabled'?'relaxLocalOnly':{importing:'relaxImporting',idle:'updateIdle',checking:'updateChecking',available:'updateAvailable','up-to-date':'updateUpToDate',downloading:'updateDownloading',validating:'updateValidating',ready:'updateReady',cancelled:'updateCancelled',failed:'updateFailed'}[s.state]||'updateIdle');
  element('relax-update-current').textContent=t('updateCurrent',{version:modelReleaseLabel(s.current)})+' · '+t('updateSelected',{version:modelReleaseLabel(s.selected)});
  element('relax-update-import').disabled=busy;element('relax-update-check').disabled=!s.enabled||busy;element('relax-update-download').hidden=!s.available;element('relax-update-download').disabled=busy;
  element('relax-update-cancel').hidden=!s.running;element('relax-update-cancel').disabled=pending.has('relax-update-cancel');
  const select=element('relax-update-version'),previous=select.value;select.replaceChildren();
  const versions=installedChoices(s);
  for(const item of versions){const option=document.createElement('option');option.value=item.version;option.textContent=modelReleaseLabel(item);select.append(option);}
  select.value=versions.some(item=>item.version===previous)?previous:(s.selected?.version||'bundled');select.disabled=busy;element('relax-update-select').disabled=busy||versions.length<2;
  element('relax-update-restart').hidden=!s.restartRequired;
  const progress=element('relax-update-progress');progress.hidden=!s.progress?.total;progress.setAttribute('aria-label',t('updateDownloading'));
  if(s.progress?.total){progress.max=s.progress.total;progress.value=s.progress.bytes;element('relax-update-progress-label').textContent=Math.floor(100*s.progress.bytes/s.progress.total)+'% · '+s.progress.asset;}else element('relax-update-progress-label').textContent='';
  if(s.running)watchRelaxUpdates();
}
function watchRelaxUpdates(){if(relaxUpdateTimer)return;relaxUpdateTimer=setInterval(async()=>{try{const s=await window.setup.relaxModelUpdates.status();paintRelaxUpdates(s);if(!s.running){clearInterval(relaxUpdateTimer);relaxUpdateTimer=null;}}catch{clearInterval(relaxUpdateTimer);relaxUpdateTimer=null;message('updateFailed');}},750);}
function paintGuide(){
  document.body.classList.toggle('guide',guide);
  element('onboarding').hidden=!guide;element('workspace-section').hidden=guide;
  for(const node of document.querySelectorAll('[data-step]'))node.hidden=guide?Number(node.dataset.step)!==step:node.id==='ready-section';
  for(const id of ['updates-section','relax-updates-section','materials-section','advanced-section','data-section'])element(id).hidden=guide;
  for(let n=1;n<=3;n++){element('step-'+n).setAttribute('aria-current',n===step?'step':'false');}
  element('guide-previous').hidden=step===1;element('guide-next').hidden=step===3;element('guide-finish').hidden=step!==3;
  element('guide-status').textContent=state.onboarding?.status==='completed'?t('completed'):state.onboarding?.status==='deferred'?t('deferred'):'';
  element('guide-next').textContent=t(step===2&&!state.chat?.configured?'guideSkipChat':'next');
  paintGuideSummary();
  paintSetupTabs();
}
function paintGuideSummary(){
  const scienceMissing=state.runtimeState==='missing'||(state.models||[]).some(model=>['missing','hashMismatch'].includes(model.status));
  const summary=element('guide-summary');if(!summary)return;
  summary.replaceChildren();
  for(const [title,description,ready]of [
    ['guideScience',scienceMissing?'guideScienceMissing':'guideScienceReady',!scienceMissing],
    ['guideChat',state.chat?.configured?'guideChatReady':'guideChatNeeded',!!state.chat?.configured],
    ['guideQE',lastQE.state==='ready'?'qeReady':lastQE.state==='restart-required'?'wslRestart':'guideQEOptional',lastQE.state==='ready']
  ]){const row=document.createElement('div');row.className='guide-check';row.dataset.ready=String(ready);const heading=document.createElement('strong');heading.textContent=t(title);const text=document.createElement('span');text.textContent=t(description);row.append(heading,text);summary.append(row);}
  element('guide-current').textContent=t('guideStepCount',{step});
  element('guide-next-action').textContent=t(step===1?(scienceMissing?'guideScienceMissing':'guideNextScience'):step===2?(state.chat?.configured?'guideNextReady':'guideChatNeeded'):'guideReadyNext');
  element('guide-action').textContent=t(step===1?'runtimeCheck':step===2&&!state.chat?.configured?'chatAPI':'openWorkspace');
  element('guide-action').hidden=step===3;
}
function paintStorage(value){
  lastStorage=value||{};const s=lastStorage,m=s.migration||{},busy=['stopping','copying','activating','restarting'].includes(m.phase);
  element('data-path').textContent=s.path||state.profile||'';
  element('storage-dependencies').textContent=s.dependencyPath?t('storageDependencies',{path:s.dependencyPath}):'';
  element('storage-destination').textContent=s.destination?t('storageDestination',{path:s.destination}):'';
  const error=s.selectionError||m.errorCode,keys={DESTINATION_NOT_EMPTY:'storageEmpty',OVERLAPPING_DIRECTORY:'storageOverlap',REPARSE_POINT:'storageReparse',EXPLICIT_PROFILE_OVERRIDE:'storageOverride',INVALID_DESTINATION:'storageInvalid',EACCES:'storageInvalid',EPERM:'storageInvalid',ENOENT:'storageInvalid',QUIESCE_FAILED:'storageQuiesce',WSL_INSTALLER_BUSY:'storageWSLBusy'};
  const key=!s.canChange?'storageOverride':error?(keys[error]||'storageFailed'):{selected:'storageSelected',stopping:'storageStopping',copying:'storageCopying',activating:'storageActivating',restarting:'storageRestarting',failed:'storageFailed'}[m.phase]||(s.recovery?'storageRecovered':null);
  element('storage-status').textContent=key?t(key,{percent:m.total?Math.min(100,Math.floor(m.bytes*100/m.total)):0}):'';
  element('storage-choose').disabled=!s.canChange||busy;element('storage-migrate').hidden=!s.destination||m.phase==='failed';element('storage-migrate').disabled=busy||pending.has('storage-migrate');
  const progress=element('storage-progress');progress.hidden=!busy;if(m.total){progress.max=m.total;progress.value=m.bytes;}else progress.removeAttribute('value');
  document.body.classList.toggle('storage-busy',busy);for(const node of document.querySelectorAll('button,input,select'))if(!node.closest('#data-section')){if(busy){if(!node.disabled)node.dataset.storageEnabled='true';node.disabled=true;}else if(node.dataset.storageEnabled){node.disabled=false;delete node.dataset.storageEnabled;}}
}
async function moveStep(value){step=value;state.onboarding=await window.setup.onboarding({action:'step',step});paintGuide();element('setup-content').scrollTo({top:0,behavior:'smooth'});}
async function loadStatus(){
  const inputs=Object.fromEntries([...document.querySelectorAll('.field input')].map(input=>[input.id,input.value]));
  state=await window.setup.status();language=state.language;guide=state.onboarding.visible;step=state.onboarding.step;
  element('data-path').textContent=state.profile;const fields=element('optional-fields');fields.replaceChildren();
  for(const key of Object.keys(state.fields)){
    const row=document.createElement('div');row.className='field';const label=document.createElement('label');label.htmlFor=key;row.append(label);
    const line=document.createElement('div');line.className='path';const input=document.createElement('input');input.id=key;input.value=inputs[key]??state.config[key]??'';line.append(input);
    const button=document.createElement('button');button.id='browse-'+key;button.onclick=()=>action(button.id,async()=>{const chosen=await window.setup.browse(key);if(chosen)input.value=chosen;});line.append(button);row.append(line);
    const status=document.createElement('div');status.className='status';status.dataset.check=state.checks[key];row.append(status);fields.append(row);
  }
  lastQE=state.qe;lastUpdate=state.updates;lastRelaxUpdate=state.relaxUpdates;lastStorage=state.storage;element('materials-download').disabled=!state.materials.available;element('save').disabled=false;paintLanguage();
}
const config=()=>Object.fromEntries([...document.querySelectorAll('.field input')].map(input=>[input.id,input.value]));
element('language').onchange=()=>action('language',async()=>{await window.perfumerDesktop.setLanguage(element('language').value);});
element('save').onclick=()=>action('save',async()=>{await window.setup.save(config());message('saved');});
element('verify').onclick=()=>action('verify',async()=>{verification=null;message('checkingModels');verification=await window.setup.verify();lastMessage=null;paintVerification();});
element('refresh').onclick=()=>action('refresh',async()=>{state.runtimeState='checking';paintRuntime();const s=await window.setup.checkRuntime();state.runtimeState=s.state;paintRuntime();paintGuideSummary();});
element('continue').onclick=()=>window.setup.continue();element('folder').onclick=()=>action('folder',()=>window.setup.folder());element('git').onclick=()=>action('git',()=>window.setup.link('git'));
element('materials-download').onclick=()=>action('materials-download',()=>window.setup.materialsDownload());
for(const [id,method]of [['qe-install','qeInstall'],['qe-verify','qeVerify'],['qe-cancel','qeCancel']])element(id).onclick=()=>action(id,async()=>{watchQE();paintQE(lastQE);paintQE(await window.setup[method]());});
element('qe-prerequisites').onclick=()=>action('qe-prerequisites',async()=>{watchQE();paintQE({...lastQE,phase:'wsl-elevation'});await window.setup.qePrerequisites();paintQE(await window.setup.qeStatus());});
element('qe-check').onclick=()=>action('qe-check',async()=>{watchQE();paintQE({...lastQE,phase:'wsl-check'});paintQE(await window.setup.qeCheck());});
element('guide-action').onclick=()=>{if(step===1)element('refresh').click();else if(!state.chat?.configured)element('chat-api').click();else window.setup.continue();};
element('qe-guide').onclick=()=>action('qe-guide',()=>window.setup.link('qe'));
element('qe-use').onclick=()=>action('qe-use',async()=>{await window.setup.qeUse();paintQE(await window.setup.qeStatus());element('qe_config').value=lastQE.configPath;message('qeSelected');});
for(const [id,service]of [['chat-local','local'],['chat-api','api']])element(id).onclick=()=>action(id,()=>window.setup.openConnection({section:'connection',service}));
element('web-open').onclick=()=>action('web-open',()=>window.setup.openConnection({section:'web'}));
element('context-open').onclick=()=>action('context-open',()=>window.setup.openConnection({section:'context'}));
element('guide-open').onclick=()=>window.perfumerDesktop.openSetup({onboarding:true});
for(let n=1;n<=3;n++)element('step-'+n).onclick=()=>action('step-'+n,()=>moveStep(n));
element('guide-next').onclick=()=>action('guide-next',()=>moveStep(Math.min(3,step+1)));element('guide-previous').onclick=()=>action('guide-previous',()=>moveStep(Math.max(1,step-1)));
for(const [id,kind]of [['guide-later','defer'],['guide-finish','complete']])element(id).onclick=()=>action(id,async()=>{state.onboarding=await window.setup.onboarding({action:kind});paintGuide();});
for(const [id,method]of [['update-check','check'],['update-download','download'],['update-cancel','cancel']])element(id).onclick=()=>action(id,async()=>{watchUpdates();paintUpdates(lastUpdate);paintRelaxUpdates(lastRelaxUpdate);paintUpdates(await window.setup.modelUpdates[method]());});
element('update-select').onclick=()=>action('update-select',async()=>paintUpdates(await window.setup.modelUpdates.select(element('update-version').value)));
for(const [id,method]of [['relax-update-check','check'],['relax-update-download','download'],['relax-update-cancel','cancel'],['relax-update-import','import']])element(id).onclick=()=>action(id,async()=>{watchRelaxUpdates();paintRelaxUpdates(lastRelaxUpdate);paintRelaxUpdates(await window.setup.relaxModelUpdates[method]());});
element('relax-update-select').onclick=()=>action('relax-update-select',async()=>paintRelaxUpdates(await window.setup.relaxModelUpdates.select(element('relax-update-version').value)));
element('storage-choose').onclick=()=>action('storage-choose',async()=>paintStorage(await window.setup.chooseStorage()));
element('storage-migrate').onclick=()=>action('storage-migrate',async()=>paintStorage(await window.setup.migrateStorage()));
window.perfumerDesktop.onDataFolder(paintStorage);
window.setup.onStorageOpen(()=>{setupCategory='data';paintGuide();element('data-section').scrollIntoView({block:'start'});});
window.perfumerDesktop.onLanguage(s=>{language=s.language;paintLanguage();});
window.setup.onMode(s=>{guide=s.onboarding;loadStatus().catch(()=>message('operationFailed'));});
window.addEventListener('focus',()=>{window.setup.status().then(s=>{state.chat=s.chat;element('chat-status').textContent=t(s.chat.configured?'chatReady':'chatMissing');paintGuide();}).catch(()=>{});});
loadStatus().catch(()=>message('operationFailed'));
window.addEventListener('beforeunload',()=>{clearInterval(qeTimer);clearInterval(updateTimer);clearInterval(relaxUpdateTimer);});
