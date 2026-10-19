/* Actual Electron renderer and saved event replay; isolated local fixture only. */
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const {_electron}=require('playwright');
const repo=path.resolve(__dirname,'../..'),out=process.env.PERFUMER_UI_TEST_ROOT||path.join(require('node:os').tmpdir(),'perfumer-activity-'+Date.now());fs.mkdirSync(out,{recursive:true});
const profile=path.join(out,'profile-'+Date.now()),config={...JSON.parse(fs.readFileSync(path.join(repo,'agent/perfumer/config.example.json'),'utf8')),ui_language:'en',model:'activity-fixture',provider:'custom'};
const call=(name,id,args={})=>({type:'tool_call',name,call_id:id,arguments:JSON.stringify(args)}),result=(name,id,data={},extra={})=>({type:'tool_result',name,call_id:id,result:data,...extra});
const source=name=>({query:name,results:[{title:name,url:'https://example.test/'+name,snippet:name+' reference'}]});
const events=[],sessions={};let runNumber=0;
for(const term of ['silicon','germanium']){
 const id='history-'+(++runNumber),start=100000*runNumber,run={id,status:'completed',started_at:start,ended_at:start+62000,elapsed_ms:62000};
 events.push({type:'run_status',run:{...run,status:'running',ended_at:null}},{type:'user',text:'Research '+term,run_id:id},{type:'llm_delta',text:'I will check the reference.'},call('web_search',term,{query:term}),result('web_search',term,source(term)),{type:'llm_delta',text:'Final answer for '+term},{type:'done',run});
 sessions.history={id:'history',title:'Two saved turns',run,events};
}
events.forEach((event,index)=>{event.seq=index+1;event.run_id??='history-'+(index<7?1:2);});
sessions.other={id:'other',title:'Other session',events:[{type:'user',text:'Other user',seq:1},{type:'llm_delta',text:'Other answer',seq:2}]};
sessions.legacy={id:'legacy',title:'Legacy result only',events:[result('web_search',null,source('legacy'))]};
let state={selectedSession:null,selectedResults:{},revision:0},app,page;const checks=[],browserErrors=[],externalRequests=[];
const send=(res,value,status=200)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));};
const server=http.createServer(async(req,res)=>{const url=new URL(req.url,'http://localhost');let body='';for await(const chunk of req)body+=chunk;
 if(url.pathname==='/api/ui-state'){if(req.method==='POST'){const patch=JSON.parse(body);if(patch.expected_revision!==state.revision)return send(res,{state},409);state={...state,...patch,revision:state.revision+1};}return send(res,state);}
 if(url.pathname==='/api/config'){if(req.method==='POST')Object.assign(config,JSON.parse(body));return send(res,config);}
 if(url.pathname==='/api/sessions'||url.pathname==='/api/archives')return send(res,Object.values(sessions).map(({events,...item})=>item));
 const match=url.pathname.match(/^\/api\/sessions\/([^/]+)$/);if(match)return send(res,sessions[match[1]]||{},sessions[match[1]]?200:404);
 if(url.pathname.startsWith('/api/'))return send(res,{});
 const relative=url.pathname==='/'?'agent/perfumer/web/index.html':'agent/perfumer'+url.pathname,filename=path.resolve(repo,relative);
 if(!filename.startsWith(repo+path.sep)||!fs.existsSync(filename)){res.writeHead(404);return res.end();}
 res.writeHead(200,{'content-type':filename.endsWith('.html')?'text/html':filename.endsWith('.css')?'text/css':filename.endsWith('.js')?'application/javascript':'application/octet-stream'});fs.createReadStream(filename).pipe(res);
});
async function test(name,fn){try{const evidence=await fn();checks.push({name,passed:true,evidence});console.log('PASS '+name);}catch(error){checks.push({name,passed:false,error:error.stack});console.error('FAIL '+name+' '+error.message);}fs.writeFileSync(path.join(out,'results.json'),JSON.stringify({checks,browserErrors,externalRequests},null,2));}
async function shot(file){await page.mouse.move(5,5);await page.waitForTimeout(250);const png=await app.evaluate(async({BrowserWindow})=>(await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString('base64'));fs.writeFileSync(path.join(out,file),Buffer.from(png,'base64'));}
async function emit(list){await page.evaluate(list=>list.forEach(handleEvent),list);}
async function launch(origin){
 const main=path.join(out,'test-main.cjs');fs.writeFileSync(main,`const{app,BrowserWindow}=require('electron');app.setPath('userData',${JSON.stringify(profile)});app.whenReady().then(()=>{const w=new BrowserWindow({show:false,width:1280,height:900,webPreferences:{contextIsolation:true,backgroundThrottling:false}});w.loadURL(${JSON.stringify(origin)}).then(()=>w.showInactive());});`);
 const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;app=await _electron.launch({executablePath:path.join(repo,'desktop/node_modules/electron/dist/electron.exe'),args:[main],env});page=await app.firstWindow();page.setDefaultTimeout(10000);page.on('pageerror',e=>browserErrors.push(e.stack||e.message));page.on('request',req=>{if(!req.url().startsWith(origin)&&!req.url().startsWith('data:'))externalRequests.push(req.url());});await page.waitForFunction(()=>typeof currentConfig!=='undefined'&&currentConfig.model==='activity-fixture');
}
(async()=>{try{
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin='http://127.0.0.1:'+server.address().port;await launch(origin);
 await test('continuous same-category calls replace the visible summary, while every original log remains',async()=>{
  await page.evaluate(()=>{newChat();msgs.replaceChildren();addUser('Research and calculate multiple materials.');});
  await emit([{type:'llm_delta',text:'I will compare the public references.'},call('web_search','s1',{query:'silicon'}),result('web_search','s1',source('silicon')),call('web_search','s2',{query:'germanium'})]);
  assert.equal(await page.locator('.activity-process').count(),1);assert.equal(await page.locator('.activity-current[data-category="search"]:visible').count(),1);assert.equal(await page.locator('.activity-current').getAttribute('data-latest-call-id'),'s2');assert.equal(await page.locator('.activity-history .msg.tool').count(),2);assert.equal(await page.locator('.activity-history .msg.agent').count(),1);assert.equal(await page.locator('.activity-history .msg:visible').count(),0);
  await shot('activity-latest-en.png');return {latest:'s2',savedTools:2,savedIntermediate:1};
 });
 await test('a long sequence of one category keeps a constant compact height and saves every step',async()=>{
  const initial=await page.locator('.activity-process').evaluate(n=>n.getBoundingClientRect().height);
  const more=[];for(let i=0;i<24;i++)more.push(call('web_search','extra-'+i,{query:'Reference '+i}),result('web_search','extra-'+i,source('reference-'+i)));
  await emit(more);assert.equal(await page.locator('.activity-current[data-category="search"]:visible').count(),1);assert.equal(await page.locator('.activity-current').getAttribute('data-latest-call-id'),'extra-23');assert.equal(await page.locator('.msg.tool').count(),26);assert.equal(await page.locator('.activity-process').evaluate(n=>n.getBoundingClientRect().height),initial);return {steps:26,height:initial};
 });
 await test('mixed categories and parallel out-of-order completions retain the newest invocation and exact sources',async()=>{
  await emit([call('web_search','s3',{query:'GaAs'}),call('inspect_structure','c1',{structure:'Si.json'}),call('inspect_structure','c2',{structure:'Ge.json'}),result('web_search','s3',source('GaAs')),result('web_search','s2',source('germanium')),result('inspect_structure','c2',{}, {summary:'Ge inspected'}),result('inspect_structure','c1',{}, {summary:'Si inspected'})]);
  const values=await page.locator('.activity-current').evaluateAll(nodes=>nodes.map(n=>({category:n.dataset.category,id:n.dataset.latestCallId})));assert.deepEqual(values,[{category:'search',id:'s3'},{category:'calculation',id:'c2'}]);assert.equal(await page.locator('.msg.tool').count(),29);
  await page.locator('.activity-summary').click();assert.equal(await page.locator('.activity-history .msg.tool:visible').count(),29);await page.locator('.msg.tool[data-call-id="s2"] .tool-log>summary').click();assert.equal(await page.locator('.msg.tool[data-call-id="s2"] .research-source-link').getAttribute('href'),'https://example.test/germanium');await shot('activity-expanded-en.png');return values;
 });
 await test('final answer begins outside a closed process; user reopening is respected during streaming',async()=>{
  await emit([{type:'llm_delta',text:'The final comparison is ready.'}]);assert.equal(await page.locator('.activity-process[open]').count(),0);assert.equal(await page.locator('.activity-current:visible').count(),0);assert.equal(await page.locator('#msgs>.msg.agent:visible').count(),1);assert.equal(await page.locator('.activity-history details[open]').count(),0);
  await page.locator('.activity-summary').click();await emit([{type:'llm_delta',text:' Silicon and germanium remain distinct.'}]);assert.equal(await page.locator('.activity-process[open]').count(),1);
  await emit([{type:'done',run:{id:'live',status:'completed',started_at:1000,ended_at:62000,elapsed_ms:61000}}]);assert.equal(await page.locator('.activity-process[open]').count(),0);assert.match(await page.locator('#msgs>.msg.agent').innerText(),/final comparison/);assert.match(await page.locator('.conversation-divider').innerText(),/1:01/);await shot('activity-final-en.png');return true;
 });
 await test('another tool after provisional answer moves only that intermediate text into the process',async()=>{
  await page.evaluate(()=>{busy=false;updateRun(null);addUser('One more material.');});await emit([{type:'llm_delta',text:'First check.'},call('web_search','again',{query:'diamond'}),result('web_search','again',source('diamond')),{type:'llm_delta',text:'I need a second check.'},call('inspect_structure','again-check'),result('inspect_structure','again-check'),{type:'llm_delta',text:'Final second turn answer.'},{type:'done'}]);
  assert.equal(await page.locator('.activity-process').count(),2);const texts=await page.locator('#msgs>.msg.agent').allInnerTexts();assert.equal(texts.length,2);assert(texts[0].includes('final comparison'));assert(texts[1].includes('Final second turn'));assert.equal(await page.locator('.activity-process').last().locator('.activity-history>.msg.agent').count(),2);return texts;
 });
 await test('saved multi-turn replay, reload, restart and session switches keep separate processes and final answers',async()=>{
  await page.evaluate(()=>{busy=false;updateRun(null);return loadSession('history');});await page.evaluate(()=>PerfumerSelection.flush());
  const inspect=async()=>{assert.equal(await page.locator('.activity-process').count(),2);assert.equal(await page.locator('.activity-process[open]').count(),0);assert.deepEqual(await page.locator('#msgs>.msg.agent').allInnerTexts(),['Final answer for silicon','Final answer for germanium']);assert.equal(await page.locator('.activity-history>.msg.agent').count(),2);assert.equal(await page.locator('.conversation-divider').count(),2);};
  await inspect();await page.reload();await page.waitForFunction(()=>curSession==='history'&&document.querySelectorAll('.activity-process').length===2);await inspect();await app.close();await launch(origin);await page.waitForFunction(()=>curSession==='history'&&document.querySelectorAll('.activity-process').length===2);await inspect();await page.evaluate(()=>loadSession('other'));assert.equal(await page.locator('.activity-process').count(),0);await page.evaluate(()=>loadSession('history'));await inspect();await shot('activity-history-restart.png');return {turns:2,reload:true,restart:true,sessionSwitch:true};
 });
 await test('failure and cancellation close pending indicators, retain records and leave errors visible',async()=>{
  await page.evaluate(()=>{newChat();msgs.replaceChildren();addUser('Failure fixture.');});await emit([call('web_search','fail',{query:'failure'}),{type:'error',message:'Fixture failed; please retry.'},{type:'done',run:{id:'failure',status:'failed',started_at:1,ended_at:1001}}]);assert.equal(await page.locator('.activity-process[open]').count(),0);assert.equal(await page.locator('.working').count(),0);assert.match(await page.locator('#msgs>.msg.agent:visible').innerText(),/Fixture failed/);assert.match(await page.locator('.activity-label').innerText(),/Failed/);
  await page.evaluate(()=>{busy=false;updateRun(null);addUser('Cancellation fixture.');});await emit([call('inspect_structure','cancel'),{type:'run_status',run:{id:'cancel-run',status:'cancelled',started_at:1,ended_at:1001}},{type:'done',run:{id:'cancel-run',status:'cancelled',started_at:1,ended_at:1001}}]);assert.equal(await page.locator('.activity-process[open]').count(),0);assert.equal(await page.locator('.working').count(),0);assert.equal(await page.locator('.msg.tool').count(),2);assert.match(await page.locator('.activity-label').last().innerText(),/Cancelled/);return true;
 });
 await test('result-only legacy import is recoverable and folded without creating a final answer',async()=>{await page.evaluate(()=>{busy=false;updateRun(null);return loadSession('legacy');});assert.equal(await page.locator('.activity-process').count(),1);assert.equal(await page.locator('.activity-current:visible').count(),0);assert.equal(await page.locator('#msgs>.msg.agent').count(),0);await page.locator('.activity-summary').click();assert.equal(await page.locator('.msg.tool:visible').count(),1);return true;});
 await test('narrow bilingual running and final displays stay within viewport, with keyboard expansion',async()=>{
  await page.evaluate(()=>{newChat();setSidebarVisible(false);closeArtifactsPanel();uiLanguage='zh';refreshUILanguage();msgs.replaceChildren();addUser('比较不同材料');});await page.setViewportSize({width:620,height:720});await emit([call('web_search','zh',{query:'硅和锗的晶体结构'.repeat(25)}),call('inspect_structure','zh-calc')]);assert.equal(await page.locator('.activity-category').first().innerText(),'搜索');assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));await shot('activity-running-narrow-zh.png');await page.locator('.activity-summary').focus();await page.keyboard.press('Enter');assert.equal(await page.locator('.activity-process[open]').count(),1);await emit([{type:'llm_delta',text:'最终回答：两个材料的结果分别保留。'},{type:'done'}]);assert.equal(await page.locator('.activity-label').innerText(),'查看过程');assert.equal(await page.locator('#msgs>.msg.agent:visible').count(),1);await page.locator('#chatTitle').click();await shot('activity-final-narrow-zh.png');return true;
 });
 await test('no renderer errors or external research requests',async()=>{assert.deepEqual(browserErrors,[]);assert.deepEqual(externalRequests,[]);return true;});
 }catch(error){checks.push({name:'boot',passed:false,error:error.stack});}finally{if(app)await app.close();await new Promise(resolve=>server.close(resolve));fs.writeFileSync(path.join(out,'results.json'),JSON.stringify({checks,browserErrors,externalRequests},null,2));const failed=checks.filter(c=>!c.passed);console.log(JSON.stringify({passed:checks.length-failed.length,failed:failed.length,out}));if(failed.length)process.exitCode=1;}})();
