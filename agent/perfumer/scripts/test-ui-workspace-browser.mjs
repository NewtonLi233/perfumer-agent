/** Real browser rendering against an isolated, in-memory HTTP fixture. No model/science calls. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {testOutputRoot} from './test-paths.mjs';
const root=fileURLToPath(new URL('../../../',import.meta.url));
const require=createRequire(path.join(root,'desktop/package.json'));
const {chromium}=require('playwright');
const web=path.join(root,'agent/perfumer/web'),output=path.join(testOutputRoot,'ui-workspace-browser');
fs.mkdirSync(output,{recursive:true});
const config={builtin:false,builtin_supported:false,builtin_available:false,provider:'deepseek',base_url:'https://api.deepseek.com',
  model:'DeepSeek-Flash-long-model-name-for-alignment',ui_language:'en',context_length:131072,context_mode:'auto',max_output_tokens:2048,
  band_smoothing:true,auto_compact:true,memory_enabled:true,ai_steps:100,ai_step_mode:'fixed',api_key_set:false,
  providers:[{id:'custom'},{id:'openai',base_url:'https://api.openai.com/v1',model:'fixture-model',max_tokens_field:'max_completion_tokens'}]};
const requests=[],evidence=[],errors=[];
const fixture=http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://fixture');let body='';for await(const part of req)body+=part;
  if(url.pathname.startsWith('/api/')){
    requests.push({method:req.method,path:url.pathname});let value=[];let status=200;
    if(url.pathname==='/api/config'){if(req.method==='POST')Object.assign(config,JSON.parse(body));value=config;}
    else if(url.pathname==='/api/material-library')value={available:false};
    else if(url.pathname==='/api/sessions'&&req.method==='POST')value={id:'ui-fixture-session'};
    else if(url.pathname.endsWith('/memory'))value={memory:{enabled:true,notes:'Retained user text / 保留用户文本',files:[]},preview:url.searchParams.get('ui_language')==='zh'?'测试记忆摘要':'Fixture memory summary'};
    else if(url.pathname==='/api/connection/test'){status=401;value={code:'LLM_TEST_HTTP_401',raw_error:'untranslated provider detail'};}
    else if(url.pathname==='/api/connection/context')value={context:{mode:'auto',effective_context_length:131072,source:'fallback',metadata_status:'unavailable'}};
    res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));return;
  }
  let relative=url.pathname==='/'?'index.html':url.pathname.startsWith('/web/')?url.pathname.slice(5):'';
  const filename=path.resolve(web,relative);
  if(!relative||!filename.startsWith(web+path.sep)||!fs.existsSync(filename)){res.writeHead(404);res.end();return;}
  res.writeHead(200,{'Content-Type':({'.html':'text/html','.css':'text/css','.js':'text/javascript'})[path.extname(filename)]||'application/octet-stream'});
  fs.createReadStream(filename).pipe(res);
});
await new Promise(resolve=>fixture.listen(0,'127.0.0.1',resolve));
let browser;
const pass=text=>{evidence.push(text);console.log('PASS '+text);};
// Any Chromium-family browser will do: PERFUMER_TEST_BROWSER when set, else Playwright's own Chromium, else the
// installed Google Chrome or Microsoft Edge, which Playwright locates by channel wherever the system put them.
async function launchBrowser(){
  const explicit=process.env.PERFUMER_TEST_BROWSER;
  const attempts=explicit?[{name:explicit,executablePath:explicit}]:[{name:'Playwright Chromium'},{name:'Google Chrome',channel:'chrome'},{name:'Microsoft Edge',channel:'msedge'}];
  const failures=[];
  for(const {name,...options} of attempts){
    try{const launched=await chromium.launch({headless:true,...options});console.log('Browser: '+name+' '+launched.version());return launched;}
    catch(error){failures.push(name+': '+String(error.message).split('\n')[0]);}
  }
  throw Error('No Chromium-family browser could be started. Install Chrome or Edge, run "npx playwright install chromium" in desktop/, or set PERFUMER_TEST_BROWSER to a browser executable.\n'+failures.join('\n'));
}
try{
  browser=await launchBrowser();
  const context=await browser.newContext({viewport:{width:1440,height:1000},deviceScaleFactor:1});
  await context.addInitScript(()=>{
    window.fixtureBridge={languages:[],calls:[]};
    window.addEventListener('perfumer:language',event=>window.fixtureBridge.languages.push(event.detail.language));
    window.perfumerDesktop={openAbout:async()=>window.fixtureBridge.calls.push('about'),openSetup:async args=>window.fixtureBridge.calls.push(args.onboarding?'setup':'invalid'),
      getDataFolder:async()=>({path:'C:/Fixture/<personal>/Profile',canChange:true,migration:{phase:'idle'}}),openDataFolder:async()=>window.fixtureBridge.calls.push('open-folder'),changeDataFolder:async()=>window.fixtureBridge.calls.push('change-folder'),onDataFolder:callback=>{window.fixtureBridge.folderUpdate=callback;return()=>{};}};
  });
  const page=await context.newPage();page.on('pageerror',error=>errors.push(error.message));
  await page.goto(`http://127.0.0.1:${fixture.address().port}`,{waitUntil:'networkidle'});
  await page.waitForFunction(()=>document.documentElement.lang==='en');
  assert.equal(await page.locator('#btnShow,#btnDemo').count(),0);
  assert.equal(await page.locator('#llmStatTxt').textContent(),config.model);
  const modelLayout=await page.locator('#llmStat').evaluate(node=>{
    const name=node.querySelector('#llmStatTxt').getBoundingClientRect(),dot=node.querySelector('.dot').getBoundingClientRect(),arrow=node.querySelector('svg').getBoundingClientRect(),box=node.getBoundingClientRect();
    return {name:name.toJSON(),dot:dot.toJSON(),arrow:arrow.toJSON(),box:box.toJSON(),font:getComputedStyle(document.body).fontSize};
  });
  assert(modelLayout.name.right<=modelLayout.arrow.left);assert(Math.abs(modelLayout.dot.y+modelLayout.dot.height/2-modelLayout.arrow.y-modelLayout.arrow.height/2)<1);
  assert.equal(modelLayout.font,'16px');pass('Removed both demo entry points; long model name and dropdown align without overflow; base type is 16 px');
  await page.screenshot({path:path.join(output,'home-en.png')});
  // Hold real browser requests to reproduce rapid editing and close/reopen order.
  const pendingConfig=[];
  await page.route('**/api/config',route=>{if(route.request().method()==='GET')pendingConfig.push(route);else return route.continue();});
  const replyConfig=async(index,values={})=>pendingConfig[index].fulfill({status:200,contentType:'application/json',body:JSON.stringify({...config,...values})});
  await page.locator('#llmStat').click();await page.waitForFunction(()=>document.querySelector('#settingsBody').disabled);
  assert.equal(await page.locator('#cf_provider').isDisabled(),true);assert.equal(await page.locator('#cfSave').isDisabled(),true);assert.equal(await page.locator('#cfCancel').isEnabled(),true);
  await page.screenshot({path:path.join(output,'settings-loading-en.png')});
  let selectedWhileBlocked=false;
  const earlyPreset=page.locator('#cf_provider').selectOption('openai').then(()=>{selectedWhileBlocked=true;});
  await page.waitForTimeout(50);assert.equal(selectedWhileBlocked,false,'Real selectOption must wait for disabled fieldset, without weakening preset assertions');
  await replyConfig(0);await earlyPreset;assert.equal(await page.locator('#cf_base').inputValue(),'https://api.openai.com/v1');
  await page.keyboard.press('Escape');await page.waitForFunction(()=>document.querySelector('#modal').style.display==='none');
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('perfumer:open-connection',{detail:{service:'local',section:'context'}})));
  await page.waitForFunction(()=>document.querySelector('#settingsBody').disabled);await page.keyboard.press('Escape');await page.waitForFunction(()=>document.querySelector('#modal').style.display==='none');
  await page.locator('#llmStat').click();await page.waitForFunction(()=>document.querySelector('#settingsBody').disabled);
  for(let attempt=0;pendingConfig.length<3&&attempt<50;attempt++)await page.waitForTimeout(10);assert.equal(pendingConfig.length,3);
  await replyConfig(2,{provider:'openai',base_url:'https://api.openai.com/v1',model:'fresh-model'});await page.waitForFunction(()=>!document.querySelector('#settingsBody').disabled);
  await page.locator('#cf_model').fill('user-edit-preserved');await replyConfig(1,{provider:'deepseek',model:'stale-model',ui_language:'zh'});await page.waitForTimeout(80);
  assert.equal(await page.locator('#cf_provider').inputValue(),'openai');assert.equal(await page.locator('#cf_model').inputValue(),'user-edit-preserved');assert.equal(await page.locator('#cf_base').inputValue(),'https://api.openai.com/v1');assert.equal(await page.evaluate(()=>document.documentElement.lang),'en');
  await page.keyboard.press('Escape');await page.waitForFunction(()=>document.querySelector('#modal').style.display==='none');await page.unroute('**/api/config');
  pass('Delayed settings disable real controls and Save while allowing Escape; rapid presets wait; stale native local-service requests cannot overwrite a reopened edited form');

  await page.locator('#llmStat').click();await page.waitForFunction(()=>document.activeElement.id==='cf_provider');
  assert.equal(await page.locator('#cfBuiltin').isVisible(),false);
  assert(await page.evaluate(()=>document.querySelector('#settingsConnection').getBoundingClientRect().top-document.querySelector('#settingsBody').getBoundingClientRect().top>=16));
  await page.locator('#cfLocalService').click();assert.equal(await page.locator('#cf_provider').inputValue(),'custom');
  assert.equal(await page.locator('#cf_base').inputValue(),'http://127.0.0.1:11434/v1');
  assert.equal(await page.locator('#cf_model').inputValue(),'');assert.equal(await page.evaluate(()=>document.activeElement.id),'cf_model');
  assert(!requests.some(request=>request.path==='/api/runtime'));
  await page.locator('#cf_model').fill('already-installed-model');
  await page.screenshot({path:path.join(output,'connection-en.png')});
  await page.locator('#cfTest').click();
  await page.waitForFunction(()=>document.querySelector('#cf_test_status').textContent.includes('Authentication failed'));
  assert(await page.evaluate(()=>{const item=document.querySelector('#cf_test_status').getBoundingClientRect(),view=document.querySelector('#settingsBody').getBoundingClientRect();return item.top>=view.top+15&&item.bottom<=view.bottom-15;}));
  await page.screenshot({path:path.join(output,'connection-result-en.png')});
  await page.keyboard.press('Escape');await page.waitForFunction(()=>document.activeElement.id==='llmStat');
  await page.locator('#llmStat').click();await page.waitForFunction(()=>document.activeElement.id==='cf_provider');
  await page.locator('#settingsResize').focus();await page.keyboard.press('Tab');assert.equal(await page.evaluate(()=>document.activeElement.id),'settingsTitle');
  await page.keyboard.press('Shift+Tab');assert.equal(await page.evaluate(()=>document.activeElement.id),'settingsResize');
  await page.keyboard.press('Escape');await page.waitForFunction(()=>document.activeElement.id==='llmStat');
  assert.equal(await page.locator('#modal').isVisible(),false);pass('Local existing-service preset, localized connection error, settings focus trap and Escape restore work');
  await page.locator('#btnModelSettings').click();await page.waitForFunction(()=>document.activeElement.id==='cf_provider');
  await page.locator('#settings-tab-language').click();await page.locator('#cf_ui_language').selectOption('zh');
  assert.equal(await page.locator('#settingsTitle').textContent(),'设置');assert.equal(await page.locator('#cfClose').getAttribute('aria-label'),'关闭');
  assert.equal(await page.locator('#cfLocalService').textContent(),'已有本机服务');
  await page.locator('#cfClose').click();await page.waitForFunction(()=>document.documentElement.lang==='en');
  assert.deepEqual(await page.evaluate(()=>window.fixtureBridge.languages.slice(-2)),['zh','en']);
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('perfumer:language-sync',{detail:{language:'zh'}})));
  assert.equal(await page.locator('#cf_ui_language').inputValue(),'zh');
  assert.equal(await page.evaluate(()=>currentConfig.ui_language),'zh');
  // A desktop language sync has already persisted config at the service.
  config.ui_language='zh';
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('perfumer:open-connection',{detail:{section:'context',onboarding:true}})));
  await page.waitForFunction(()=>document.activeElement.id==='cf_context_mode');
  assert.equal(await page.locator('#settingsContext').evaluate(node=>node.open),true);
  // Settings is divided into categories; About and First-time setup sit in Data, shown only with a desktop bridge.
  await page.locator('#settings-tab-data').click();assert.equal(await page.locator('#desktopSettings').isVisible(),true);
  await page.locator('#cfAbout').click();await page.locator('#cfOnboarding').click();
  assert.deepEqual(await page.evaluate(()=>window.fixtureBridge.calls),['about','setup']);
  await page.locator('#cfSave').click();await page.waitForFunction(()=>document.querySelector('#modal').style.display==='none');
  pass('Language preview/cancel/sync, onboarding context focus, About/setup safe bridge and asynchronous Save close work');
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('perfumer:open-connection',{detail:{section:'connection',service:'local',onboarding:true}})));
  await page.waitForFunction(()=>document.activeElement.id==='cf_model');
  assert.equal(await page.locator('#cf_base').inputValue(),'http://127.0.0.1:11434/v1');await page.keyboard.press('Escape');
  await page.waitForFunction(()=>document.querySelector('#modal').style.display==='none');
  // Since 1.5.4 Memory & files is a category of Settings rather than a dialog opened from the sidebar footer.
  assert.equal(await page.locator('#btnMemory').isVisible(),false);
  const openMemoryCategory=async()=>{await page.locator('#btnCfg').click();await page.waitForFunction(()=>document.activeElement.id==='cf_provider');await page.locator('#settings-tab-memory').click();};
  await openMemoryCategory();assert.equal(await page.locator('#settings-tab-memory').innerText(),'记忆与文件');
  assert.equal(await page.locator('#settingsMemoryEmpty').textContent(),'打开一个会话后，这里显示它的记忆与文件。');assert.equal(await page.locator('#memoryNotes').isVisible(),false);
  await page.keyboard.press('Escape');await page.waitForFunction(()=>document.activeElement.id==='btnCfg');
  // With the fixture's conversation selected, the category loads that conversation's memory in the interface language.
  await page.evaluate(()=>{curSession='ui-fixture-session';});
  await openMemoryCategory();await page.waitForFunction(()=>!document.querySelector('#memoryNotes').disabled);
  assert.equal(await page.locator('#memoryNotes').inputValue(),'Retained user text / 保留用户文本');assert.equal(await page.locator('#memoryPreview').textContent(),'测试记忆摘要');
  assert.equal(await page.locator('#memoryModal').isVisible(),false);
  // The textarea and the search take part in the Settings focus trap.
  const focusedInSettings=()=>page.evaluate(()=>document.querySelector('#modal').contains(document.activeElement)&&document.activeElement.id);
  await page.locator('#memoryNotes').focus();await page.keyboard.press('Shift+Tab');assert.ok(await focusedInSettings());
  await page.keyboard.press('Tab');assert.equal(await focusedInSettings(),'memoryNotes');
  await page.locator('#memoryQuery').focus();await page.keyboard.press('Tab');assert.equal(await focusedInSettings(),'memorySearch');
  await page.screenshot({path:path.join(output,'memory-zh.png')});
  await page.keyboard.press('Escape');await page.waitForFunction(()=>document.activeElement.id==='btnCfg');
  assert.equal(await page.locator('#main').evaluate(node=>node.inert),false);pass('Memory & files Settings category: empty hint without a conversation, localized memory with one, textarea-inclusive focus trap, Escape and focus restoration work');
  const workspaceGeometry=()=>page.evaluate(()=>({scroll:[scrollX,scrollY,document.body.scrollLeft,document.body.scrollTop],main:document.querySelector('#main').getBoundingClientRect().toJSON()}));
  const beforeDialogs=await workspaceGeometry();
  await page.evaluate(()=>requestPermanentDelete({id:'fixture-never-deleted',title:'Fixture delete dialog'},document.querySelector('#btnNew')));
  await page.waitForFunction(()=>document.activeElement.id==='deleteCancel');await page.keyboard.press('Tab');assert.equal(await page.evaluate(()=>document.activeElement.id),'deleteConfirm');
  await page.keyboard.press('Tab');assert.equal(await page.evaluate(()=>document.activeElement.id),'deleteDismiss');await page.keyboard.press('Escape');
  await page.waitForFunction(()=>document.querySelector('#deleteModal').style.display==='none'&&document.activeElement.id==='btnNew');
  assert.deepEqual(await workspaceGeometry(),beforeDialogs);assert(!requests.some(request=>request.method==='DELETE'));

  for(let repeat=0;repeat<3;repeat++){
    await page.locator('#btnCfg').click();await page.waitForFunction(()=>document.activeElement.id==='cf_provider');
    await page.locator('#settings-tab-data').click();await page.locator('#cfAbout').click();await page.locator('#cfOnboarding').click();
    await page.locator('#settings-tab-context').click();
    await page.evaluate(()=>{document.querySelector('#settingsContext').open=true;PerfumerDialogs.focusWithin('modal',document.querySelector('#cf_context'));});
    await page.keyboard.press('Escape');await page.waitForFunction(()=>document.querySelector('#modal').style.display==='none');
    assert.deepEqual(await workspaceGeometry(),beforeDialogs,'Opening long settings/native child bridges and closing must not shift the workspace');
  }
  await page.locator('#btnCfg').click();await page.waitForFunction(()=>document.activeElement.id==='cf_provider');
  assert.equal(await page.locator('[data-ui="contextHelp"],[data-ui="bandHelp"]').count(),0);
  // Since 1.6.1 Settings buttons are white with a hairline border and share the corner radius and border of the text fields.
  const testStyle=await page.evaluate(()=>{const button=getComputedStyle(document.getElementById('cfTest')),field=getComputedStyle(document.getElementById('cf_model'));
    return {background:button.backgroundColor,radius:button.borderRadius,border:button.borderTopWidth+' '+button.borderTopStyle+' '+button.borderTopColor,fieldRadius:field.borderRadius,fieldBorder:field.borderTopWidth+' '+field.borderTopStyle+' '+field.borderTopColor};});
  assert.equal(testStyle.background,'rgb(255, 255, 255)');assert.equal(testStyle.radius,testStyle.fieldRadius);assert.equal(testStyle.border,testStyle.fieldBorder);assert.match(testStyle.border,/^1px solid /);
  assert.equal(await page.locator('#cfDataPath').textContent(),'C:/Fixture/<personal>/Profile');
  await page.locator('#settings-tab-data').click();await page.locator('#cfOpenDataFolder').click();await page.locator('#cfChangeDataFolder').click();
  assert.deepEqual(await page.evaluate(()=>window.fixtureBridge.calls.slice(-2)),['open-folder','change-folder']);
  await page.evaluate(()=>window.fixtureBridge.folderUpdate({path:'C:/Fixture/Override',canChange:false,reason:'EXPLICIT_PROFILE_OVERRIDE'}));
  assert.equal(await page.locator('#cfChangeDataFolder').isDisabled(),true);assert((await page.locator('#cfDataFolderStatus').textContent()).includes('外部启动'));
  await page.locator('#settings-tab-connection').click();await page.evaluate(()=>PerfumerDialogs.focusWithin('modal',document.querySelector('#cf_provider')));
  let bounds=await page.locator('#settingsCard').boundingBox();
  const title=await page.locator('#settingsTitle').boundingBox();await page.mouse.move(title.x+30,title.y+12);await page.mouse.down();await page.mouse.move(title.x+150,title.y+70,{steps:8});await page.mouse.up();
  const moved=await page.locator('#settingsCard').boundingBox();assert(moved.x>bounds.x+90);assert(moved.y>bounds.y+30);
  await page.locator('#settingsTitle').focus();await page.keyboard.press('ArrowLeft');assert((await page.locator('#settingsCard').boundingBox()).x<moved.x);
  await page.keyboard.press('Home');bounds=await page.locator('#settingsCard').boundingBox();
  await page.locator('#settingsResize').focus();await page.keyboard.press('ArrowLeft');await page.keyboard.press('ArrowUp');
  let changed=await page.locator('#settingsCard').boundingBox();assert(changed.width<bounds.width&&changed.height<bounds.height);
  const handle=await page.locator('#settingsResize').boundingBox();await page.mouse.move(handle.x+14,handle.y+14);await page.mouse.down();await page.mouse.move(handle.x-80,handle.y-100,{steps:8});await page.mouse.up();
  changed=await page.locator('#settingsCard').boundingBox();assert(changed.width<bounds.width-60&&changed.height<bounds.height-60);
  await page.screenshot({path:path.join(output,'settings-moved-resized-zh.png')});
  await page.setViewportSize({width:620,height:620});await page.waitForTimeout(100);changed=await page.locator('#settingsCard').boundingBox();
  assert(changed.x>=0&&changed.y>=0&&changed.x+changed.width<=620&&changed.y+changed.height<=620);
  await page.keyboard.press('Escape');await page.setViewportSize({width:1440,height:1000});
  await page.locator('#btnCfg').click();await page.locator('#settingsTitle').focus();await page.keyboard.press('Home');await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(()=>scrollX+scrollY+document.body.scrollTop+document.body.scrollLeft),0);
  pass('Settings pointer/keyboard move and resize clamp to viewport; long dialogs and native child bridges preserve workspace position; safe data-folder APIs and the Test button styled like the fields work');
  const archived=JSON.parse(fs.readFileSync(path.join(root,'agent/perfumer/examples/GeSi.showcase.json'),'utf8'));
  const band=archived.events.find(event=>event.name==='predict_band_structure'&&event.type==='tool_result').result;
  const structure=JSON.parse(fs.readFileSync(path.join(root,'agent/perfumer/examples/GeSi.json'),'utf8'));
  const originalBand=JSON.stringify(band.eigenvalues_ev);
  await page.evaluate(({band,structure})=>{
    band.model_version='pooled_point_lr1e4_final';band.model_provenance={checkpoint:{path:'models/pooled_point_lr1e4_final.pth',sha256:'fixture-checksum'}};
    const record=resultStore.add({name:'predict_band_structure',call_id:'workspace-band',result:{...band,input_structure:structure}});selectResult(record.id);
    // Since 1.4.5 progress belongs to an open tool step of the run process (a notice without one is not drawn).
    addToolStep('predict_band_structure','',{},'workspace-band',{type:'tool_call',timestamp:Date.now()});addProgress('Preparing real QE',{call_id:'workspace-band'});
  },{band,structure});
  await page.waitForFunction(()=>document.querySelector('#hslabels')?.children.length>0);
  await page.waitForTimeout(500);
  const chart=await page.evaluate(()=>{
    const wrapper=document.querySelector('#bandswrap').getBoundingClientRect(),labels=[...document.querySelector('#hslabels').children].map(node=>({name:node.textContent,rect:node.getBoundingClientRect().toJSON(),font:getComputedStyle(node).fontSize,color:getComputedStyle(node).color}));
    // The labels use the interface's ink colour (--ink, #1d1d1f since the 1.5.4 refresh).
    const probe=document.createElement('span');probe.style.color='var(--ink)';document.body.append(probe);const ink=getComputedStyle(probe).color;probe.remove();
    return {wrapper:wrapper.toJSON(),labels,ink,axis:_bandChart.getOption().grid[0],raw:JSON.stringify(lastBand.eigenvalues_ev)};
  });
  assert.equal(chart.raw,originalBand);
  assert.ok(chart.ink.match(/\d+/g).slice(0,3).every(channel=>Number(channel)<64),'Symmetry labels must stay dark: '+chart.ink);
  for(const label of chart.labels){assert.equal(label.font,'18px');assert.equal(label.color,chart.ink);assert(label.rect.bottom<=chart.wrapper.bottom);assert(label.rect.y>=chart.wrapper.bottom-chart.axis.bottom+10);}
  assert.equal(await page.locator('#bandProvenanceData').innerText().then(text=>text.includes('pooled_point')),false);
  assert.equal(await page.locator('.msg.tool .tool-symbol svg').count(),1);
  assert.equal(await page.locator('.msg.tool .log-lines .status').getAttribute('data-progress'),'Preparing real QE');
  await page.screenshot({path:path.join(output,'bands-zh.png')});
  pass('Real archived band fixture retains every energy; larger dark symmetry labels stay inside chart and below the axis; branded provenance and SVG run log');
  const divider=page.locator('#resultsDivider');let splitBox=await divider.boundingBox(),chatWidth=await page.locator('#chatcol').evaluate(n=>n.clientWidth);
  await page.mouse.move(splitBox.x+4,splitBox.y+100);await page.mouse.down();await page.mouse.move(splitBox.x+104,splitBox.y+100,{steps:10});await page.mouse.up();
  assert(await page.locator('#chatcol').evaluate(n=>n.clientWidth)>chatWidth+70);
  await divider.focus();await page.keyboard.press('Home');await page.waitForTimeout(230);assert.equal(await page.locator('#chatcol').evaluate(n=>n.clientWidth),260);
  await page.keyboard.press('End');await page.waitForTimeout(230);assert(await page.locator('#rescol').evaluate(n=>n.clientWidth)>=319);
  assert(await page.evaluate(()=>Math.abs(_bandChart.getWidth()-document.querySelector('#bandchart').clientWidth)<2));
  await divider.dblclick();await page.waitForTimeout(230);
  const dense={...band,kpath_x:[0,...Array.from({length:12},(_,i)=>.49+i*.0002),1],highsym_labels:{Gamma:[0],M:[13],X:[6],U:[6]},segment_breaks:[6]};
  dense.kpath_x.forEach((_,i)=>{if(i>0&&i<13)dense.highsym_labels[i===5?'Long symmetry label ₁₂₃ Γ point':'K_'+i]=[i];});
  dense.eigenvalues_ev=[dense.kpath_x.map((_,i)=>[i*.02,1+i*.03])];delete dense.raw_eigenvalues_ev;dense.smoothed=false;
  const denseBefore=JSON.stringify(dense);
  await page.evaluate(value=>{lastBand=value;drawBand(value);},dense);await page.waitForTimeout(200);
  for(const width of [1440,1000,680]){
    await page.setViewportSize({width,height:1000});await page.waitForTimeout(250);
    if(width===1000){await divider.focus();await page.keyboard.press('End');await page.waitForTimeout(100);}
    const labels=await page.locator('#hslabels').evaluate(node=>[...node.children].map(item=>({text:item.textContent,...item.getBoundingClientRect().toJSON()})));
    assert(labels.some(label=>label.text.includes('X | U')));
    for(let i=0;i<labels.length;i++)for(const other of labels.slice(i+1)){const a=labels[i];assert(!(a.x<other.right&&other.x<a.right&&a.y<other.bottom&&other.y<a.bottom),'Dense symmetry labels overlap');}
    assert.equal(await page.evaluate(()=>JSON.stringify(lastBand)),denseBefore);
    const wrapper=await page.locator('#bandswrap').boundingBox();assert(labels.every(label=>label.x>=wrapper.x&&label.right<=wrapper.x+wrapper.width&&label.bottom<=wrapper.y+wrapper.height));
  }
  await page.setViewportSize({width:1000,height:1000});await page.waitForTimeout(250);
  await page.locator('#hslabels').screenshot({path:path.join(output,'bands-dense-labels-minimum.png')});
  await page.screenshot({path:path.join(output,'bands-dense-discontinuous.png')});
  const closeLabels={...dense,kpath_x:[0,.49,.5,.505,.507,1],highsym_labels:{Gamma:[0,2,5],M:[1],K:[3],X:[4]},segment_breaks:[3],eigenvalues_ev:[[[0,1],[.1,1.1],[.2,1.2],[.15,1.25],[.1,1.3],[0,1.4]]]};
  await page.setViewportSize({width:1440,height:1000});await divider.dblclick();
  await page.evaluate(value=>{lastBand=value;drawBand(value);},closeLabels);await page.waitForTimeout(250);
  await page.screenshot({path:path.join(output,'bands-close-gamma-m-k.png')});

  await page.setViewportSize({width:1440,height:1000});await page.evaluate(value=>{lastBand=value;drawBand(value);},band);await page.waitForTimeout(250);
  pass('Results drag/keyboard bounds relayout charts; dense/long/shared-coordinate symmetry labels do not overlap or change raw scientific records');
  await page.setViewportSize({width:1040,height:1000});await page.waitForTimeout(500);
  const compactLabels=await page.locator('#hslabels').evaluate(node=>[...node.children].map(item=>({name:item.textContent,...item.getBoundingClientRect().toJSON()})));
  for(let index=0;index<compactLabels.length;index++)for(const other of compactLabels.slice(index+1)){
    const label=compactLabels[index];assert(!(label.x<other.right&&other.x<label.right&&label.y<other.bottom&&other.y<label.bottom),`Symmetry labels ${label.name}/${other.name} must not overlap at narrow desktop width`);
  }
  await page.screenshot({path:path.join(output,'bands-compact-zh.png')});
  await page.setViewportSize({width:1440,height:1000});await page.waitForTimeout(400);
  await page.locator('[data-pane="p-struct"]').click();await page.waitForTimeout(200);
  const viewport=await page.locator('#struct3d').boundingBox();assert(viewport.height>=600);assert(viewport.width>=600);
  await page.screenshot({path:path.join(output,'crystal-zh.png')});
  await page.setViewportSize({width:680,height:960});await page.evaluate(()=>setSidebarVisible(false));await page.waitForTimeout(400);
  await page.locator('[data-pane="p-struct"]').click();await page.locator('#struct3d').scrollIntoViewIfNeeded();
  const narrow=await page.locator('#struct3d').boundingBox();assert(narrow.width<=680&&narrow.width>500);assert(narrow.height>=390);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth),false);
  await page.screenshot({path:path.join(output,'crystal-narrow.png')});
  await page.locator('#panelClose').focus();await page.keyboard.press('Escape');assert.equal(await page.locator('#panelReopen').isVisible(),true);
  pass('Large desktop crystal viewport and stacked narrow results fit without horizontal page overflow; Escape closes focused Results');
  // Raw scientific records remain original; only the public presentation of model identity changes.
  await page.evaluate(()=>{lastBand.model_version='Perfumer-band model v1.1';drawBand(lastBand);});
  assert((await page.locator('#bandProvenanceData').textContent()).includes('Perfumer-band model v1.1'));
  const persisted=await page.evaluate(()=>JSON.parse(localStorage.getItem('perfumer.settings.bounds')));
  await page.reload({waitUntil:'networkidle'});await page.locator('#btnModelSettings').click();await page.waitForFunction(()=>document.activeElement.id==='cf_provider');
  const restored=await page.locator('#settingsCard').boundingBox();assert(Math.abs(restored.width-persisted.width)<1&&Math.abs(restored.x-persisted.x)<1);
  await page.keyboard.press('Escape');await page.waitForFunction(()=>document.querySelector('#modal').style.display==='none');
  assert.equal(await page.evaluate(()=>scrollX+scrollY+document.body.scrollTop+document.body.scrollLeft),0);
  pass('Stored dialog bounds survive reload inside the viewport; all three dialogs restore focus without scrolling the document');
  // A plain browser has no desktop bridge: Settings stays an in-page dialog without its desktop-only parts.
  const plain=await browser.newPage({viewport:{width:1440,height:1000},deviceScaleFactor:1});plain.on('pageerror',error=>errors.push(error.message));
  await plain.goto(`http://127.0.0.1:${fixture.address().port}`,{waitUntil:'networkidle'});
  await plain.locator('#btnCfg').click();await plain.waitForFunction(()=>document.activeElement.id==='cf_provider');
  assert.equal(await plain.locator('#settings-tab-dependencies').isVisible(),false);
  await plain.locator('#settings-tab-data').click();assert.equal(await plain.locator('#cf_band_smoothing').isVisible(),true);
  assert.equal(await plain.locator('#desktopSettings').isVisible(),false);assert.equal(await plain.locator('#cfAbout').isVisible(),false);
  await plain.close();pass('Without the desktop bridge Settings hides About, First-time setup and Dependencies & models');
  assert.deepEqual(errors,[]);assert(!requests.some(request=>['/api/chat','/api/demo'].includes(request.path)));
  fs.writeFileSync(path.join(output,'report.json'),JSON.stringify({ok:true,evidence,errors,modelLayout,chart,narrow,requests,fixtureOnly:true},null,2));
}finally{await browser?.close();await new Promise(resolve=>fixture.close(resolve));}
