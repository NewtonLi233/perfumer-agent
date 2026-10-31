/* Actual hidden Electron renderer, production web assets, frozen local HTTP data.
 * No LLM or scientific calculation runs; continuation is recorded by a local fixture. */
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const {_electron}=require('playwright');
const repo=path.resolve(__dirname,'../..'),release=path.resolve(repo,'..');
const evidence=process.env.PERFUMER_147_HISTORY_EVIDENCE||path.join(release,'evidence','independent-history-budget');
const profile=path.join(release,'profiles','independent-history-budget-'+Date.now());
fs.mkdirSync(evidence,{recursive:true});fs.mkdirSync(profile,{recursive:true});
const config={...JSON.parse(fs.readFileSync(path.join(repo,'agent/perfumer/config.example.json'))),builtin:false,api_key:'',provider:'custom',model:'independent-fixture',base_url:'http://127.0.0.1:9/v1',ui_language:'en',memory_enabled:false};
const budget={version:1,task_id:'fixture-task',grants:1,request_limit:64,token_limit:2000000,requests_started:64,tokens_charged:2000000,actual_requests:60,estimated_requests:4,input_tokens_actual:1800000,output_tokens_actual:100000,cache_read_tokens_actual:0,cache_write_tokens_actual:0,pending:[],stopped_reason:'requests'};
const run={id:'stopped-run',status:'budget_stopped',started_at:1000,ended_at:61000,elapsed_ms:60000,budget};
const events=[{type:'user',text:'Inspect the material and preserve the saved result.',run_id:run.id}];
for(let i=0;i<8500;i++)events.push({type:'llm_delta',text:'a',run_id:run.id});
events.push({type:'tool_call',name:'inspect_structure',call_id:'saved-inspect',arguments:'{"structure_path":"input.json"}',run_id:run.id},{type:'tool_result',name:'inspect_structure',call_id:'saved-inspect',result:{structure:{name:'Saved silicon',formula:'Si',lattice:[[4,0,0],[0,4,0],[0,0,4]],sites:[{element:'Si',frac:[0,0,0]}]}},summary:'Saved structure inspected.',run_id:run.id});
for(let i=0;i<8500;i++)events.push({type:'llm_delta',text:'b',run_id:run.id});
events.push({type:'budget',budget,run_id:run.id},{type:'done',run,run_id:run.id});
events.forEach((event,index)=>event.seq=index+1);
const sessions={stopped:{id:'stopped',title:'Budget stopped fixture',run,events},other:{id:'other',title:'Other fixture',events:[{seq:1,type:'user',text:'Other task'},{seq:2,type:'llm_delta',text:'Other saved answer.'}]}};
const realFixture=process.env.PERFUMER_147_FROZEN_SESSION||path.join(release,'fixtures','budget','smvf46zamhad6.json');
if(fs.existsSync(realFixture)){const saved=JSON.parse(fs.readFileSync(realFixture));sessions.frozen={...saved,id:'frozen'};}
const checks=[],errors=[],requests=[],posts=[];let uiState={selectedSession:null,selectedResults:{},revision:0},app,page;
const json=(res,data,status=200)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(data));};
const server=http.createServer(async(req,res)=>{
 const url=new URL(req.url,'http://localhost');let body='';for await(const chunk of req)body+=chunk;
 requests.push({method:req.method,path:url.pathname});
 if(url.pathname==='/api/config')return json(res,config);
 if(url.pathname==='/api/ui-state'){if(req.method==='POST'){const value=JSON.parse(body);if(value.expected_revision!==undefined&&value.expected_revision!==uiState.revision)return json(res,{state:uiState},409);uiState={...uiState,...value,revision:uiState.revision+1}}return json(res,uiState);}
 if(url.pathname==='/api/sessions'||url.pathname==='/api/archives')return json(res,Object.values(sessions).map(({events,messages,...session})=>session));
 if(url.pathname==='/api/chat'){const posted=JSON.parse(body);posts.push(posted);const continued={...run,id:'continued-run',status:'completed',budget:{...budget,status:'active'}};res.writeHead(200,{'content-type':'application/x-ndjson'});return res.end(JSON.stringify({type:'done',seq:events.length+1,run_id:continued.id,run:continued})+'\n');}
 const match=url.pathname.match(/^\/api\/sessions\/([^/]+)$/);if(match)return json(res,sessions[match[1]]||{},sessions[match[1]]?200:404);
 if(url.pathname.startsWith('/api/'))return json(res,{available:false});
 if(url.pathname.startsWith('/artifacts/'))return json(res,{});
 const filename=path.resolve(repo,url.pathname==='/'?'agent/perfumer/web/index.html':'agent/perfumer'+url.pathname);
 if(!filename.startsWith(repo+path.sep)||!fs.existsSync(filename)){res.writeHead(404);return res.end();}
 res.writeHead(200,{'content-type':filename.endsWith('.html')?'text/html':filename.endsWith('.css')?'text/css':filename.endsWith('.js')?'application/javascript':'application/octet-stream'});fs.createReadStream(filename).pipe(res);
});
const save=()=>fs.writeFileSync(path.join(evidence,'results.json'),JSON.stringify({mode:'Hidden Electron production renderer; frozen HTTP data; no LLM or WSL calls',profile,checks,errors,posts,requests},null,2));
async function test(name,fn){try{checks.push({name,passed:true,evidence:await fn()});console.log('PASS '+name)}catch(error){checks.push({name,passed:false,error:error.stack});console.error('FAIL '+name+': '+error.message)}save();}
async function launch(origin){
 const main=path.join(profile,'fixture-main.cjs');
 fs.writeFileSync(main,`const {app,BrowserWindow,session}=require('electron');app.setPath('userData',${JSON.stringify(profile)});global.externalRequests=[];app.whenReady().then(()=>{session.defaultSession.webRequest.onBeforeRequest((details,callback)=>{const url=new URL(details.url);const external=/^https?:/.test(details.url)&&url.origin!==${JSON.stringify(origin)};if(external)global.externalRequests.push(details.url);callback({cancel:external})});const w=new BrowserWindow({show:false,width:1440,height:1000,webPreferences:{contextIsolation:true,backgroundThrottling:false}});w.loadURL(${JSON.stringify(origin)})});`);
 const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;app=await _electron.launch({executablePath:path.join(repo,'desktop/node_modules/electron/dist/electron.exe'),args:[main],env,timeout:30000});page=await app.firstWindow();page.setDefaultTimeout(10000);page.on('pageerror',error=>errors.push(error.message));await page.waitForFunction(()=>typeof currentConfig!=='undefined'&&currentConfig.model==='independent-fixture');
}
async function probe(id){
 return page.evaluate(async id=>{window.independentRenders=0;const original=setAgent;setAgent=function(...args){window.independentRenders++;return original(...args)};const started=performance.now();try{await loadSession(id);return {id:curSession,ms:performance.now()-started,seq:lastEventSeq,renders:independentRenders,records:resultStore.records.length,answers:[...document.querySelectorAll('#msgs>.msg.agent .body')].map(node=>node.textContent.trim().length),status:currentRun?.status,locked:interactionLocked(),closed:[...document.querySelectorAll('.activity-process')].every(node=>!node.open)}}finally{setAgent=original}},id);
}
(async()=>{try{
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin='http://127.0.0.1:'+server.address().port;await launch(origin);
 await test('17,000 saved deltas render in two segments, retain result and terminal cursor',async()=>{
   const result=await probe('stopped');assert.equal(result.renders,2);assert.deepEqual(result.answers,[8500,8500]);assert.equal(result.seq,events.length);assert.equal(result.records,1);assert.equal(result.status,'budget_stopped');assert.equal(result.locked,false);assert(result.closed);assert(result.ms<15000);return result;
 });
 await test('budget stop is visible and does not send new work during reload or session switches',async()=>{
   await page.evaluate(()=>closeArtifactsPanel());assert(await page.locator('#runBudget').isVisible());assert.match(await page.locator('#budgetTitle').innerText(),/budget|limit|stopped/i);
   assert.equal(posts.length,0);await page.evaluate(()=>PerfumerSelection.flush());await page.reload();await page.waitForFunction(()=>curSession==='stopped'&&!document.querySelector('#msgs').classList.contains('replay'));assert.equal(posts.length,0);
   await probe('other');await probe('stopped');assert.equal(posts.length,0);assert.equal(await page.evaluate(()=>resultStore.records.length),1);
   return {automaticChatRequests:posts.length,stopMessage:await page.locator('#runBudget').innerText()};
 });
 await test('upper-right task dock retains counters, avoids conversation and composer, and hides with Results',async()=>{
   await page.evaluate(()=>{closeArtifactsPanel();updateRun({...currentRun,budget:{...currentRun.budget,request_limit:256,token_limit:800000000}});});
   const dock=page.locator('#taskStatusDock');assert(await dock.isVisible());
   assert.match(await page.locator('#budgetDetails').innerText(),/256/);assert.match(await page.locator('#budgetDetails').innerText(),/800,000,000/);
   assert.match(await page.locator('#budgetContinue').innerText(),/256.*800M/);
   const measure=()=>page.evaluate(()=>{const d=document.getElementById('taskStatusDock'),c=document.getElementById('inputrow'),r=d.getBoundingClientRect(),input=c.getBoundingClientRect(),header=document.getElementById('hdr').getBoundingClientRect(),messages=document.getElementById('msgs').getBoundingClientRect(),button=getComputedStyle(document.getElementById('budgetContinue'));return {position:getComputedStyle(d).position,left:r.left,right:r.right,bottom:r.bottom,top:r.top,inputTop:input.top,headerBottom:header.bottom,messagesTop:messages.top,messageRight:Math.max(0,...[...document.querySelectorAll('#msgs>.msg')].map(n=>n.getBoundingClientRect().right)),width:innerWidth,background:button.backgroundColor,color:button.color};});
   await page.waitForTimeout(100);
   const layout=await measure();assert.equal(layout.position,'absolute');assert(layout.right<=layout.width);assert(layout.bottom<=layout.inputTop);assert(layout.top>=layout.headerBottom&&layout.top<=layout.headerBottom+20,'Dock belongs directly below the header.');assert(layout.messageRight<=layout.left,'Wide-layout messages must stop before the floating dock.');assert.equal(layout.background,'rgb(34, 34, 34)');assert.equal(layout.color,'rgb(255, 255, 255)');
   await page.waitForTimeout(500);await app.evaluate(async({BrowserWindow})=>{await BrowserWindow.getAllWindows()[0].webContents.capturePage(undefined,{stayHidden:true});});await page.waitForTimeout(200);
   const png=await app.evaluate(async({BrowserWindow})=>(await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString('base64'));fs.writeFileSync(path.join(evidence,'task-usage-upper-right.png'),Buffer.from(png,'base64'));
   await page.evaluate(()=>openArtifacts());assert(!await dock.isVisible());assert.equal(await page.evaluate(()=>currentRun.budget.token_limit),800000000);
   await page.evaluate(()=>closeArtifactsPanel());assert(await dock.isVisible());
   const responsive=[];
   for(const width of [1100,760,420]){
     await app.evaluate(({BrowserWindow},width)=>BrowserWindow.getAllWindows()[0].setBounds({width,height:700}),width);
     await page.waitForFunction(width=>innerWidth<=width,width);await page.waitForTimeout(150);
     if(width<=760)await page.evaluate(()=>setSidebarVisible(false));
     const small=await measure();assert.equal(small.position,'relative');assert(small.right<=small.width);assert(small.bottom<=small.inputTop);assert(small.top>=small.headerBottom&&small.top<=small.headerBottom+20);assert(small.messagesTop>=small.bottom,'Narrow-layout messages must begin below the dock.');responsive.push(small);
   }
   await page.waitForTimeout(500);await app.evaluate(async({BrowserWindow})=>{await BrowserWindow.getAllWindows()[0].webContents.capturePage(undefined,{stayHidden:true});});await page.waitForTimeout(200);
   const narrow=await app.evaluate(async({BrowserWindow})=>(await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString('base64'));fs.writeFileSync(path.join(evidence,'task-usage-upper-right-narrow.png'),Buffer.from(narrow,'base64'));
   await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setBounds({width:1440,height:1000}));
   await page.evaluate(()=>setSidebarVisible(true));
   await page.evaluate(budget=>updateRun({...currentRun,budget}),budget);return {layout,responsive,resultsHide:true};
 });
 await test('continuation requires a click and sends the stopped run identity exactly once',async()=>{
   await page.evaluate(()=>closeArtifactsPanel());
   await page.locator('#inp').fill('Use the saved results and inspect only the remaining material.');
   await page.locator('#btnSend').click();assert.equal(posts.length,0);assert.equal(await page.locator('#inp').inputValue(),'Use the saved results and inspect only the remaining material.');
   const button=page.locator('#budgetContinue');assert(await button.isVisible());assert(await button.isEnabled());await button.click();await page.waitForFunction(()=>currentRun?.status==='completed');
   assert.equal(posts.length,1);assert.equal(posts[0].continue_run_id,run.id);assert.equal(posts[0].session,'stopped');assert.equal(posts[0].message,'Use the saved results and inspect only the remaining material.');assert.equal(await page.evaluate(()=>resultStore.records.length),1);
   return {posts:posts.length,continuedRun:posts[0].continue_run_id,retainedResults:1};
 });
 await test('duplicate sequence and append/replace/tool/user boundaries remain intact',async()=>{
   const result=await page.evaluate(()=>{const input=[{type:'llm_delta',text:'a',seq:1,run_id:'a'},{type:'llm_delta',text:'duplicate',seq:1,run_id:'a'},{type:'llm_delta',text:'b',seq:2,run_id:'a'},{type:'llm_replace',text:'replace',seq:3,run_id:'a'},{type:'llm_delta',text:'tail',seq:4,run_id:'a'},{type:'tool_call',name:'read',seq:5,run_id:'a'},{type:'llm_delta',text:'after tool',seq:6,run_id:'a'},{type:'user',text:'next',seq:7,run_id:'b'},{type:'llm_delta',text:'new answer',seq:8,run_id:'b'}];return {all:PerfumerHistoryReplay.compact(input),reconnected:PerfumerHistoryReplay.compact(input,3)}});
   assert.deepEqual(result.all.map(item=>item.type),['llm_delta','llm_replace','llm_delta','tool_call','llm_delta','user','llm_delta']);
   assert.equal(result.all[0].text,'ab');assert.equal(result.all[0].seq,2);assert.equal(result.reconnected[0].seq,4);assert.equal(result.reconnected.at(-1).seq,8);return {segments:result.all.length,reconnectStart:4,finalCursor:8};
 });
 if(sessions.frozen)await test('frozen 1.4.6 long-run session recovers without recomputation or per-token repaint',async()=>{
   const expected=sessions.frozen.events,maxSeq=Math.max(...expected.map(event=>event.seq||0)),deltas=expected.filter(event=>event.type==='llm_delta').length;
   const result=await probe('frozen');assert.equal(result.seq,maxSeq);assert(result.renders<=deltas);assert(result.ms<20000);assert.equal(posts.length,1);assert(result.closed);return {...result,events:expected.length,deltas,frozenFixture:realFixture};
 });
 await test('restored budget stop survives a fresh Electron process and never calls a model',async()=>{
   await probe('stopped');await page.evaluate(()=>PerfumerSelection.flush());await app.close();app=null;await launch(origin);await page.waitForFunction(()=>curSession==='stopped'&&currentRun?.status==='budget_stopped');assert.equal(posts.length,1);await page.evaluate(()=>closeArtifactsPanel());assert(await page.locator('#budgetContinue').isVisible());assert.deepEqual(await app.evaluate(()=>global.externalRequests),[]);assert.deepEqual(errors,[]);return {restartRestored:true,automaticModelRequests:0};
 });
 await test('welcome actions request material-to-plot workflows without a technical questionnaire',async()=>{
   const prompts=await page.evaluate(()=>{
     const submitted=[],button=document.querySelector('#btnSend'),original=button.onclick;
     button.onclick=()=>submitted.push(document.querySelector('#inp').value);
     try{for(const language of ['en','zh']){uiLanguage=language;for(let i=0;i<3;i++){newChat();document.querySelectorAll('.echip')[i].click();}}}
     finally{button.onclick=original;}
     return submitted;
   });
   assert.equal(prompts.length,6);assert(prompts.every(text=>/plot|绘制/.test(text)));
   assert(prompts.every(text=>!/requested_band_indices|vb\/fermi|band-rank|固定能带序号|能量参考|confirm.*window|确认.*窗口/i.test(text)));
   assert(prompts[0].includes('relax'));assert(prompts[1].includes('without relaxation'));assert(prompts[2].includes('at most 6'));
   assert.equal(posts.length,1,'Inspecting example actions must not send model requests.');return {examples:prompts.length,technicalQuestionnaire:false};
 });
 }catch(error){checks.push({name:'boot',passed:false,error:error.stack})}finally{save();await app?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));const failed=checks.filter(item=>!item.passed);console.log(JSON.stringify({passed:checks.length-failed.length,failed:failed.length,evidence}));if(failed.length)process.exitCode=1}
})();
