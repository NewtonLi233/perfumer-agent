/* Real Electron renderer, isolated profile and local transcript/stream fixture. */
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const {_electron}=require('playwright');
const repo=path.resolve(__dirname,'../..'),out=process.env.PERFUMER_UI_TEST_ROOT||path.join(require('node:os').tmpdir(),'perfumer-conversation-'+Date.now());
fs.mkdirSync(out,{recursive:true});
const profile=path.join(out,'profile-'+Date.now()),config={...JSON.parse(fs.readFileSync(path.join(repo,'agent/perfumer/config.example.json'),'utf8')),ui_language:'en',model:'fixture-model',provider:'custom',builtin:false};
const checks=[],browserErrors=[];let app,page,streamDone;
let uiState={selectedSession:null,selectedResults:{},revision:0};
const round=(id,start,elapsed,prompt,reply,status='completed')=>[
  {type:'run_status',run_id:id,run:{id,status:'running',started_at:start}},
  {type:'user',run_id:id,text:prompt,timestamp:start},
  {type:'llm_delta',run_id:id,text:reply},
  {type:'done',run_id:id,run:{id,status,started_at:start,ended_at:start+elapsed,elapsed_ms:elapsed}}];
const multi=[...round('one',1000,65000,'Compare Si and Ge band structures.','Silicon and germanium have been compared. The calculation records preserve the input geometry and downloads.'),
  ...round('two',100000,12000,'Summarize the comparison in one sentence.','Both results are available in the calculation selector.')].map((event,i)=>({...event,seq:i+1}));
const terminal=[...round('failed',200000,5000,'Analyze this structure.','The calculation could not finish.','failed'),
  ...round('cancelled',300000,2000,'Stop the next calculation.','The task was stopped.','cancelled'),
  ...round('interrupted',400000,3000,'Continue this calculation.','The service was interrupted.','interrupted')].map((event,i)=>({...event,seq:i+1}));
const sessions={multi:{id:'multi',title:'Two conversation turns',events:multi,run:multi.at(-1).run},terminal:{id:'terminal',title:'Terminal outcomes',events:terminal,run:terminal.at(-1).run},
  legacy:{id:'legacy',title:'Imported conversation',events:[{type:'user',text:'A historical request without time metadata.'},{type:'llm_delta',text:'Its original response is still available.'},{type:'done'}]}};
