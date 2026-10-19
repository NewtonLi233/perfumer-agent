/* Real Electron renderer, local fixtures, isolated profile, and no external requests. */
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const {_electron}=require('playwright');
const repo=path.resolve(__dirname,'../..'),out=process.env.PERFUMER_UI_TEST_ROOT||path.join(require('node:os').tmpdir(),'perfumer-result-downloads-'+Date.now());
fs.mkdirSync(out,{recursive:true});
const config={...JSON.parse(fs.readFileSync(path.join(repo,'agent/perfumer/config.example.json'),'utf8')),ui_language:'en',model:'fixture-model',provider:'custom'};
const structure=(name,formula='Si')=>({name,formula,lattice:[[4,0,0],[0,4,0],[0,0,4]],sites:[{element:formula,frac:[0,0,0]},{element:formula,frac:[.25,.25,.25]}]});
const band=name=>({input_structure:structure(name),eigenvalues_ev:[[[-2,-1,1,2],[-1.8,-.9,1.2,2.3],[-2,-1,1,2]]],kpath_x:[0,.5,1],highsym_labels:{G:[0],X:[2]},structure_fingerprint:'fingerprint-'+name});
const result=(id,name,data,extra={})=>({type:'tool_result',name,call_id:id,run_id:'fixture-run',status:'completed',result:data,...extra});
const events=[
  {type:'user',text:'Review the saved scientific results'},
  result('structure','inspect_structure',{structure:structure('Silicon structure'),artifact_urls:{structure:'/artifacts/downloads/silicon.json',cif:'/artifacts/downloads/silicon.cif'}}),
  result('relax','relax_structure',{relaxed_structure:structure('Relaxed silicon'),trajectory:[{step:0,max_force:.1,energy:-10},{step:1,max_force:.02,energy:-10.1}],converged:true,artifact_urls:{structure:'/artifacts/downloads/relaxed.json',output:'/artifacts/downloads/relax.log',runner:'/artifacts/downloads/relax-run.json'}}),
  result('empty','inspect_structure',{structure:structure('No downloadable files')}),
  result('failed','relax_structure',{relaxed_structure:structure('Partial silicon'),trajectory:[{step:0,max_force:.1,energy:-10}],converged:false,artifact_urls:{structure:'/artifacts/downloads/partial.json',output:'/artifacts/downloads/partial.log'}},{status:'failed',isError:true}),
  result('band','predict_band_structure',{...band('Silicon bands'),artifact_urls:{structure:'/artifacts/downloads/band-structure.json',band:'/artifacts/downloads/bands.json',unsafe:'javascript:alert(1)',external:'https://example.test/result.json',slash:'/artifacts//example.test/file',space:'/artifacts/downloads/bad file.json'}}),
  {type:'done',run:{id:'fixture-run',status:'completed',started_at:1000,ended_at:9000,elapsed_ms:8000}}
];
const sessions={downloads:{id:'downloads',title:'Download disclosure fixture',events,run:events.at(-1).run}};
let state={selectedSession:null,selectedResults:{},revision:0},app,page;const checks=[],errors=[];
const send=(res,value,status=200)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));};
const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');let body='';for await(const chunk of req)body+=chunk;
  if(url.pathname==='/api/config')return send(res,config);
  if(url.pathname==='/api/ui-state'){if(req.method==='POST'){const patch=JSON.parse(body);if(Object.hasOwn(patch,'selectedSession'))state.selectedSession=patch.selectedSession;for(const [id,value] of Object.entries(patch.selectedResults||{})){if(value===null)delete state.selectedResults[id];else state.selectedResults[id]=value;}state.revision++;}return send(res,state);}
  if(url.pathname==='/api/sessions'||url.pathname==='/api/archives')return send(res,Object.values(sessions).map(({events,...session})=>session));
  if(url.pathname.startsWith('/api/sessions/'))return send(res,sessions[url.pathname.split('/').at(-1)]);
  if(url.pathname==='/api/material-library'||url.pathname==='/api/runtime')return send(res,{available:false});
  if(url.pathname.startsWith('/api/'))return send(res,{});
  if(url.pathname.startsWith('/artifacts/downloads/candidates/'))return setTimeout(()=>send(res,band(url.pathname.includes('candidate-02')?'candidate-02':'candidate-01')),200);
  const filename=path.resolve(repo,url.pathname==='/'?'agent/perfumer/web/index.html':'agent/perfumer'+url.pathname);
  if(!filename.startsWith(repo+path.sep)||!fs.existsSync(filename)){res.writeHead(404);return res.end();}
  res.writeHead(200,{'content-type':filename.endsWith('.html')?'text/html':filename.endsWith('.css')?'text/css':filename.endsWith('.js')?'application/javascript':'application/octet-stream'});fs.createReadStream(filename).pipe(res);
});
async function test(name,fn){try{const evidence=await fn();checks.push({name,passed:true,evidence});console.log('PASS '+name);}catch(error){checks.push({name,passed:false,error:error.stack});console.error('FAIL '+name+' '+error.message);}fs.writeFileSync(path.join(out,'results.json'),JSON.stringify({checks,errors},null,2));}
async function screenshot(name){await page.mouse.move(4,4);await page.waitForTimeout(300);await page.screenshot({path:path.join(out,name+'.png')});}
async function selectCall(id){await page.evaluate(id=>selectResult(resultStore.records.find(record=>record.callId===id).id),id);}
async function assertCollapsed(count){assert.equal(await page.locator('#resultIdentity > details.result-record-details').count(),1);assert.equal(await page.locator('#resultIdentity > details.result-record-details').getAttribute('open'),null);assert.equal(await page.locator('#resultDownloads a').count(),count);assert.equal(await page.locator('#rescol a:visible').count(),0);}
(async()=>{try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin='http://127.0.0.1:'+server.address().port,main=path.join(out,'test-main.cjs');
  fs.writeFileSync(main,`const {app,BrowserWindow,session}=require('electron');app.setPath('userData',${JSON.stringify(path.join(out,'profile-'+Date.now()))});app.whenReady().then(()=>{session.defaultSession.webRequest.onBeforeRequest((details,done)=>{const u=new URL(details.url);done({cancel:!['127.0.0.1','localhost'].includes(u.hostname)&&!['data:','about:','devtools:'].includes(u.protocol)});});const w=new BrowserWindow({show:false,width:1400,height:950,webPreferences:{contextIsolation:true,backgroundThrottling:false}});w.loadURL(${JSON.stringify(origin)}).then(()=>w.showInactive());});`);
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;app=await _electron.launch({executablePath:path.join(repo,'desktop/node_modules/electron/dist/electron.exe'),args:[main],env});page=await app.firstWindow();page.setDefaultTimeout(15000);page.on('pageerror',error=>errors.push(error.message));
  await page.waitForFunction(()=>typeof currentConfig!=='undefined'&&currentConfig.model==='fixture-model');
  await test('saved band files are inside the collapsed calculation record with unsafe URLs rejected',async()=>{
    await page.evaluate(()=>loadSession('downloads'));await selectCall('band');await assertCollapsed(2);
    assert.match(await page.locator('#resultIdentity').innerText(),/Silicon bands/);assert.equal(await page.locator('#resultIdentity summary').innerText(),'Calculation record details');
    const links=await page.locator('#resultDownloads a').evaluateAll(nodes=>nodes.map(a=>({href:a.getAttribute('href'),rel:a.rel,target:a.target,insideDetails:!!a.closest('.result-record-details')})));
    assert(links.every(link=>link.insideDetails&&link.rel.includes('noopener')&&link.rel.includes('noreferrer')&&link.target==='_blank'));
    await screenshot('band-downloads-collapsed-en');return links;
  });
  await test('native keyboard disclosure reveals files and same-record redraw retains the choice',async()=>{
    await page.locator('#resultIdentity summary').focus();await page.keyboard.press('Enter');assert.equal(await page.locator('#resultDownloads a:visible').count(),2);
    await page.evaluate(()=>refreshResultPicker());assert.equal(await page.locator('#resultDownloads a:visible').count(),2);await screenshot('band-downloads-expanded-en');
    await page.locator('#resultIdentity summary').focus();await page.keyboard.press('Space');await assertCollapsed(2);return {keyboard:'Enter opens, Space closes',sameRecordRetained:true};
  });
  await test('structure, relaxation and partial-failure files reset closed on material selection and stay bound',async()=>{
    const evidence=[];for(const [id,count,fragment] of [['structure',2,'silicon'],['relax',3,'relax'],['failed',2,'partial']]){
      await selectCall(id);await assertCollapsed(count);await page.locator('#resultIdentity summary').click();assert.equal(await page.locator('#resultDownloads a:visible').count(),count);
      const links=await page.locator('#resultDownloads a').evaluateAll(nodes=>nodes.map(a=>a.getAttribute('href')));assert(links.every(link=>link.includes(fragment)));evidence.push({id,links});
    }return evidence;
  });
  await test('records without downloadable files have no empty downloads section',async()=>{
    await selectCall('empty');assert.equal(await page.locator('#resultDownloads a').count(),0);assert.equal(await page.locator('#resultDownloads').getAttribute('hidden'),'');
    await page.locator('#resultIdentity summary').click();assert.equal(await page.locator('#resultDownloads').isVisible(),false);assert(!/Download/.test(await page.locator('#resultIdentity').innerText()));return true;
  });
  await test('candidate lazy loading preserves closed details and candidate-specific file binding',async()=>{
    await page.evaluate(()=>{const candidates=['candidate-01','candidate-02'].map(id=>({candidate_id:id,formula:'Si',screen_status:'predicted',structure_path:'candidates/'+id+'.json',structure:{name:id,formula:'Si',lattice:[[4,0,0],[0,4,0],[0,0,4]],sites:[{element:'Si',frac:[0,0,0]},{element:'Si',frac:[.25,.25,.25]}]}}));handleEvent({type:'tool_call',name:'generate_material_candidates',call_id:'candidates'});handleEvent({type:'tool_result',name:'generate_material_candidates',call_id:'candidates',result:{candidates,downloads:candidates.flatMap(({candidate_id:id})=>['.json','-bands.json','.cif'].map(ext=>({path:'candidates/'+id+ext,filename:id+ext,url:'/artifacts/downloads/candidates/'+id+ext})))}});selectResult(resultStore.records.find(record=>record.candidateId==='candidate-01').id);});
    await assertCollapsed(3);await page.waitForFunction(()=>lastBand?.input_structure?.name==='candidate-01');await assertCollapsed(3);
    await page.locator('#resultIdentity summary').click();const first=await page.locator('#resultDownloads a').evaluateAll(nodes=>nodes.map(a=>a.getAttribute('href')));assert(first.every(link=>link.includes('candidate-01')));
    await page.evaluate(()=>selectResult(resultStore.records.find(record=>record.candidateId==='candidate-02').id));await assertCollapsed(3);await page.locator('#resultIdentity summary').click();
    await page.waitForFunction(()=>lastBand?.input_structure?.name==='candidate-02');assert.equal(await page.locator('#resultDownloads a:visible').count(),3);const second=await page.locator('#resultDownloads a').evaluateAll(nodes=>nodes.map(a=>a.getAttribute('href')));assert(second.every(link=>link.includes('candidate-02')));return {first,second};
  });
  await test('Chinese narrow results retain accessible downloads without horizontal overflow',async()=>{
    await page.setViewportSize({width:760,height:780});await page.evaluate(()=>{uiLanguage='zh';refreshUILanguage();setSidebarVisible(false);selectedResult.artifacts['晶体计算记录-'+('long-filename-'.repeat(15))+'.json']='/artifacts/downloads/candidates/candidate-02-record.json';selectResult(selectedResult.id);openArtifacts();});
    assert.equal(await page.locator('#resultIdentity summary').innerText(),'计算记录详情');assert.equal(await page.locator('#resultDownloads a:visible').count(),4);
    await page.locator('#resultDownloads').scrollIntoViewIfNeeded();assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    assert(await page.locator('#resultDownloads').evaluate(node=>[...node.querySelectorAll('a')].every(a=>a.getBoundingClientRect().right<=node.getBoundingClientRect().right+1)));
    await screenshot('candidate-downloads-expanded-zh-narrow');return {longFilenameWraps:true};
  });
  await test('final-answer download links remain visible in chat and outside the result disclosure',async()=>{
    await page.setViewportSize({width:1400,height:950});await page.evaluate(()=>{uiLanguage='en';refreshUILanguage();const row=addAgent('en');setAgent(row,'Completed. [Download result](/artifacts/downloads/final-result.json)');});
    const link=page.locator('.msg.agent .md a[href="/artifacts/downloads/final-result.json"]');assert.equal(await link.count(),1);assert(await link.isVisible());assert.equal(await link.evaluate(node=>!!node.closest('.result-record-details')),false);return true;
  });
  await test('reload restores material selection closed and new chat preserves the downloads host for future results',async()=>{
    await selectCall('structure');await page.locator('#resultIdentity summary').click();await page.evaluate(()=>PerfumerSelection.flush());await page.reload();await page.waitForFunction(()=>selectedResult?.callId==='structure');await assertCollapsed(2);
    await page.evaluate(()=>newChat());assert.equal(await page.locator('#resultDownloads').count(),1);assert.equal(await page.locator('#resultDownloads a').count(),0);assert.equal(await page.locator('#resultDownloads').isVisible(),false);
    await page.evaluate(()=>loadSession('downloads'));await selectCall('band');await assertCollapsed(2);return {restoredClosed:true,newChatAndNextSessionSafe:true};
  });
  await test('no uncaught browser errors',async()=>{assert.deepEqual(errors,[]);return true;});
}catch(error){checks.push({name:'boot',passed:false,error:error.stack});}finally{
  if(app)await app.close();await new Promise(resolve=>server.close(resolve));fs.writeFileSync(path.join(out,'results.json'),JSON.stringify({checks,errors},null,2));const failures=checks.filter(check=>!check.passed);console.log(JSON.stringify({passed:checks.length-failures.length,failed:failures.length,out}));if(failures.length)process.exitCode=1;
}})();
