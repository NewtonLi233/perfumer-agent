/* 1.5.6 workspace interface in the actual Electron renderer: the run-process timeline, a step that did not succeed,
   the band pane, the result picker, the relaxation pane and the smallest window. Local fixtures only. */
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const {_electron}=require('playwright');
const repo=path.resolve(__dirname,'../..'),out=process.env.PERFUMER_UI_TEST_ROOT||path.join(require('node:os').tmpdir(),'perfumer-workspace-interface-'+Date.now());fs.mkdirSync(out,{recursive:true});
const profile=path.join(out,'profile-'+Date.now()),config={...JSON.parse(fs.readFileSync(path.join(repo,'agent/perfumer/config.example.json'),'utf8')),ui_language:'en',model:'interface-fixture',provider:'custom'};

/* ---------- fixtures ---------- */
const structure=(formula,sites)=>({name:'structure',formula,lattice:[[4,0,0],[0,4,0],[0,0,4]],sites:sites.map((element,index)=>({element,frac:[index/4,index/4,index/4]}))});
// Twelve bands per k point, six of them occupied. The valence band maximum (+0.200 eV in the model's own energies)
// and the conduction band minimum are both at the first point of the path, Γ.
const levels=(top,bottom)=>[-12,-7,-6.5,-3,-2,top,bottom,3,4,5,6,7];
const path7=[[.2,.843],[-.4,1.6],[-1.1,2.2],[-.7,1.9],[-.5,1.4],[-.9,2],[-1.3,2.4]];
const band=(formula,sites,extra={})=>({model_version:'Perfumer-band model',convention:'vb',energy_reference:'shared_vbm_zero',n_spin:1,geometry_source:'unrelaxed input',
  input_structure:structure(formula,sites),eigenvalues_ev:[path7.map(([top,bottom])=>levels(top,bottom))],kpath_x:[0,.5,1,1.5,2,2.5,3],highsym_labels:{G:[0],X:[2],W:[4],K:[6]},
  structure_fingerprint:'fp-'+formula,calculation_parameters:{kpath_source:'ASE automatic'},...extra});
const spin=band('AsGa',['Ga','As'],{n_spin:2});spin.eigenvalues_ev=[spin.eigenvalues_ev[0],path7.map(([top,bottom])=>levels(top-.05,bottom+.1))];
const relaxed=band('MoS2',['Mo','S','S'],{geometry_source:'QE-relaxed'});
const relaxation=(formula,sites,qe)=>({converged:!!qe?.length,ai_converged:true,refinement_run:true,input_structure:structure(formula,sites),relaxed_structure:structure(formula,sites),
  trajectory:[{step:0,phase:'ai',energy_ev:-10,fmax_ev_per_A:.42},{step:1,phase:'ai',energy_ev:-10.2,fmax_ev_per_A:.12}],
  phases:[{id:'ai',name:'Perfumer-relax model',steps:1,converged:true,fmax_target_ev_per_A:.15},{id:'qe',name:'QE / PBE / BFGS',steps:qe?.length?1:0,converged:!!qe?.length,fmax_target_ev_per_A:.05}],
  qe:{converged:!!qe?.length,trajectory:qe||[]},fmax_final_ev_per_A:qe?.at(-1)?.fmax_ev_per_A??null,fmax_target_ev_per_A:.05});
const tooSmall='BAND_CELL_TOO_SMALL: this Si2 cell has 8 valence electrons, which fill 4 bands. Perfumer-band model predicts the six highest occupied and six lowest empty bands, so a cell needs at least 12 valence electrons.';
const call=(run,id,name,args,at)=>({type:'tool_call',run_id:run,name,call_id:id,arguments:JSON.stringify(args),timestamp:at});
const result=(run,id,name,data,at,extra={})=>({type:'tool_result',run_id:run,name,call_id:id,result:data,timestamp:at,...extra});
const turn=(run,start,text,body,status,seconds,closing=[])=>[{type:'run_status',run_id:run,run:{id:run,status:'running',started_at:start,ended_at:null}},{type:'user',run_id:run,text},...body,...closing,
  {type:'done',run_id:run,status,run:{id:run,status,started_at:start,ended_at:start+seconds*1000,elapsed_ms:seconds*1000}}];