const send=(res,value,status=200)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));};
const handler=async(req,res)=>{
  const url=new URL(req.url,'http://localhost');let body='';for await(const chunk of req)body+=chunk;
  if(url.pathname==='/api/ui-state'){
    if(req.method==='POST'){const patch=JSON.parse(body);if(patch.expected_revision!==uiState.revision)return send(res,{state:uiState},409);if(Object.hasOwn(patch,'selectedSession'))uiState.selectedSession=patch.selectedSession;Object.assign(uiState.selectedResults,patch.selectedResults);uiState.revision++;}
    return send(res,uiState);
  }
  if(url.pathname==='/api/config')return send(res,config);
  if(url.pathname==='/api/sessions'||url.pathname==='/api/archives')return send(res,Object.values(sessions).map(({events,...session})=>session));
  const match=url.pathname.match(/^\/api\/sessions\/([^/]+)$/);if(match)return send(res,sessions[match[1]]||{error:'missing'},sessions[match[1]]?200:404);
  if(url.pathname==='/api/chat'){
    const request=JSON.parse(body),id='live-'+Date.now(),start=Date.now()-2100;
    const session=sessions[request.session]={id:request.session,title:'Live calculation',events:[],run:{id,status:'running',started_at:start}};
    res.writeHead(200,{'content-type':'application/x-ndjson'});
    const emit=event=>{event={...event,run_id:id,seq:session.events.length+1};session.events.push(event);res.write(JSON.stringify(event)+'\n');};
    emit({type:'run_status',run:session.run});emit({type:'user',text:request.message,timestamp:start});
    emit({type:'tool_call',name:'web_search',call_id:'search',arguments:'{"query":"silicon band structure"}'});
    emit({type:'tool_result',name:'web_search',call_id:'search',summary:'Found a source',result:{results:[{url:'https://example.org/silicon',title:'Silicon reference'}]}});
    emit({type:'llm_delta',text:'The first part of the response is ready. '});
    streamDone=()=>{session.run={...session.run,status:'completed',ended_at:start+6500,elapsed_ms:6500};emit({type:'llm_delta',text:'The calculation is complete.'});emit({type:'run_status',run:session.run});emit({type:'done',run:session.run});res.end();streamDone=null;};
    return;
  }
  if(url.pathname.startsWith('/api/'))return send(res,{available:false});
  const relative=url.pathname==='/'?'agent/perfumer/web/index.html':url.pathname.startsWith('/web/')?'agent/perfumer'+url.pathname:'desktop'+url.pathname.replace('/desktop','');
  const file=path.resolve(repo,relative);if(!file.startsWith(repo+path.sep)||!fs.existsSync(file)){res.writeHead(404);return res.end();}
  res.writeHead(200,{'content-type':file.endsWith('.html')?'text/html':file.endsWith('.css')?'text/css':file.endsWith('.js')?'application/javascript':file.endsWith('.svg')?'image/svg+xml':'application/octet-stream'});fs.createReadStream(file).pipe(res);
};
const server=http.createServer(handler);
async function launch(){
  const main=path.join(out,'test-main.cjs'),origin='http://127.0.0.1:'+server.address().port;
  fs.writeFileSync(main,`const{app,BrowserWindow}=require('electron');app.setPath('userData',${JSON.stringify(profile)});app.whenReady().then(()=>{const w=new BrowserWindow({show:false,width:1260,height:900,webPreferences:{contextIsolation:true,backgroundThrottling:false}});w.loadURL(${JSON.stringify(origin)}).then(()=>w.showInactive());});`);
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
  app=await _electron.launch({executablePath:path.join(repo,'desktop/node_modules/electron/dist/electron.exe'),args:[main],env});page=await app.firstWindow();page.setDefaultTimeout(10000);page.on('pageerror',error=>browserErrors.push(error.stack||error.message));
  await page.waitForFunction(()=>typeof currentConfig!=='undefined'&&currentConfig.model==='fixture-model');
}
async function test(name,fn){try{const evidence=await fn();checks.push({name,passed:true,evidence});console.log('PASS '+name);}catch(error){checks.push({name,passed:false,error:error.stack});console.error('FAIL '+name+' '+error.message);}}
async function screenshot(name){await page.mouse.move(5,5);await page.waitForTimeout(150);const png=await app.evaluate(async({BrowserWindow})=>(await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString('base64'));fs.writeFileSync(path.join(out,name),Buffer.from(png,'base64'));}
async function state(){return page.evaluate(()=>[...document.querySelectorAll('.conversation-divider')].map(row=>({id:row.dataset.runId,status:row.dataset.status,text:row.textContent,previous:row.previousElementSibling?.className,next:row.nextElementSibling?.className,title:row.title})));}
(async()=>{try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));await launch();
  await test('each historical turn has exactly one divider with its own saved duration',async()=>{
    await page.evaluate(()=>loadSession('multi'));const result=await state();assert.equal(result.length,2);assert.deepEqual(result.map(row=>row.text),['Worked for 1:05','Worked for 0:12']);
    assert(result.every(row=>row.previous==='msg user'&&row.next==='msg agent'));assert(await page.locator('#runBar').isHidden());assert.equal(await page.locator('#runText').innerText(),'');await screenshot('conversation-multi-en.png');return result;
  });
  await test('language changes refresh all turn labels without changing durations',async()=>{
    await page.evaluate(()=>{uiLanguage='zh';refreshUILanguage();});const result=await state();assert.deepEqual(result.map(row=>row.text),['用时 1:05','用时 0:12']);await screenshot('conversation-multi-zh.png');return result;
  });
  await test('failed, cancelled and interrupted turns keep independent terminal times',async()=>{
    await page.evaluate(()=>{uiLanguage='en';refreshUILanguage();return loadSession('terminal');});const result=await state();assert.deepEqual(result.map(row=>row.status),['failed','cancelled','interrupted']);assert.deepEqual(result.map(row=>row.text),['Failed 0:05','Cancelled 0:02','Interrupted 0:03']);return result;
  });
  await test('legacy transcript never fabricates a duration',async()=>{
    await page.evaluate(()=>loadSession('legacy'));const result=await state();assert.equal(result.length,1);assert.equal(result[0].text,'Response');assert.match(result[0].title,/No recorded duration/);await screenshot('conversation-legacy.png');return result;
  });
  await test('live stream updates the left timer once per turn and preserves tool disclosure',async()=>{
    await page.evaluate(()=>newChat());await page.locator('#inp').fill('Search for a silicon band reference and explain the result.');await page.locator('#btnSend').click();
    // Since 1.5.6 the tool calls of a turn form one run-process card directly below the timer; the card keeps every
    // step as a disclosable row with its sources. The first reply text folds the card and follows it.
    const card=()=>page.evaluate(()=>{const box=document.querySelector('.conversation-divider').nextElementSibling;return {tag:box.tagName,open:box.open,phase:box.dataset.phase,after:box.nextElementSibling?.className,steps:[...box.querySelectorAll('.activity-history>.msg.tool')].map(row=>({tool:row.dataset.tool,callId:row.dataset.callId,log:!!row.querySelector(':scope>details.tool-log>summary.stepline'),sources:row.querySelectorAll('.research-source-item').length}))};});
    const step={tool:'web_search',callId:'search',log:true,sources:1};let first,later,running;
    // The stream is finished even when a check fails, so the later subtests start from an idle composer.
    try{
      await page.waitForFunction(()=>currentRun?.status==='running'&&document.querySelector('.conversation-time')?.textContent.includes('Running'));
      first=await state();await page.waitForTimeout(1200);later=await state();assert.equal(first.length,1);assert.equal(later.length,1);assert.notEqual(first[0].text,later[0].text);
      assert.match(later[0].next,/^activity-process(?: |$)/);running=await card();
      assert.deepEqual(running,{tag:'DETAILS',open:false,phase:'answering',after:'msg agent',steps:[step]});
      assert.equal(await page.locator('.research-source-item').count(),1);assert(await page.locator('#runBar').isHidden());
      await screenshot('conversation-running-en.png');
    }finally{streamDone?.();}
    await page.waitForFunction(()=>currentRun?.status==='completed'&&!busy);const result=await state();assert.equal(result.length,1);assert.equal(result[0].text,'Worked for 0:06');
    assert.match(result[0].next,/^activity-process(?: |$)/);const completed=await card();assert.deepEqual(completed,{tag:'DETAILS',open:false,phase:'complete',after:'msg agent',steps:[step]});
    return {first,later,running,completed:result,card:completed};
  });
  await test('retry and replay retain exactly one separator for each run',async()=>{
    await page.evaluate(()=>{handleEvent({type:'done',run:{...currentRun}});updateRun({...currentRun});return PerfumerSelection.flush();});const id=await page.evaluate(()=>curSession);await page.evaluate(id=>loadSession(id),id);const result=await state();assert.equal(result.length,1);assert.equal(result[0].text,'Worked for 0:06');return result;
  });
  await test('full Electron restart restores completed duration from saved transcript',async()=>{
    await page.evaluate(()=>loadSession('multi'));await page.evaluate(()=>PerfumerSelection.flush());await app.close();app=null;await launch();await page.waitForFunction(()=>document.querySelectorAll('.conversation-divider').length===2);const result=await state();assert.deepEqual(result.map(row=>row.text),['Worked for 1:05','Worked for 0:12']);return result;
  });
  await test('narrow layout keeps time to the left of the line and stays within the viewport',async()=>{
    await page.setViewportSize({width:540,height:760});await page.evaluate(()=>{setSidebarVisible(false);closeArtifactsPanel();uiLanguage='zh';refreshUILanguage();});
    const layout=await page.evaluate(()=>[...document.querySelectorAll('.conversation-divider')].map(row=>{const label=row.querySelector('.conversation-time').getBoundingClientRect(),line=row.querySelector('.conversation-rule').getBoundingClientRect();return {labelRight:label.right,lineLeft:line.left,lineWidth:line.width,lineRight:line.right,viewport:innerWidth};}));
    assert(layout.every(row=>row.labelRight<row.lineLeft&&row.lineWidth>=32&&row.lineRight<=row.viewport));assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));await screenshot('conversation-narrow-zh.png');return layout;
  });
  await test('new conversation removes all old run dividers and no uncaught errors occurred',async()=>{await page.evaluate(()=>newChat());assert.equal(await page.locator('.conversation-divider').count(),0);assert.deepEqual(browserErrors,[]);return true;});
}catch(error){checks.push({name:'boot',passed:false,error:error.stack});}finally{
  if(streamDone)streamDone();if(app)await app.close();await new Promise(resolve=>server.close(resolve));fs.writeFileSync(path.join(out,'results.json'),JSON.stringify({checks,browserErrors},null,2));const failures=checks.filter(check=>!check.passed);console.log(JSON.stringify({passed:checks.length-failures.length,failed:failures.length,out}));if(failures.length)process.exitCode=1;
}})();
