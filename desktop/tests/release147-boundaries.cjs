/* Independent persistence/import and Windows-restart guard checks.
 * This script never dispatches an LLM, WSL, elevated process or real profile action. */
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const root=path.resolve(__dirname,'../..'),release=path.resolve(root,'..');
const profile=path.join(release,'profiles','independent-boundaries-'+Date.now()),evidence=path.join(release,'evidence');
fs.mkdirSync(profile,{recursive:true});fs.mkdirSync(evidence,{recursive:true});
const checks=[];
async function test(name,fn){try{checks.push({name,passed:true,evidence:await fn()});console.log('PASS '+name)}catch(error){checks.push({name,passed:false,error:error.stack});console.error('FAIL '+name+': '+error.message)}}
(async()=>{
const B=await import(pathToFileURL(path.join(root,'agent/perfumer/src/run-budget.mjs')));
const P=await import(pathToFileURL(path.join(root,'agent/perfumer/src/portable.mjs')));
const W=require('../wsl-prerequisites.cjs'),QE=require('../qe-installer.cjs');
const context={systemPrompt:'Fixture only',messages:[{role:'user',content:'Inspect the saved result.'}],tools:[]};
let crashBudget;
await test('unsettled request reservation survives export/import and runtime restart without a refund',()=>{
 const original=B.createRunBudget({state:B.newRunBudget({requestLimit:3,tokenLimit:100000})});original.reserve(context,1024);crashBudget=original.state;
 const session={id:'independent_import',title:'Independent preserved task',messages:[],events:[],run:{id:'original-run',status:'running',budget:crashBudget}};
 const workspace=path.join(profile,'original');fs.mkdirSync(workspace);fs.writeFileSync(path.join(workspace,'result.txt'),'saved result');
 const packed=P.exportSessionBundle(session,workspace),sessionsRoot=path.join(profile,'sessions'),workspacesRoot=path.join(profile,'workspaces');
 const result=P.importSessionBundle(packed,{sessionsRoot,workspacesRoot});
 const imported=JSON.parse(fs.readFileSync(path.join(sessionsRoot,result.id+'.json')));
 assert.equal(imported.run.status,'interrupted');assert.equal(imported.run.id,'original-run');assert.deepEqual(imported.run.budget,crashBudget);
 const retried=B.prepareRunBudget(imported.run);assert.deepEqual(retried,crashBudget);assert.equal(retried.pending.length,1);
 return {requestsStarted:retried.requests_started,tokensCharged:retried.tokens_charged,pendingReservations:retried.pending.length,importDidNotResume:true};
});
await test('cancel/failure/restart retry retains counters; completed task explicitly opens a new task ledger',()=>{
 for(const status of ['failed','cancelled','interrupted'])assert.deepEqual(B.prepareRunBudget({id:'retry',status,budget:crashBudget}),crashBudget);
 const complete=B.prepareRunBudget({id:'complete',status:'completed',budget:crashBudget});assert.equal(complete.requests_started,0);assert.equal(complete.tokens_charged,0);assert.notEqual(complete.task_id,crashBudget.task_id);
 return {retryStatuses:['failed','cancelled','interrupted'],completedStartsNewTask:true};
});
await test('budget-stopped import preserves explicit continuation gate and accumulated counters',()=>{
 const state={...crashBudget,requests_started:3,request_limit:3,stopped_reason:'requests'};
 const session={id:'independent_stopped',title:'Independent stopped task',messages:[],events:[],run:{id:'stopped-run',status:'budget_stopped',budget:state}};
 const workspace=path.join(profile,'stopped-original');fs.mkdirSync(workspace);
 const result=P.importSessionBundle(P.exportSessionBundle(session,workspace),{sessionsRoot:path.join(profile,'sessions'),workspacesRoot:path.join(profile,'workspaces')});
 const imported=JSON.parse(fs.readFileSync(path.join(profile,'sessions',result.id+'.json')));
 assert.throws(()=>B.prepareRunBudget(imported.run),error=>error.code==='RUN_BUDGET_CONTINUE_REQUIRED');
 assert.throws(()=>B.prepareRunBudget(imported.run,'stale-run'),error=>error.code==='RUN_CHANGED');
 const continued=B.prepareRunBudget(imported.run,'stopped-run');assert.equal(continued.requests_started,3);assert.equal(continued.tokens_charged,state.tokens_charged);assert.equal(continued.task_id,state.task_id);assert.equal(continued.grants,2);assert.equal(continued.request_limit,3+B.DEFAULT_RUN_REQUEST_LIMIT);
 return {ordinaryRetryBlocked:true,staleContinueBlocked:true,newAllowanceRequests:B.DEFAULT_RUN_REQUEST_LIMIT,preservedRequests:3};
});
await test('partial provider usage cannot refund output or ignore already reported input charges',()=>{
 const budget=B.createRunBudget({state:B.newRunBudget({requestLimit:3,tokenLimit:100000})});
 const ticket=budget.reserve(context,1024);
 budget.settle(ticket,{role:'assistant',content:[{type:'text',text:'The provider omitted its output usage.'}],stopReason:'stop',usage:{input:15000,output:0}});
 assert.equal(budget.state.actual_requests,0);assert.equal(budget.state.estimated_requests,1);assert(budget.state.tokens_charged>=15000);
 return {chargedAtLeastKnownUsage:15000,estimatedRequests:1};
});
await test('a stale worker PID from a previous Windows boot never blocks check or migration',()=>{
 const dataDir=path.join(profile,'wsl-data'),installer=QE.createInstaller({dataDir,platform:'win32',python:path.join(profile,'fixture-python.exe')});
 fs.mkdirSync(installer.root,{recursive:true});
 const receipt=path.join(installer.root,'worker.json'),job={receipt,stdout:path.join(installer.root,'out.log'),stderr:path.join(installer.root,'err.log'),launcherPid:process.pid,bootTime:W.bootTime()-3600000};
 fs.writeFileSync(receipt,JSON.stringify({state:'running',phase:'wsl-install',pid:process.pid}));fs.writeFileSync(installer.stateFile,JSON.stringify({state:'installing',phase:'wsl-install',wslJob:job}));
 assert.equal(W.jobSnapshot(job).running,false);assert.equal(installer.status().running,false);assert.doesNotThrow(()=>installer.assertIdleForMigration());
 job.bootTime=W.bootTime();fs.writeFileSync(installer.stateFile,JSON.stringify({state:'installing',phase:'wsl-install',wslJob:job}));
 assert.equal(installer.status().running,true);assert.throws(()=>installer.assertIdleForMigration());
 return {reusedPIDAfterBootIgnored:true,currentBootWorkerBlocksMigration:true};
});
await test('elevated helper source is bounded to fixed commands and preserves literal path characters',()=>{
 const job={receipt:path.join(profile,"quoted ' receipt.json"),stdout:path.join(profile,'out.log'),stderr:path.join(profile,'err.log'),stdin:path.join(profile,'stdin')};
 const launcher=W.elevationScript(job),encoded=/'-EncodedCommand','([^']+)'/.exec(launcher)?.[1];assert(encoded);
 const worker=Buffer.from(encoded,'base64').toString('utf16le');assert(worker.includes("quoted '' receipt.json"));assert(!/--unregister|--shutdown|Restart-Computer|Remove-Item/.test(worker));assert.match(worker,/--no-distribution/);assert.match(worker,/-WindowStyle Hidden/);
 fs.writeFileSync(path.join(evidence,'independent-wsl-launcher.ps1'),launcher);fs.writeFileSync(path.join(evidence,'independent-wsl-worker.ps1'),worker);
 return {encodedFixedWorker:true,systemRestartNotInvoked:true,sourcePreparedForParserOnly:true};
});
fs.writeFileSync(path.join(evidence,'independent-boundaries.json'),JSON.stringify({profile,checks,noRealModelOrSystemCalls:true},null,2));
if(checks.some(item=>!item.passed))process.exitCode=1;
})();
