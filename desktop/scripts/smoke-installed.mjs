import {_electron as electron} from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import http from 'node:http';
import {createHash} from 'node:crypto';
const exe=process.argv[2];if(!exe||!path.isAbsolute(exe))throw Error('Pass an absolute installed Perfumer.exe path.');
const output=path.resolve(process.argv[3]||'test-results'),profile=path.join(output,'Automated Installed Profile With Spaces '+Date.now());
fs.mkdirSync(output,{recursive:true});
const downloadDirectory=path.join(profile,'downloads');fs.mkdirSync(downloadDirectory,{recursive:true});
const env={...process.env,PERFUMER_DESKTOP_DATA_DIR:profile};delete env.ELECTRON_RUN_AS_NODE;
let app,scienceToolResult,version;
const fake=http.createServer(async(req,res)=>{
  if(req.method==='GET'&&req.url==='/v1/models/desktop-test-model'){res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({id:'desktop-test-model',context_window:65536,max_output_tokens:8192}));return;}
  if(req.method!=='POST'||req.url!=='/v1/chat/completions'){res.writeHead(404);res.end();return;}
  let requestBody='';for await(const chunk of req)requestBody+=chunk;
  const body=JSON.parse(requestBody);
  if(!body.stream){res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'OK'},finish_reason:'stop'}]}));return;}
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  const inspect=body.messages.some(message=>message.role==='user'&&String(message.content).includes('Inspect the bundled silicon example'));
  const toolResult=inspect&&body.messages.some(message=>message.role==='tool');
  if(toolResult){const result=body.messages.findLast(message=>message.role==='tool');const content=typeof result.content==='string'?result.content:result.content.filter(item=>item.type==='text').map(item=>item.text).join('');scienceToolResult=JSON.parse(content);}
  const deltas=inspect&&!toolResult?[[{role:'assistant',tool_calls:[{index:0,id:'installed_inspect',type:'function',function:{name:'inspect_structure',arguments:'{"structure_spec":"Si"}'}}]},null],[{},'tool_calls']]:
    [[{role:'assistant',content:toolResult?'Installed scientific tool finished.':'Desktop test reply: the isolated chat connection works.'},null],[{},'stop']];
  for(const [delta,finish]of deltas)
    res.write('data: '+JSON.stringify({id:'desktop-smoke',object:'chat.completion.chunk',created:1,model:'desktop-test-model',choices:[{index:0,delta,finish_reason:finish}]})+'\n\n');
  res.end('data: [DONE]\n\n');
});
await new Promise(r=>fake.listen(0,'127.0.0.1',r));
const evidence=[];
const passed=text=>{evidence.push(text);console.log('PASS '+text);};
async function launch(){
  const started=Date.now();
  app=await electron.launch({executablePath:exe,env,cwd:process.env.SystemRoot||'C:/Windows',timeout:60000});
  version=await app.evaluate(({app})=>app.getVersion());
  assert.equal(version,JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).version,'Packaged version differs from the source release');
  app.on('console',message=>console.log('Electron:',message.text()));
  await app.firstWindow();
  for(let i=0;i<100&&!app.windows().some(p=>p.url().startsWith('http://127.0.0.1:'));i++)await new Promise(r=>setTimeout(r,100));
  const windows=app.windows();const page=windows.find(p=>p.url().startsWith('http://127.0.0.1:'));
  assert.ok(page,'Workspace window exists');await page.waitForLoadState('domcontentloaded');
  evidence.push('Workspace DOM ready after '+(Date.now()-started)+' ms');return page;
}
async function quit(){
  const closed=app.waitForEvent('close',{timeout:35000});
  const page=app.windows().find(p=>p.url().startsWith('http://127.0.0.1:'));
  await page.evaluate(()=>document.querySelector('#desktop-chrome [data-action="close"]').click()).catch(()=>{});await closed;
  assert.equal(fs.existsSync(path.join(profile,'desktop-instance.json')),false);passed('Graceful exit removes instance metadata');
}
try{
  const page=await launch();const origin=new URL(page.url()).origin;
  assert.equal(await page.locator('#resultsDivider[role="separator"]').count(),1);
  assert.equal((await page.evaluate(()=>window.perfumerDesktop.getDataFolder())).canChange,false);
  passed('Current release includes Results resizing and isolated personal-folder settings');
  assert.notEqual(new URL(origin).port,'8301');assert.notEqual(new URL(origin).port,'8262');
  passed('Installed executable starts from unrelated working directory on an ephemeral port');
  const isolation=await page.evaluate(()=>({require:typeof window.require,node:typeof window.process,setup:typeof window.setup}));
  assert.deepEqual(isolation,{require:'undefined',node:'undefined',setup:'undefined'});passed('Main renderer has no Node or setup bridge');
  assert.equal(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().every(window=>window.getAccentColor()===false)),true);
  passed('Windows accent coloring is disabled on the custom white window borders');
  assert.equal((await fetch(origin+'/api/meta')).status,403);passed('Other local HTTP clients cannot access desktop service');
  for(let i=0;i<100&&!app.windows().some(p=>p.url().endsWith('/setup.html'));i++)await new Promise(r=>setTimeout(r,100));
  const introduction=app.windows().find(p=>p.url().endsWith('/setup.html'));
  assert.ok(introduction,'New profiles get the first-launch setup guide');
  await introduction.locator('#guide-later').click();
  assert.equal(JSON.parse(fs.readFileSync(path.join(profile,'desktop-onboarding.json'),'utf8')).status,'deferred');
  passed('New profiles receive a skippable setup guide without blocking workspace startup');
  assert.deepEqual(await page.locator('#desktop-chrome [role="menuitem"]').allTextContents(),['File','Edit','View','Help']);
  assert.equal(await page.locator('#desktop-chrome [data-action="menu"]').count(),0);
  const menuPosition=await page.locator('#desktop-chrome [data-menu="file"]').boundingBox();assert.ok(menuPosition.x<200&&menuPosition.y<44);
  await app.evaluate(({Menu})=>{const menu=Menu.getApplicationMenu().items[0].submenu;globalThis.smokeOriginalPopup=menu.popup;globalThis.smokeMenuPopup=null;menu.popup=function(options){globalThis.smokeMenuPopup={x:options.x,y:options.y};return globalThis.smokeOriginalPopup.call(this,options);};});
  await page.getByRole('menuitem',{name:'File',exact:true}).click();
  const openedMenu=await app.evaluate(()=>globalThis.smokeMenuPopup);assert.ok(openedMenu&&openedMenu.x<200&&openedMenu.y===38);
  await app.evaluate(({Menu})=>{const menu=Menu.getApplicationMenu().items[0].submenu;menu.closePopup();menu.popup=globalThis.smokeOriginalPopup;delete globalThis.smokeOriginalPopup;delete globalThis.smokeMenuPopup;});
  passed('File, Edit, View and Help are visible at the top left without an ellipsis menu');
  await page.evaluate(()=>window.perfumerDesktop.openSetup());
  for(let i=0;i<100&&!app.windows().some(p=>p.url().endsWith('/setup.html'));i++)await new Promise(r=>setTimeout(r,100));
  const setup=app.windows().find(p=>p.url().endsWith('/setup.html'));
  await setup.locator('#setup-tab-models').click();
  await setup.getByRole('button',{name:'Open workspace',exact:true}).waitFor();
  await setup.waitForFunction(()=>Math.round(document.getElementById('desktop-chrome').getBoundingClientRect().height)===44);
  await setup.waitForFunction(()=>!document.getElementById('refresh').disabled,null,{timeout:60000});
  assert.match(await setup.locator('#runtime-status').innerText(),/included/i);
  assert.equal(await setup.locator('#continue').isEnabled(),true);
  assert.equal(await setup.locator('#materials-download').isDisabled(),true);
  assert.equal(await setup.locator('#qe-install').isVisible(),true);
  passed('Dependency status is immediate; starter materials remain disabled before publication');
  await setup.getByRole('button',{name:'Check scientific runtime',exact:true}).click();
  await setup.waitForFunction(()=>document.getElementById('refresh').disabled);
  assert.equal(await setup.locator('#continue').isEnabled(),true);
  await setup.waitForFunction(()=>!document.getElementById('refresh').disabled,null,{timeout:60000});
  assert.match(await setup.locator('#runtime-status').innerText(),/ready|verified/i);
  passed('Scientific import verification runs only on request and keeps Open workspace enabled');
  assert.deepEqual(await setup.locator('.model-card h3').allTextContents(),['Perfumer-band model','Perfumer-relax model']);
  assert.equal(await setup.locator('.field input').count(),3);
  assert.equal(await setup.locator('input#python,input#band_checkpoint,input#relax_model').count(),0);
  await setup.getByRole('button',{name:'Verify included models',exact:true}).click();
  await setup.waitForFunction(()=>['Perfumer-band model: SHA256 verified','Perfumer-relax model: SHA256 verified'].every(text=>document.getElementById('output').textContent.includes(text)),null,{timeout:60000});
  assert.doesNotMatch(await setup.locator('#output').innerText(),/mismatch|missing/i);
  assert.equal((await setup.locator('#output').innerText()).trim().split('\n').length,2,'Only the independent band and relax assets are verified');
  passed('Both included scientific models verify their pinned hashes; embedded Python is ready without path selection');
  await setup.evaluate(()=>window.scrollTo(0,0));
  await setup.screenshot({path:path.join(output,'installed-setup.png')});
  await setup.locator('#setup-tab-connection').click();
  assert.ok((await setup.locator('#connection-section').innerText()).includes('does not download or start chat models'));
  assert.equal(await setup.locator('#workspace-section').isVisible(),false);
  passed('Setup separates included scientific models and optional chat services without repeating Your workspace');
  await setup.locator('#setup-tab-updates').click();
  assert.equal(await setup.locator('#update-check').isDisabled(),true);
  assert.match(await setup.locator('#update-status').innerText(),/No trusted public update source/);
  assert.match(await setup.locator('#update-current').innerText(),/Perfumer-band model · 2\.0\.0/);
  assert.match(await setup.locator('#relax-update-current').innerText(),/Perfumer-relax model · 1\.0\.0/);
  passed('Model update settings expose version selection and accurately show unpublished source');
  await setup.locator('#setup-tab-advanced').click();
  await setup.locator('#advanced-section summary').click();
  await setup.getByRole('button',{name:'Save optional paths',exact:true}).click();
  await setup.locator('#output').filter({hasText:'Saved.'}).waitFor();
  await setup.locator('#setup-tab-models').click();
  await setup.getByRole('button',{name:'Open workspace',exact:true}).click();
  await page.getByRole('button',{name:'Maximize or restore',exact:true}).click();
  assert.equal(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().startsWith('http:')).isMaximized()),true);
  await page.getByRole('button',{name:'Maximize or restore',exact:true}).click();
  await page.getByRole('button',{name:'Minimize',exact:true}).click();
  assert.equal(await app.evaluate(({BrowserWindow})=>{const w=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().startsWith('http:'));const minimized=w.isMinimized();w.restore();return minimized;}),true);
  passed('Custom title bar controls support maximize, restore and minimize');
  await page.screenshot({path:path.join(output,'installed-workspace.png'),fullPage:true});
  const config=await page.evaluate(async()=>await (await fetch('/api/config')).json());assert.equal(config.ui_language,'en');assert.equal(config.builtin,false);assert.equal(config.context_length,131072);assert.equal(config.context_mode,'auto');
  passed('English white workspace loads with bundled scientific components');
  const ui=await page.locator('body').innerText();assert.ok(ui.includes('Perfumer'));assert.ok(!ui.includes('Harness'));
  const green=await page.evaluate(()=>[...document.querySelectorAll('*')].filter(e=>e.getClientRects().length&&!e.closest('#desktop-chrome')).filter(e=>['color','backgroundColor','borderTopColor'].some(k=>{const n=getComputedStyle(e)[k].match(/[\d.]+/g)?.map(Number);return n?.length>=3&&n[1]>n[0]+15&&n[1]>n[2]+10;})).map(e=>e.id||e.className));
  assert.deepEqual(green,[]);passed('Workspace decorative colors contain no green accents');
  await page.getByRole('button',{name:'LLM connection',exact:true}).click();
  // Settings opens in its own window, like Dependencies & models.
  let settings=null;for(let i=0;i<150&&!settings;i++){settings=app.windows().find(p=>p.url().includes('view=settings'))||null;if(!settings)await new Promise(r=>setTimeout(r,100));}
  assert.ok(settings,'Settings opens in its own window');await settings.locator('#modal').waitFor({state:'visible'});
  await settings.waitForFunction(()=>settingsReady&&!settingsLoading);
  for(const [provider,url] of [['openai','https://api.openai.com/v1'],['anthropic','https://api.anthropic.com'],['deepseek','https://api.deepseek.com'],['intern','https://discovery-api.intern-ai.org.cn/v1']]){
    await settings.locator('#cf_provider').selectOption(provider);
    assert.equal(await settings.locator('#cf_base').inputValue(),url);
    assert.ok((await settings.locator('#cf_model').inputValue()).length>0);
    if(provider==='intern')assert.equal(await settings.locator('#cf_model').inputValue(),'Sage-A1.5');
    await settings.locator('#cfTest').click();
    await settings.locator('#cf_test_status').filter({hasText:'Enter an API key'}).waitFor();
  }
  passed('OpenAI, Claude and DeepSeek presets are selectable and require credentials before contacting providers');
  await settings.locator('#cf_provider').selectOption('custom');
  await settings.locator('#cf_base').fill('http://127.0.0.1:'+fake.address().port+'/v1');
  await settings.locator('#cf_model').fill('desktop-test-model');
  await settings.locator('#cfTest').click();
  await settings.locator('#cf_test_status').filter({hasText:/Connected/i}).waitFor();
  assert.equal(await settings.locator('#cf_context_mode').inputValue(),'auto');
  await settings.waitForFunction(()=>document.getElementById('cf_context').value==='65536');
  assert.match(await settings.locator('#cf_context_status').innerText(),/API metadata/);
  passed('Automatic context uses the API-reported 65536-token capacity instead of the 128K default');
  passed('Installed Test connection validates a real HTTP response from the isolated compatible test server');
  await settings.evaluate(()=>document.querySelector('#modal .card').scrollTo(0,0));
  await settings.screenshot({path:path.join(output,'installed-connection.png')});
  await settings.locator('#cfSave').click();
  for(let i=0;i<150&&app.windows().some(p=>p.url().includes('view=settings'));i++)await new Promise(r=>setTimeout(r,100));
  assert.ok(!app.windows().some(p=>p.url().includes('view=settings')),'Saving closes the Settings window');
  assert.equal(await page.evaluate(async()=> (await (await fetch('/api/config')).json()).context_length),65536);
  await page.getByRole('button',{name:'New chat',exact:true}).click();
  await page.locator('#inp').fill('Say hello for this installer test.');await page.locator('#btnSend').click();
  await page.getByText('Desktop test reply: the isolated chat connection works.',{exact:true}).waitFor();
  passed('LLM settings, new conversation and streamed chat work with an isolated fake endpoint');
  await page.locator('#inp').fill('Inspect the bundled silicon example using inspect_structure.');await page.locator('#btnSend').click();
  await page.getByText('Installed scientific tool finished.',{exact:true}).waitFor({timeout:60000});
  assert.equal(scienceToolResult.formula,'Si2');assert.equal(scienceToolResult.n_atoms,2);
  passed('Installed chat tool loop executes the bundled scientific structure worker and returns the Si2 inspection');
  fs.writeFileSync(path.join(output,'ui-buttons.json'),JSON.stringify(await page.getByRole('button').allTextContents(),null,2));
  const upload=await page.evaluate(async()=>{
    const response=await fetch('/api/upload?session=desktop_smoke&name=structure%20sample.json',{method:'POST',body:'{"purpose":"installer smoke test"}'});
    return {status:response.status,body:await response.json()};
  });assert.equal(upload.status,200);passed('Upload and persistent workspace file paths containing spaces work');
  const artifact=await page.evaluate(async()=>{const r=await fetch('/artifacts/desktop_smoke/uploads/structure%20sample.json');return {status:r.status,text:await r.text()};});
  assert.equal(artifact.status,200);assert.match(artifact.text,/installer smoke test/);passed('Uploaded artifact is readable through authenticated renderer');
  await app.evaluate(({session},folder)=>{
    globalThis.smokeDownloads=[];
    session.defaultSession.on('will-download',(_event,item)=>{
      console.log('Smoke download started: '+item.getURL());
      item.setSavePath(folder+'/'+item.getFilename());
      item.once('done',(_event,state)=>globalThis.smokeDownloads.push({state,file:item.getSavePath(),url:item.getURL()}));
    });
  },downloadDirectory);
  await app.evaluate(({BrowserWindow})=>{for(const win of BrowserWindow.getAllWindows())if(win.webContents.getURL().startsWith('http:'))win.webContents.on('will-navigate',(_event,url)=>console.log('Smoke navigation: '+url));});
  await page.evaluate(()=>{const a=document.createElement('a');a.href='/artifacts/desktop_smoke/uploads/structure%20sample.json';a.target='_blank';a.textContent='Smoke artifact';a.id='smoke-download';document.body.prepend(a);});
  await page.locator('#smoke-download').click({noWaitAfter:true});await page.locator('#smoke-download').evaluate(a=>a.remove());
  for(let i=0;i<100&&!(await app.evaluate(()=>globalThis.smokeDownloads.length));i++)await new Promise(r=>setTimeout(r,100));
  const downloads=await app.evaluate(()=>globalThis.smokeDownloads);if(!downloads.length)console.log('Download debug',await page.evaluate(()=>({url:location.href,links:document.querySelectorAll('a').length})));assert.equal(downloads[0]?.state,'completed');
  assert.match(fs.readFileSync(downloads[0].file,'utf8'),/installer smoke test/);passed('Artifact links download in desktop app');
  const activeFile=path.join(profile,'data','workspaces','desktop_smoke','uploads','untrusted.html');fs.writeFileSync(activeFile,'<script>document.title="UNSAFE"</script>');
  await page.evaluate(()=>{const a=document.createElement('a');a.href='/artifacts/desktop_smoke/uploads/untrusted.html';a.textContent='Smoke HTML';a.id='smoke-html';document.body.prepend(a);});
  await page.locator('#smoke-html').click({noWaitAfter:true});await page.evaluate(()=>document.getElementById('smoke-html')?.remove());
  for(let i=0;i<100&&(await app.evaluate(()=>globalThis.smokeDownloads.length))<2;i++)await new Promise(r=>setTimeout(r,100));
  assert.equal((await app.evaluate(()=>globalThis.smokeDownloads))[1]?.state,'completed');
  assert.equal(new URL(page.url()).pathname,'/');passed('HTML artifacts download instead of executing as the application');
  const instance=JSON.parse(fs.readFileSync(path.join(profile,'desktop-instance.json'),'utf8'));
  await quit();
  await assert.rejects(fetch(origin+'/api/meta'));passed('Backend listener closes with the application');
  // Occupy the previous port and relaunch; no fixed-port assumptions or foreign-process kills.
  const blocker=createServer().listen(Number(new URL(origin).port),'127.0.0.1');await new Promise(r=>blocker.once('listening',r));
  const reopened=await launch();assert.notEqual(new URL(reopened.url()).origin,origin);
  const retained=await reopened.evaluate(async()=>await (await fetch('/artifacts/desktop_smoke/uploads/structure%20sample.json')).text());assert.match(retained,/installer smoke test/);
  passed('Relaunch preserves data and works with the previous port occupied');
  assert.ok(blocker.listening);await quit();await new Promise(r=>blocker.close(r));
  evidence.push('Test backend PID: '+instance.backendPid);
  const resourceManifestSha256=createHash('sha256').update(fs.readFileSync(path.join(path.dirname(exe),'resources/perfumer/PACKAGED-FILES.json'))).digest('hex');
  fs.writeFileSync(path.join(output,'installed-smoke.json'),JSON.stringify({version,exe,profile,resourceManifestSha256,evidence},null,2));
}finally{if(app)await app.close().catch(()=>{});fake.closeAllConnections();await new Promise(r=>fake.close(r));}
