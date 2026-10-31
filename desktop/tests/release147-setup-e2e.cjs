/* Production setup HTML/JS/preload in a real hidden Electron window.
 * Windows/WSL IPC is deterministic and isolated: no WSL, UAC, network or user data mutation. */
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {_electron}=require('playwright');
const repo=path.resolve(__dirname,'../..'),release=path.resolve(repo,'..');
const evidence=process.env.PERFUMER_147_SETUP_EVIDENCE||path.join(release,'evidence','independent-setup');
const profile=path.join(release,'profiles','independent-setup-'+Date.now());
fs.mkdirSync(evidence,{recursive:true});fs.mkdirSync(profile,{recursive:true});
const main=path.join(profile,'fixture-main.cjs');
fs.writeFileSync(main,`
const {app,BrowserWindow,ipcMain,session}=require('electron');
app.setPath('userData',${JSON.stringify(profile)});
global.fixtureCalls=[];global.externalRequests=[];global.fixtureGuide=true;global.fixtureStep=1;
global.fixtureQE={state:'not-installed',phase:'idle',running:false};
global.fixtureWait=null;global.fixtureLanguage='en';
const status=()=>({language:global.fixtureLanguage,onboarding:{status:'pending',visible:global.fixtureGuide,step:global.fixtureStep},chat:{configured:false},config:{},checks:{},fields:{},profile:${JSON.stringify(profile)},runtimeState:'included',models:[{name:'Band prediction',status:'included'},{name:'AI relaxation',status:'included'}],qe:global.fixtureQE,materials:{available:false},updates:{enabled:false},relaxUpdates:{enabled:false,state:'disabled'},storage:{path:${JSON.stringify(profile)},canChange:false}});
const handle=(channel,fn)=>ipcMain.handle(channel,async(_,args)=>{global.fixtureCalls.push({channel,args});return fn(args)});
handle('desktop:language',()=>({language:global.fixtureLanguage}));
handle('desktop:set-language',value=>{global.fixtureLanguage=value;for(const w of BrowserWindow.getAllWindows())w.webContents.send('desktop:language',{language:value});return {language:value}});
handle('setup:status',status);
handle('setup:qe-status',()=>global.fixtureQE);
handle('setup:qe-install',()=>{global.fixtureQE={state:'prerequisite',phase:'prerequisites',running:false,error:{code:'WSL_REQUIRED',message:'WSL is not installed. Install Windows support to continue.'},message:'WSL is not installed. Install Windows support to continue.',administratorCommand:'wsl --install --no-distribution'};return global.fixtureQE});
handle('setup:qe-prerequisites',async()=>{global.fixtureQE={state:'prerequisite',phase:'wsl-elevation',running:true,message:'Approve the Windows administrator prompt.'};await new Promise(resolve=>global.fixtureWait=resolve);return global.fixtureQE});
handle('setup:qe-cancel',()=>{global.fixtureQE={state:'prerequisite',phase:'wsl-install',running:false,externalOperationPending:true,message:'Windows setup is still running. Wait and check again.'};global.fixtureWait?.();return global.fixtureQE});
handle('setup:qe-probe',()=>global.fixtureQE);
handle('setup:qe-recheck',()=>global.fixtureQE);
handle('setup:qe-detect',()=>global.fixtureQE);
handle('setup:qe-check',()=>global.fixtureQE);
handle('setup:onboarding',({action,step})=>{if(action==='step')global.fixtureStep=step;return {status:action==='complete'?'completed':'pending',visible:global.fixtureGuide,step:global.fixtureStep}});
for(const name of ['browse','save','verify','link','folder','continue','runtime-check','materials-download','connection','storage-status','storage-choose','storage-migrate','update-status','update-check','update-download','update-select','update-cancel','relax-update-status','relax-update-check','relax-update-download','relax-update-select','relax-update-cancel','relax-update-import','qe-verify','qe-use'])handle('setup:'+name,()=>({}));
handle('desktop:open-setup',()=>({}));
app.whenReady().then(()=>{session.defaultSession.webRequest.onBeforeRequest((details,callback)=>{const external=/^https?:/.test(details.url);if(external)global.externalRequests.push(details.url);callback({cancel:external})});const win=new BrowserWindow({show:false,width:1200,height:900,webPreferences:{preload:${JSON.stringify(path.join(repo,'desktop/preload.cjs'))},contextIsolation:true,backgroundThrottling:false}});win.webContents.on('dom-ready',()=>win.webContents.insertCSS(require('node:fs').readFileSync(${JSON.stringify(path.join(repo,'desktop/chrome.css'))},'utf8')));win.loadFile(${JSON.stringify(path.join(repo,'desktop/setup.html'))})});
`);
let app,page;const checks=[],errors=[],captures=[];
const save=()=>fs.writeFileSync(path.join(evidence,'results.json'),JSON.stringify({mode:'Production setup renderer and preload; injected IPC; hidden Electron; no system installation',profile,checks,errors,captures},null,2));
async function test(name,fn){try{const result=await fn();checks.push({name,passed:true,evidence:result});console.log('PASS '+name)}catch(error){checks.push({name,passed:false,error:error.stack});console.error('FAIL '+name+': '+error.message)}save();}
async function fixture(qe,{finish=false}={}){await app.evaluate((_,{qe,finish})=>{global.fixtureQE=qe;if(finish){global.fixtureWait?.();global.fixtureWait=null}},{qe,finish});}
async function repaint(){await page.evaluate(async()=>paintQE(await window.setup.qeStatus()));}
async function capture(name){if(process.env.PERFUMER_147_CAPTURE!=='1')return;try{await page.screenshot({path:path.join(evidence,name+'.png'),timeout:2500});captures.push({name,captured:true})}catch(error){captures.push({name,captured:false,note:'Hidden-window screenshot was unavailable; DOM validation still ran.',error:error.message})}}
(async()=>{try{
 const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
 app=await _electron.launch({executablePath:path.join(repo,'desktop/node_modules/electron/dist/electron.exe'),args:[main],env,timeout:30000});
 page=await app.firstWindow();page.setDefaultTimeout(8000);page.on('pageerror',error=>errors.push(error.stack||error.message));
 await page.waitForFunction(()=>typeof state!=='undefined'&&state.profile);
 await test('first setup highlights its next action without requiring model or Materials Project keys',async()=>{
   assert(await page.locator('#onboarding').isVisible());
   assert.equal(await page.locator('input[type=password]').count(),0);
   assert.equal(await page.locator('input[id*=api_key]').count(),0);
   assert(!await page.locator('#materials-section').isVisible());
   const next=await page.locator('#guide-next-action').innerText();assert(next.trim(),'First setup must explain what remains and the next action');
   assert.match(await page.locator('#guide-current').innerText(),/Step 1 of 3/);
   const summary=await page.locator('#guide-summary').innerText();assert.match(summary,/required|configure|connect/i);
   const primary=await page.locator('button.primary:visible').count();assert(primary>=1);
   await capture('first-setup-en');
   await page.locator('#guide-next').click();assert.match(await page.locator('#guide-next').innerText(),/skip|without chat/i);
   assert.match(await page.locator('#guide-next-action').innerText(),/connect|endpoint|model/i);
   assert(await page.locator('#chat-api').isVisible());
   await page.locator('#guide-previous').click();
   return {guideStatus:next,visiblePrimaryButtons:primary,summary,explicitSkip:true};
 });
 await test('missing WSL exposes an explicit administrator action and actionable reason',async()=>{
   await page.locator('#qe-install').click();await page.waitForFunction(()=>lastQE.state==='prerequisite');
   assert(await page.locator('#qe-prerequisites').isVisible());
   assert(await page.locator('#qe-prerequisites').isEnabled());
   assert.match(await page.locator('#qe-section').innerText(),/WSL/i);
   return {text:await page.locator('#qe-section').innerText()};
 });
 await test('administrator prompt and WSL installation visibly poll without fabricated percentage',async()=>{
   await page.locator('#qe-prerequisites').click();
   await page.waitForFunction(()=>lastQE.running===true);
   assert(await page.locator('#qe-progress').isVisible());assert.equal(await page.locator('#qe-progress').getAttribute('value'),null);
   assert(await page.locator('#qe-prerequisites').isDisabled());
   const callsBefore=await app.evaluate(()=>global.fixtureCalls.filter(x=>x.channel==='setup:qe-status').length);
   await fixture({state:'prerequisite',phase:'wsl-install',running:true,message:'Installing Windows Subsystem for Linux. Windows does not report a percentage.'});
   await page.waitForFunction(()=>lastQE.phase==='wsl-install');
   const callsAfter=await app.evaluate(()=>global.fixtureCalls.filter(x=>x.channel==='setup:qe-status').length);
   assert(callsAfter>callsBefore);assert.equal(await page.locator('#qe-progress').getAttribute('value'),null);
   await fixture({state:'installing',phase:'wsl-install',running:true,progress:{percent:42.5,source:'wsl-output',label:'wsl-install'},message:'Downloading WSL: 42.5%'});await repaint();
   assert.equal(Number(await page.locator('#qe-progress').getAttribute('value')),42.5);assert.equal(Number(await page.locator('#qe-progress').getAttribute('max')),100);assert.match(await page.locator('#qe-progress-label').innerText(),/42\.5%/);
   await fixture({state:'installing',phase:'wsl-features',running:true,progress:null,message:'Enabling Windows components.'});await repaint();assert.equal(await page.locator('#qe-progress').getAttribute('value'),null);
   await capture('wsl-progress-en');
   return {statusPolls:callsAfter-callsBefore,progressValue:null,text:await page.locator('#qe-section').innerText()};
 });
 await test('Windows restart is distinct from QE readiness and offers an explicit recheck',async()=>{
   await fixture({state:'restart-required',phase:'prerequisites',running:false,restartMayBeRequired:true,windowsRestartRequired:true,message:'Restart Windows, then check WSL and resume QE setup.'},{finish:true});
   await page.waitForFunction(()=>lastQE.state==='restart-required');
   assert(!await page.locator('#qe-progress').isVisible());
   assert.match(await page.locator('#qe-section').innerText(),/restart|reboot/i);
   assert(!await page.locator('#qe-verify').isVisible());
   const buttons=await page.locator('#qe-section button:visible').allInnerTexts();assert(buttons.some(text=>/check|retry|resume/i.test(text)));
   return {visibleActions:buttons};
 });
 await test('failure details remain visible and retry is available in ordinary Settings',async()=>{
   await app.evaluate(({BrowserWindow})=>{global.fixtureGuide=false;BrowserWindow.getAllWindows()[0].webContents.send('desktop:setup-mode',{onboarding:false})});
   await page.waitForFunction(()=>guide===false);
   await fixture({state:'failed',phase:'prerequisites',running:false,error:{code:'UAC_CANCELLED',message:'Windows administrator permission was cancelled. Select Install Windows support and approve the prompt to retry.'},message:'Windows administrator permission was cancelled. Select Install Windows support and approve the prompt to retry.'});await repaint();
   assert(await page.locator('#qe-section').isVisible());assert.match(await page.locator('#qe-section').innerText(),/cancelled|permission/i);
   assert(await page.locator('#qe-install').isEnabled());
   return {text:await page.locator('#qe-section').innerText()};
 });
 await test('workspace introduction belongs only to Models and runtime across repeated category switches',async()=>{
   for(let repeat=0;repeat<3;repeat++)for(const category of ['models','connection','updates','data','advanced']){
     await page.locator('#setup-tab-'+category).click();
     assert.equal(await page.locator('#workspace-section').isVisible(),category==='models');
     assert.equal(await page.locator('#workspace-section').count(),1);
     await page.evaluate(()=>paintLanguage());
     assert.equal(await page.locator('#workspace-section').isVisible(),category==='models');
   }
   await page.locator('#setup-tab-models').click();return {categorySwitches:15,duplicateWorkspaceCards:0};
 });
 await test('canonical model names keep distinct versions in update status and selectors',async()=>{
   await page.locator('#setup-tab-updates').click();
   await page.evaluate(()=>{const release=name=>({current:{label:name,version:'bundled',releaseVersion:'2.0.0'},selected:{label:name,version:'2.1.0'},installed:[{label:name,version:'2.1.0'},{label:name,version:'2.2.0'}]});paintUpdates(release('Perfumer-band model'));paintRelaxUpdates(release('Perfumer-relax model'));});
   for(const prefix of ['update','relax-update']){
     const options=await page.locator('#'+prefix+'-version option').allTextContents();
     assert(options[0].includes('2.0.0'));assert(options[1].includes('2.1.0'));assert(options[2].includes('2.2.0'));
     assert.match(await page.locator('#'+prefix+'-current').innerText(),/2\.0\.0.*2\.1\.0/);
   }
   await page.locator('#setup-tab-models').click();return {distinctVersions:true};
 });
 await test('only measured transfer bytes become determinate progress; later phases reset it',async()=>{
   await fixture({state:'installing',phase:'download',running:true,progress:{bytes:5242880,total:10485760,download:'qe-runtime'}});await repaint();
   assert.equal(Number(await page.locator('#qe-progress').getAttribute('value')),5242880);
   assert.equal(Number(await page.locator('#qe-progress').getAttribute('max')),10485760);
   assert.match(await page.locator('#qe-progress-label').innerText(),/50%/);
   await fixture({state:'installing',phase:'packages',running:true,progress:null,message:'Preparing QE packages in the managed distribution.'});await repaint();
   assert.equal(await page.locator('#qe-progress').getAttribute('value'),null);
   assert(!/50%/.test(await page.locator('#qe-progress-label').innerText()));
   await fixture({state:'ready',phase:'ready',running:false,active:true,message:'SCF verification passed.'});await repaint();
   assert(!await page.locator('#qe-progress').isVisible());assert(await page.locator('#qe-verify').isVisible());
   return {measuredBytes:5242880,indeterminateAfterDownload:true,verifiedReady:true};
 });
 await test('Chinese setup keeps readable status and no page errors or external requests',async()=>{
   await page.locator('#language').selectOption('zh');await page.waitForFunction(()=>language==='zh');
   assert.match(await page.locator('#qe-status').innerText(),/就绪|可用|完成/);
   assert.deepEqual(errors,[]);assert.deepEqual(await app.evaluate(()=>global.externalRequests),[]);
   return {status:await page.locator('#qe-status').innerText()};
 });
 }catch(error){checks.push({name:'boot',passed:false,error:error.stack})}finally{save();if(app)await app.close();const failed=checks.filter(item=>!item.passed);console.log(JSON.stringify({passed:checks.length-failed.length,failed:failed.length,evidence}));if(failed.length)process.exitCode=1}
})();