const T=1794880000000;
const events=[
  // Turn 1, as 1.5.5 and later record it: one step did not succeed, the assistant answered, the run completed.
  ...turn('r1',T,'Predict GaAs, GaAs with two spin channels, and the silicon primitive cell.',[
    call('r1','gaas','predict_band_structure',{structure_spec:'GaAs',use_relaxed:false},T+1000),result('r1','gaas','predict_band_structure',band('AsGa',['Ga','As']),T+13400),
    call('r1','spin','predict_band_structure',{structure_spec:'GaAs',use_relaxed:false,n_spin:2},T+14000),result('r1','spin','predict_band_structure',spin,T+24000),
    call('r1','si','predict_band_structure',{structure_spec:'Si',use_relaxed:false},T+25000),result('r1','si','predict_band_structure',{},T+33000,{isError:true,status:'failed',summary:'The tool failed; see the error record for details.',raw_summary:tooSmall}),
    {type:'llm_delta',run_id:'r1',text:'GaAs is done; the silicon primitive cell is too small for the band model.'}],'completed',34),
  // Turn 2, as 1.5.4 saved it: the same kind of turn was marked failed although the assistant answered.
  ...turn('r2',T+100000,'Relax GaAs.',[
    call('r2','stalled','relax_structure',{structure_spec:'GaAs'},T+101000),result('r2','stalled','relax_structure',relaxation('AsGa',['Ga','As'],null),T+116000,{status:'failed'}),
    {type:'llm_delta',run_id:'r2',text:'The relaxation ended.'},{type:'llm_delta',run_id:'r2',text:'\n\n[Download all conversation results (ZIP)](/api/sessions/interface/results.zip)\n'}],'failed',17),
  // Turn 3: a relaxation that converged in Quantum ESPRESSO, then bands of the relaxed structure.
  ...turn('r3',T+200000,'Relax the MoS2 layer and predict its bands.',[
    call('r3','relax','relax_structure',{structure_spec:'uploads/MoS2_slab.json'},T+201000),
    result('r3','relax','relax_structure',relaxation('MoS2',['Mo','S','S'],[{step:0,phase:'qe',energy_ev:-5,fmax_ev_per_A:.18},{step:1,phase:'qe',energy_ev:-5.1,fmax_ev_per_A:.01}]),T+292000),
    call('r3','relaxed-band','predict_band_structure',{structure_spec:'uploads/MoS2_slab.json',use_relaxed:true},T+293000),result('r3','relaxed-band','predict_band_structure',relaxed,T+304000),
    {type:'llm_delta',run_id:'r3',text:'The relaxation converged.'}],'completed',105),
  // Turn 4: the run itself failed; no answer followed the error.
  ...turn('r4',T+400000,'Search for a reference.',[
    call('r4','search','inspect_structure',{structure_spec:'uploads/missing.cif'},T+401000),result('r4','search','inspect_structure',{},T+402000,{isError:true,status:'failed',raw_summary:'STRUCTURE_NOT_FOUND: uploads/missing.cif is not a file in this conversation.'}),
    {type:'error',run_id:'r4',message:'The model request failed.'}],'failed',3),
  // Turn 5: candidates.
  ...turn('r5',T+500000,'Replace S with Se.',[
    call('r5','batch','generate_material_candidates',{structure_spec:'uploads/MoS2_slab.json'},T+501000),
    result('r5','batch','generate_material_candidates',{input_structure:structure('MoS2',['Mo','S','S']),candidate_count:2,candidates:['01','02'].map((id,index)=>({candidate_id:'candidate-'+id,formula:index?'MoSSe':'MoS2',screen_status:'predicted',
      structure_path:'candidate-runs/c/candidate-'+id+'.json',structure:structure(index?'MoSSe':'MoS2',index?['Mo','S','Se']:['Mo','S','S']),prediction:band(index?'MoSSe':'MoS2',index?['Mo','S','Se']:['Mo','S','S'])}))},T+511000),
    {type:'llm_delta',run_id:'r5',text:'Two candidates.'}],'completed',12),
];
events.forEach((event,index)=>{event.seq=index+1;});
const sessions={interface:{id:'interface',title:'Interface fixture',events,run:events.at(-1).run}};
let state={selectedSession:null,selectedResults:{},revision:0},app,page;const checks=[],browserErrors=[];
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
async function test(name,fn){try{const evidence=await fn();checks.push({name,passed:true,evidence});console.log('PASS '+name);}catch(error){checks.push({name,passed:false,error:error.stack});console.error('FAIL '+name+' '+error.message);}fs.writeFileSync(path.join(out,'results.json'),JSON.stringify({checks,browserErrors},null,2));}
async function shot(file){await page.mouse.move(5,5);await page.waitForTimeout(250);const png=await app.evaluate(async({BrowserWindow})=>(await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString('base64'));fs.writeFileSync(path.join(out,file),Buffer.from(png,'base64'));}
const language=async value=>{await page.evaluate(value=>{uiLanguage=value;currentConfig.ui_language=value;refreshUILanguage();},value);await page.waitForTimeout(250);};
const pick=async id=>{await page.evaluate(id=>selectResult(resultStore.records.find(record=>record.callId===id||record.candidateId===id).id),id);await page.waitForTimeout(450);};
const labels=()=>page.locator('.activity-process .activity-heading').evaluateAll(nodes=>nodes.map(node=>node.innerText.replace(/\s+/g,' ').trim()));
const openGroup=async index=>{await page.evaluate(index=>{document.querySelectorAll('.activity-process').forEach((group,position)=>{group.open=position===index;});},index);await page.waitForTimeout(150);};
const rowOf=id=>page.locator(`.msg.tool[data-call-id="${id}"]`);
const colour=(locator,property='color')=>locator.evaluate((node,property)=>getComputedStyle(node)[property],property);
(async()=>{try{
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin='http://127.0.0.1:'+server.address().port;
 const main=path.join(out,'test-main.cjs');fs.writeFileSync(main,`const{app,BrowserWindow}=require('electron');app.setPath('userData',${JSON.stringify(profile)});app.whenReady().then(()=>{const w=new BrowserWindow({show:false,width:1280,height:800,useContentSize:true,webPreferences:{contextIsolation:true,backgroundThrottling:false}});w.loadURL(${JSON.stringify(origin)}).then(()=>w.showInactive());});`);
 const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;app=await _electron.launch({executablePath:path.join(repo,'desktop/node_modules/electron/dist/electron.exe'),args:[main],env});page=await app.firstWindow();page.setDefaultTimeout(10000);page.on('pageerror',error=>browserErrors.push(error.stack||error.message));
 await page.waitForFunction(()=>typeof currentConfig!=='undefined'&&currentConfig.model==='interface-fixture');
 await page.setViewportSize({width:1280,height:800});await page.evaluate(()=>loadSession('interface'));await page.waitForFunction(()=>curSession==='interface'&&!document.querySelector('#msgs').classList.contains('replay'));

 await test('the run header says what happened: completed with unsuccessful steps, or failed',async()=>{
  const english=await labels();
  assert.deepEqual(english,['Completed · 1 unsuccessful · View activity 3 steps ›','Completed · 1 unsuccessful · View activity 1 step ›','View activity 2 steps ›','Failed · View activity 1 step ›','View activity 1 step ›']);
  const dividers=await page.locator('.conversation-divider .conversation-time').allInnerTexts();
  assert.deepEqual(dividers,['Worked for 0:34','Worked for 0:17','Worked for 1:45','Failed 0:03','Worked for 0:12'],'A turn saved as failed that the assistant answered is a completed turn; a run that ended in an error stays failed');
  await language('zh');const chinese=await labels();
  assert.deepEqual(chinese.slice(0,4),['已完成 · 1 项未成功 · 查看过程 3 项 ›','已完成 · 1 项未成功 · 查看过程 1 项 ›','查看过程 2 项 ›','执行失败 · 查看过程 1 项 ›']);await language('en');return {english,chinese,dividers};
 });
 await test('each step is a timeline row with its material, its duration and its result in full',async()=>{
  await openGroup(0);const row=rowOf('gaas');
  assert.equal(await row.locator('.tname').innerText(),'Perfumer-band model · GaAs');assert.equal(await row.locator('.tdur').innerText(),'12 s');
  const summary=await row.locator('.tsum').innerText();assert.match(summary,/^Band gap 0\.643 eV, direct \(semiconductor\)\. Valence band maximum: band 6, Γ; conduction band minimum: band 7, Γ\.$/);
  assert.deepEqual(await row.locator('.tsum').evaluate(node=>[getComputedStyle(node).whiteSpace,getComputedStyle(node).textOverflow,node.scrollWidth<=node.clientWidth+1]),['normal','clip',true],'The result sentence wraps instead of being cut off');
  assert.equal(await row.locator('.tick').innerText(),'✓');assert.equal(await colour(row.locator('.tick'),'backgroundColor'),'rgb(29, 29, 31)');
  // Rows of the other, closed groups are read by their text content.
  assert.equal(await rowOf('relax').locator('.tname').textContent(),'Perfumer-relax model → Quantum ESPRESSO · MoS₂');assert.equal(await rowOf('relax').locator('.tdur').textContent(),'1 min 31 s');
  assert.equal(await rowOf('batch').locator('.tname').textContent(),'Generate and compare hypothetical crystals · MoS₂');
  // One card: the rows share a surface and a rail, with no gap between consecutive steps.
  const card=await page.locator('.activity-process[open] .activity-history').evaluate(node=>({radius:getComputedStyle(node).borderRadius,rows:[...node.children].map(child=>Math.round(child.getBoundingClientRect().top))}));
  assert.equal(card.radius,'14px');assert.equal(card.rows.length,3);await shot('timeline-en.png');
  await language('zh');assert.equal(await row.locator('.tdur').innerText(),'12 秒');assert.match(await row.locator('.tsum').innerText(),/^带隙 0\.643 eV，直接带隙（半导体）。/);await shot('timeline-zh.png');await language('en');return {summary,card};
 });
 await test('a step that did not succeed has a red dot, its cause, the next step and the raw message folded away',async()=>{
  const row=rowOf('si');assert.equal(await row.getAttribute('data-outcome'),'failed');assert.equal(await row.locator('.tick').innerText(),'×');
  assert.equal(await colour(row.locator('.tick'),'backgroundColor'),'rgb(215, 0, 21)');assert.equal(await colour(row.locator('.tsum')),'rgb(180, 35, 24)');
  assert.equal(await row.locator('.tname').innerText(),'Perfumer-band model · Si');
  assert.equal(await row.locator('.tsum').innerText(),'The Si₂ cell has 8 valence electrons; Perfumer-band model needs at least 12 (six occupied bands).');
  assert.equal(await row.locator('.tnext').innerText(),'Next: Use a cell with more atoms, for example a 2×2×2 supercell.');
  assert.equal(await row.locator('.tool-raw').isVisible(),false,'The raw message is inside the closed row');
  await row.locator('.tool-log>summary').click();assert.equal(await row.locator('.tool-raw>summary').innerText(),'Raw message');assert.equal(await row.locator('.tool-raw .tool-error').isVisible(),false);
  await row.locator('.tool-raw>summary').click();assert.match(await row.locator('.tool-raw .tool-error').innerText(),/^BAND_CELL_TOO_SMALL: this Si2 cell has 8 valence electrons/);await shot('step-error-en.png');
  await language('zh');assert.equal(await row.locator('.tsum').innerText(),'Si₂ 晶胞只有 8 个价电子，Perfumer-band model 需要至少 12 个（6 条占据带）。');
  assert.equal(await row.locator('.tnext').innerText(),'下一步：换用原子更多的晶胞，例如 2×2×2 超胞。');assert.equal(await row.locator('.tool-raw>summary').innerText(),'原始信息');
  assert.equal(await row.locator('.tool-raw').count(),1,'Changing the language does not repeat the raw message');await shot('step-error-zh.png');await language('en');
  // Saved by 1.5.4: Quantum ESPRESSO was started and returned no step.
  await openGroup(1);const stalled=rowOf('stalled');assert.equal(await stalled.getAttribute('data-outcome'),'failed');
  assert.equal(await stalled.locator('.tsum').innerText(),'Quantum ESPRESSO did not start, so there is no relaxation result.');
  assert.match(await stalled.locator('.tnext').innerText(),/^Next: Check the Quantum ESPRESSO installation in Settings > Dependencies & models/);return true;
 });
 await test('a running step shows a spinner, its elapsed time and its live progress, closed and opened',async()=>{
  await page.evaluate(()=>{newChat();msgs.replaceChildren();addUser('Relax the stretched layer.');const now=Date.now();
   handleEvent({type:'run_status',run:{id:'live',status:'running',started_at:now-42000,ended_at:null}});
   // The structure was fetched from the web: the service stores it under an identifier that is not part of its name.
   handleEvent({type:'tool_call',name:'inspect_structure',call_id:'live-inspect',arguments:'{"structure_spec":"web_sources/b886c655-2a3e-4703-ac75-268c55f3d40b-hBN_parent.cif"}',timestamp:now-42000});
   handleEvent({type:'tool_result',name:'inspect_structure',call_id:'live-inspect',result:{formula:'B2N2',reduced_formula:'BN',n_atoms:4,layer_count:2},timestamp:now-40000});
   handleEvent({type:'tool_call',name:'relax_structure',call_id:'live-relax',arguments:'{"structure_spec":"web_sources/b886c655-2a3e-4703-ac75-268c55f3d40b-hBN_parent.cif"}',timestamp:now-39000});
   handleEvent({type:'status',call_id:'live-relax',text:'QE ionic evaluation 3: !    total energy              =    -185.53724416 Ry'});});
  const live=page.locator('.activity-current');assert.equal(await live.count(),1);assert.equal(await live.getAttribute('data-latest-call-id'),'live-relax');
  assert((await live.getAttribute('class')).includes('working'));assert.equal(await page.locator('.activity-label').innerText(),'Activity');
  assert.equal(await live.locator('.activity-current-title').innerText(),'Perfumer-relax model → Quantum ESPRESSO · hBN_parent','The title names the file, without the identifier it is stored under');
  // In a wide conversation the messages form a centred column; the run process is part of that column.
  await page.setViewportSize({width:1700,height:900});await page.waitForTimeout(400);
  const column=await page.evaluate(()=>{const edges=selector=>{const box=document.querySelector(selector).getBoundingClientRect();return [Math.round(box.left),Math.round(box.right)];};
   return {divider:edges('#msgs .conversation-divider'),group:edges('#msgs .activity-process'),pill:edges('#msgs .activity-heading')[0],card:edges('#msgs .activity-latest'),messages:edges('#msgs')};});
  assert.deepEqual(column.group,column.divider,'The run-process group has the edges of the message column');assert.deepEqual(column.card,column.divider);assert.equal(column.pill,column.divider[0]);
  assert(column.divider[0]-column.messages[0]>150,'The column is centred, well inside the conversation: '+JSON.stringify(column));await shot('running-wide-en.png');
  await page.setViewportSize({width:1280,height:800});await page.waitForTimeout(400);
  assert.match(await live.locator('.activity-current-time').innerText(),/^(39|4\d) s$/);
  assert.equal(await live.locator('.activity-current-status').innerText(),'Quantum ESPRESSO: energy evaluation 3, -185.53724416 Ry.');
  assert.equal(await live.locator('.activity-mark').evaluate(node=>getComputedStyle(node,'::after').animationName),'spin');await shot('running-en.png');
  const before=await live.locator('.activity-current-time').innerText();await page.waitForTimeout(2200);await page.evaluate(()=>paintToolClocks());
  assert.notEqual(await live.locator('.activity-current-time').innerText(),before,'The elapsed time advances while the step runs');
  await page.locator('.activity-summary').click();assert.equal(await page.locator('.activity-current:visible').count(),0);
  const running=rowOf('live-relax');assert((await running.locator('.stepline').getAttribute('class')).includes('working'));
  assert.equal(await running.locator('.tsum').innerText(),'Quantum ESPRESSO: energy evaluation 3, -185.53724416 Ry.');assert.match(await running.locator('.tdur').innerText(),/^4\d s$/);
  assert.equal(await rowOf('live-inspect').locator('.tdur').innerText(),'2 s');assert.equal(await rowOf('live-inspect').locator('.tname').innerText(),'Inspect actual atoms and layers · BN');await shot('running-open-en.png');
  await page.evaluate(()=>{const now=Date.now();handleEvent({type:'tool_result',name:'relax_structure',call_id:'live-relax',result:{converged:false,refinement_run:false,ai_converged:false,phases:[{id:'ai',steps:30}],input_structure:{formula:'B2N2'}},timestamp:now});
   handleEvent({type:'llm_delta',text:'The model phase has not reached its force target.'});handleEvent({type:'done',run:{id:'live',status:'completed',started_at:now-42000,ended_at:now,elapsed_ms:42000}});});
  assert.equal(await running.getAttribute('data-outcome'),'unconverged');assert.equal(await running.locator('.tick').textContent(),'!');assert.equal(await colour(running.locator('.tick'),'backgroundColor'),'rgb(255, 159, 10)');
  assert.equal(await page.locator('.working').count(),0);assert.equal(await page.locator('.activity-label').innerText(),'View activity');
  assert.equal(await running.locator('.tname').textContent(),'Perfumer-relax model → Quantum ESPRESSO · BN');
  assert.deepEqual(await page.evaluate(()=>['#msgs .activity-process','#msgs .msg.agent','#msgs .conversation-divider'].map(selector=>Math.round(document.querySelector(selector).getBoundingClientRect().left))).then(edges=>new Set(edges).size),1,'The group, the answer and the divider start at the same edge');
  await page.evaluate(()=>{busy=false;updateRun(null);return loadSession('interface');});await page.waitForFunction(()=>curSession==='interface'&&!document.querySelector('#msgs').classList.contains('replay'));return true;
 });
 await test('the result picker names every calculation in one scheme, in both languages',async()=>{
  await page.evaluate(()=>showPane('p-band'));await pick('gaas');
  const options=()=>page.locator('#resultSelect option').allInnerTexts();
  assert.deepEqual(await options(),['1. GaAs — Band prediction · unrelaxed','2. GaAs — Band prediction · two spin channels · unrelaxed','5. MoS₂ · MoS2_slab — Band prediction · QE-relaxed','6. MoS₂ · Candidate 01','7. MoSSe · Candidate 02']);
  await language('zh');assert.deepEqual(await options(),['1. GaAs — 能带预测 · 未弛豫','2. GaAs — 能带预测 · 双自旋 · 未弛豫','5. MoS₂ · MoS2_slab — 能带预测 · QE 弛豫结构','6. MoS₂ · 候选 01','7. MoSSe · 候选 02']);
  await page.evaluate(()=>showPane('p-relax'));assert.deepEqual(await options(),['3. GaAs — 结构弛豫 · 失败','4. MoS₂ · MoS2_slab — 结构弛豫']);await language('en');await page.evaluate(()=>showPane('p-band'));await pick('relaxed-band');
  // The heading, the source and the record details take two compact lines under the picker.
  const head=await page.evaluate(()=>{const box=node=>node.getBoundingClientRect(),identity=document.querySelector('#resultIdentity'),label=document.querySelector('#resultSelectLabel');
   return {title:identity.querySelector('.result-head strong').textContent,status:identity.querySelector('.result-status').textContent,height:Math.round(box(identity).height),labelHeight:Math.round(box(label).height),
    sameLine:Math.abs(box(identity.querySelector('.result-identity-fields')).top-box(identity.querySelector('.result-record-details')).top)<4,fields:[...identity.querySelectorAll('.result-identity-fields dt,.result-identity-fields dd')].slice(0,2).map(node=>node.textContent)};});
  assert.equal(head.title,'MoS₂ · MoS2_slab');assert.equal(head.status,'Completed');assert.deepEqual(head.fields,['Source','uploads/MoS2_slab.json']);assert(head.sameLine,'Source and record details share the second line');
  assert(head.height<=56,'Two compact lines, not '+head.height+' px');assert(head.labelHeight<=1,'The selected tab names the list; the label stays for assistive technology');
  assert.equal(await page.locator('#resultSelectLabel').innerText(),'Select band result');
  await pick('gaas');assert.equal(await page.locator('#resultIdentity > .result-identity-fields').textContent(),'','A source that only repeats the name is not listed');return head;
 });
 await test('the band pane has one headline, one line of facts and a plot that is whole at 1280×800',async()=>{
  await pick('gaas');await page.waitForTimeout(500);
  assert.equal(await page.locator('.band-headline').textContent(),'0.643 eV · direct gap · semiconductor');
  const facts=await page.locator('.band-facts span').evaluateAll(nodes=>nodes.map(node=>[node.querySelector('small').textContent,node.querySelector('b').textContent]));
  assert.deepEqual(facts,[['VBM','band 6, Γ'],['CBM','band 7, Γ'],['Gap wavelength','1928 nm'],['Path','Γ–X–W–K (7 k-points)'],['Energy zero','VBM (model value +0.200 eV)']]);
  const layout=await page.evaluate(()=>{const pane=document.querySelector('#p-band'),wrap=document.querySelector('#bandswrap').getBoundingClientRect(),chart=echarts.getInstanceByDom(document.getElementById('bandchart')),option=chart.getOption();
   const marks=option.series.flatMap(series=>series.markPoint?.data||[]).map(mark=>({name:mark.label.formatter,position:mark.label.position,pixel:chart.convertToPixel({seriesIndex:0},mark.coord)}));
   return {scroll:[pane.scrollHeight,pane.clientHeight],wrap:[Math.round(wrap.top),Math.round(wrap.bottom),Math.round(wrap.height)],viewport:innerHeight,axis:option.yAxis[0].name,marks,gridLeft:option.grid[0].left};});
  assert(layout.scroll[0]<=layout.scroll[1]+1,'The band pane does not scroll: '+layout.scroll);assert(layout.wrap[1]<=layout.viewport,'The plot ends inside the window');assert(layout.wrap[2]>=320,'The plot keeps a useful height: '+layout.wrap[2]);
  assert.equal(layout.axis,'E − E{sub|VBM} (eV)');
  assert.deepEqual(layout.marks.map(mark=>[mark.name,mark.position]),[['VBM','right'],['CBM','right']],'Both edges are at Γ on the left axis; their labels point into the plot');
  assert(layout.marks.every(mark=>Math.abs(mark.pixel[0]-layout.gridLeft)<2),'The markers themselves stay on their k point');await shot('band-en.png');
  await pick('spin');await page.waitForTimeout(500);
  assert.deepEqual(await page.locator('.band-facts span').first().evaluate(node=>[node.querySelector('small').textContent,node.querySelector('b').textContent]),['Scope','Both spin channels together']);
  assert.match(await page.locator('#band-spin-note').innerText(),/^Spin up ↑: Band gap 0\.643 eV, direct \(semiconductor\)\./);
  const spinLayout=await page.evaluate(()=>{const pane=document.querySelector('#p-band'),wrap=document.querySelector('#bandswrap').getBoundingClientRect();return {scroll:[pane.scrollHeight,pane.clientHeight],bottom:Math.round(wrap.bottom),viewport:innerHeight};});
  assert(spinLayout.scroll[0]<=spinLayout.scroll[1]+1&&spinLayout.bottom<=spinLayout.viewport,'With two spin channels the plot is still whole: '+JSON.stringify(spinLayout));
  await language('zh');await pick('gaas');assert.equal(await page.locator('.band-headline').textContent(),'0.643 eV · 直接带隙 · 半导体');
  assert.deepEqual(await page.locator('.band-facts span').evaluateAll(nodes=>nodes.slice(-2).map(node=>[node.querySelector('small').textContent,node.querySelector('b').textContent])),[['路径','Γ–X–W–K（7 个 k 点）'],['能量零点','价带顶（模型原值 +0.200 eV）']]);
  await shot('band-zh.png');await language('en');return layout;
 });
 await test('the relaxation pane says in red when Quantum ESPRESSO did not start',async()=>{
  await page.evaluate(()=>showPane('p-relax'));await pick('stalled');
  assert.equal(await page.locator('#relaxsummary strong').innerText(),'Quantum ESPRESSO did not start');assert.equal(await colour(page.locator('#relaxsummary strong')),'rgb(180, 35, 24)');
  assert.match(await page.locator('#relaxsummary span').innerText(),/Check the Quantum ESPRESSO installation in Settings > Dependencies & models, then relax again\.$/);
  const chart=await page.evaluate(()=>{const option=echarts.getInstanceByDom(document.getElementById('relaxchart')).getOption();return {target:option.series[0].markLine.data[0].yAxis};});
  assert.equal(chart.target,.15,'The first phase shows its force target line');await shot('relax-not-started-en.png');
  await language('zh');assert.equal(await page.locator('#relaxsummary strong').innerText(),'Quantum ESPRESSO 没有启动成功');assert.match(await page.locator('#relaxsummary span').innerText(),/设置 > 依赖与模型/);await language('en');
  await pick('relax');assert.equal(await page.locator('#relaxsummary strong').innerText(),'QE converged');assert.notEqual(await colour(page.locator('#relaxsummary strong')),'rgb(180, 35, 24)');return chart;
 });
 await test('in the smallest window the tabs fit: the selected one keeps its text, the others show icons with tooltips',async()=>{
  const measure=()=>page.evaluate(()=>{const bar=document.querySelector('#artabs');return {scroll:bar.scrollWidth,client:bar.clientWidth,compact:bar.classList.contains('compact'),
   tabs:[...bar.querySelectorAll('.atab')].map(tab=>({on:tab.classList.contains('on'),text:tab.querySelector('span').getClientRects().length>0,icon:tab.querySelector('svg').getClientRects().length>0,title:tab.title,label:tab.getAttribute('aria-label')}))};});
  await page.evaluate(()=>showPane('p-band'));const evidence={};
  // The Chinese labels fit at 1280 px; the longer English ones need a wider window.
  for(const [code,names,roomy] of [['zh',['能带','晶体结构','弛豫','原子位移','原始数据'],{width:1280,height:800}],['en',['Band structure','Crystal structure','Relaxation','Atomic displacement','Raw data'],{width:1800,height:900}]]){
   await language(code);await page.setViewportSize(roomy);await page.waitForTimeout(500);const wide=await measure();evidence[code]=wide;
   assert.equal(wide.compact,false,code+': with room every tab keeps its text');assert(wide.tabs.every(tab=>tab.text));
   await page.setViewportSize({width:1024,height:700});await page.waitForTimeout(500);const narrow=await measure();
   assert(narrow.scroll<=narrow.client+1,code+': the tab row has no horizontal scrollbar: '+narrow.scroll+' > '+narrow.client);assert.equal(narrow.compact,true);
   assert.deepEqual(narrow.tabs.map(tab=>tab.text),narrow.tabs.map(tab=>tab.on),code+': only the selected tab shows its text');assert(narrow.tabs.every(tab=>tab.icon));
   assert.deepEqual(narrow.tabs.map(tab=>tab.title),names);assert.deepEqual(narrow.tabs.map(tab=>tab.label),names);
   await page.locator('.atab[data-pane="p-struct"]').click();await page.waitForTimeout(300);const moved=await measure();
   assert.deepEqual(moved.tabs.map(tab=>tab.text),[false,true,false,false,false]);assert(moved.scroll<=moved.client+1);
   assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));await shot('narrow-'+code+'.png');
   await page.locator('.atab[data-pane="p-band"]').click();await page.setViewportSize(roomy);await page.waitForTimeout(500);
   assert.equal((await measure()).compact,false,code+': the labels return when there is room');
  }
  await page.setViewportSize({width:1280,height:800});await language('en');return evidence;
 });
 await test('no renderer errors',async()=>{assert.deepEqual(browserErrors,[]);return true;});
 }catch(error){checks.push({name:'boot',passed:false,error:error.stack});console.error('FAIL boot '+error.message);}finally{if(app)await app.close();await new Promise(resolve=>server.close(resolve));fs.writeFileSync(path.join(out,'results.json'),JSON.stringify({checks,browserErrors},null,2));const failed=checks.filter(check=>!check.passed);console.log(JSON.stringify({passed:checks.length-failed.length,failed:failed.length,out}));if(failed.length)process.exitCode=1;}})();
