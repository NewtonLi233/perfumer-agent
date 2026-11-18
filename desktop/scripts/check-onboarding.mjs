/** Isolated source desktop UI check. No model downloads or external API calls. */
import {_electron as electron} from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
const desktop=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const output=path.join(desktop,'test-results','onboarding-'+Date.now());fs.mkdirSync(output,{recursive:true});
const profile=path.join(output,'isolated-profile'),onboardingFile=path.join(profile,'desktop-onboarding.json');
const env={...process.env,PERFUMER_DESKTOP_DATA_DIR:profile};delete env.ELECTRON_RUN_AS_NODE;
const checks=[],errors=[];let app;
async function until(fn,label,timeout=30000){const deadline=Date.now()+timeout;while(Date.now()<deadline){const value=await fn();if(value)return value;await delay(80);}throw Error('Timed out: '+label);}
const pass=label=>{checks.push(label);console.log('PASS '+label);};
// A fresh profile takes its language from the system locale (app.getLocale()). The check pins the locale of its own
// Electron with Chromium's --lang switch, so it reads the same on an English or a Chinese Windows.
async function launch(locale='en-US'){
  app=await electron.launch({args:['--lang='+locale,desktop],cwd:desktop,env,timeout:60000});
  app.on('window',page=>page.on('pageerror',error=>errors.push(error.message)));
  return until(()=>app.windows().find(page=>page.url().startsWith('http://127.0.0.1:')),'workspace');
}
async function setup(){const page=await until(()=>app.windows().find(page=>page.url().endsWith('/setup.html')),'setup');await page.locator('#model-cards .model-card').first().waitFor({state:'attached'});return page;}
async function visibleWindows(){return app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().filter(win=>win.isVisible()).map(win=>win.webContents.getURL()));}
async function settingsWindow(){const page=await until(()=>app.windows().find(page=>page.url().includes('view=settings')),'settings window');await page.locator('#modal').waitFor({state:'visible'});return page;}
async function closed(){await until(async()=>!(await visibleWindows()).some(url=>url.includes('view=settings')),'settings window closed');}
async function stop(){if(app){await app.close();app=null;}}
// A button that closes its own window may report the page closed before the click returns; the caller then checks the window went.
const closing=error=>{if(!/has been closed/.test(error.message))throw error;};
// The guide's Later and Finish buttons close the guide from the main process. The click can then stay without an
// answer from the closing page: it gets five seconds, and the saved onboarding state shows whether it took effect.
const leaving=error=>{if(!/has been closed|Timeout \d+ms exceeded/.test(error.message))throw error;};
const onboardingState=()=>{try{return JSON.parse(fs.readFileSync(onboardingFile,'utf8'));}catch{return {};}};
const savedLanguage=()=>JSON.parse(fs.readFileSync(path.join(profile,'data','config.json'))).ui_language;
const nativeMenu=()=>app.evaluate(({Menu})=>Menu.getApplicationMenu().items[0].label);
try{
  let workspace=await launch();let guide=await setup();
  assert.equal(await guide.locator('#onboarding').isVisible(),true);
  assert.equal(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(win=>win.webContents.getURL().endsWith('/setup.html')).isModal()),false);
  assert.equal(await workspace.locator('#desktop-chrome [data-menu="file"]').innerText(),'File');
  const initial=await guide.evaluate(()=>window.setup.status());
  assert.ok(['included','missing'].includes(initial.runtimeState));assert.equal(initial.updates.enabled,false);
  assert.equal(initial.chat.context,131072);assert.equal(initial.chat.mode,'auto');
  pass('Fresh profile opens non-modal guide, leaves scientific imports idle and keeps 128K Auto');
  await guide.locator('#language').selectOption('zh');
  await guide.waitForFunction(()=>document.documentElement.lang==='zh');
  await workspace.waitForFunction(()=>document.documentElement.lang==='zh');
  assert.equal(await workspace.locator('#desktop-chrome [data-menu="file"]').innerText(),'文件');
  assert.equal(await guide.locator('#page-title').innerText(),'首次配置');
  assert.equal(await app.evaluate(({Menu})=>Menu.getApplicationMenu().items[0].label),'文件');
  await workspace.evaluate(()=>window.perfumerDesktop.openAbout());
  const about=await until(()=>app.windows().find(page=>page.url().endsWith('/about.html')),'about');
  await about.waitForFunction(()=>document.documentElement.lang==='zh');
  assert.equal(await about.locator('#desktop-chrome [data-menu]').count(),0);
  const aboutInfo=await about.evaluate(()=>window.perfumerDesktop.aboutInfo());assert.equal(aboutInfo.language,'zh');
  assert.equal(await workspace.evaluate(async()=>{try{await window.perfumerDesktop.aboutInfo();return false;}catch{return true;}}),true);
  pass('Chinese synchronizes across web, desktop titlebar, native menus, setup and restricted About');
  await about.screenshot({path:path.join(output,'about-zh.png')});await about.locator('#desktop-chrome [data-action="close"]').click().catch(closing);
  await until(()=>!app.windows().some(page=>page.url().endsWith('/about.html')),'about closed');
  await guide.locator('#language').selectOption('en');await workspace.waitForFunction(()=>document.documentElement.lang==='en');
  // Since 1.5.4 Settings is its own window with categories; the workspace buttons open it. A language chosen there is
  // previewed in every window and on the native menu; Save keeps it, Cancel or closing the window returns to the saved one.
  const lang=page=>page.evaluate(()=>document.documentElement.lang);
  const everywhere=async value=>{await guide.waitForFunction(v=>document.documentElement.lang===v,value);await workspace.waitForFunction(v=>document.documentElement.lang===v,value);
    assert.equal(await workspace.locator('#desktop-chrome [data-menu="file"]').innerText(),value==='zh'?'文件':'File');await until(async()=>(await nativeMenu())===(value==='zh'?'文件':'File'),'native menu '+value);};
  const previewChinese=async()=>{await workspace.locator('#btnCfg').click();const page=await settingsWindow();
    await page.locator('#settings-tab-language').click();await page.locator('#cf_ui_language').selectOption('zh');
    await page.waitForFunction(()=>document.documentElement.lang==='zh');assert.equal(await page.locator('#settingsTitle').innerText(),'设置');
    await everywhere('zh');assert.equal(savedLanguage(),'en');return page;};
  let settings=await previewChinese();
  await settings.locator('#cfCancel').click().catch(closing);await closed();
  await everywhere('en');assert.equal(savedLanguage(),'en');
  settings=await previewChinese();
  await settings.locator('#desktop-chrome .chrome-lights [data-action="close"]').click().catch(closing);await closed();
  await everywhere('en');assert.equal(savedLanguage(),'en');
  pass('Settings-window language preview reaches every window and the native menu; Cancel or the window control restores the saved language without persisting it');
  settings=await previewChinese();
  await settings.locator('#cfSave').click().catch(closing);await closed();await delay(800);
  assert.equal(savedLanguage(),'zh');assert.equal(await lang(guide),'zh');assert.equal(await lang(workspace),'zh');assert.equal(await nativeMenu(),'文件');
  await guide.locator('#language').selectOption('en');await everywhere('en');await until(()=>savedLanguage()==='en','saved English');
  pass('Saving a language in the Settings window keeps it in every window');
  await guide.locator('#step-2').click();await guide.locator('#chat-api').click();
  // The connection action opens Settings in its own window.
  settings=await settingsWindow();
  assert.ok(!(await visibleWindows()).some(url=>url.endsWith('/setup.html')));
  assert.equal(JSON.parse(fs.readFileSync(onboardingFile)).status,'deferred');
  assert.equal(JSON.parse(fs.readFileSync(onboardingFile)).step,2);
  pass('Connection action opens the Settings window and persists deferred step without blocking');
  await settings.locator('#cfCancel').click().catch(closing);await closed();
  await workspace.evaluate(()=>window.perfumerDesktop.openSetup({onboarding:true}));
  await guide.locator('#context-open').click();settings=await settingsWindow();
  assert.equal(await settings.evaluate(()=>document.querySelector('#settingsTabs [aria-selected=true]')?.id),'settings-tab-context');
  await settings.locator('#cfCancel').click().catch(closing);await closed();
  await workspace.evaluate(()=>window.perfumerDesktop.openSetup({onboarding:true}));
  await guide.screenshot({path:path.join(output,'guide-en.png')});
  // Later saves the deferred state again; the state was already deferred here, so its time stamp shows the save.
  const before=onboardingState().updatedAt;
  await guide.locator('#guide-later').click({timeout:5000}).catch(leaving);
  await until(()=>{const state=onboardingState();return state.status==='deferred'&&state.updatedAt!==before;},'Set up later saved');
  await stop();workspace=await launch();await delay(600);
  assert.ok(!app.windows().some(page=>page.url().endsWith('/setup.html')));
  pass('Set up later survives restart and does not reopen the guide');
  await workspace.evaluate(()=>window.perfumerDesktop.openSetup({onboarding:true}));guide=await setup();
  await guide.locator('#step-3').click();await guide.locator('#guide-finish').click({timeout:5000}).catch(leaving);
  await until(()=>onboardingState().status==='completed','onboarding completed');
  await stop();workspace=await launch();await delay(600);
  assert.ok(!app.windows().some(page=>page.url().endsWith('/setup.html')));
  await workspace.evaluate(()=>window.perfumerDesktop.openSetup({onboarding:false}));guide=await setup();
  // The component manager groups its sections into categories; model updates are their own category.
  assert.equal(await guide.locator('#onboarding').isVisible(),false);assert.equal(await guide.locator('#setup-tab-updates').isVisible(),true);
  await guide.locator('#setup-tab-updates').click();assert.equal(await guide.locator('#updates-section').isVisible(),true);
  assert.equal(await guide.locator('#update-check').isDisabled(),true);
  await guide.locator('#language').selectOption('zh');await guide.screenshot({path:path.join(output,'components-zh.png')});
  await guide.locator('#desktop-chrome [data-action="close"]').click().catch(closing);assert.equal(await workspace.locator('#desktop-chrome').isVisible(),true);
  pass('Completion persists, settings can reopen the guide, and top-right close preserves workspace');
  await stop();
  // An existing profile lacking an onboarding record is an upgrade, not first use.
  const existingProfile=path.join(output,'existing-profile');fs.mkdirSync(path.join(existingProfile,'data'),{recursive:true});
  const existingConfig={...JSON.parse(fs.readFileSync(path.join(profile,'data','config.json'))),context_length:65536,context_mode:'manual',ui_language:'en'};
  fs.writeFileSync(path.join(existingProfile,'data','config.json'),JSON.stringify(existingConfig));
  env.PERFUMER_DESKTOP_DATA_DIR=existingProfile;workspace=await launch();await delay(600);
  assert.ok(!app.windows().some(page=>page.url().endsWith('/setup.html')));
  const saved=JSON.parse(fs.readFileSync(path.join(existingProfile,'data','config.json')));assert.equal(saved.context_length,65536);assert.equal(saved.context_mode,'manual');
  pass('Existing profile upgrade stays quiet and preserves manual context configuration');
  await stop();
  // The pinned English above is the check's choice; the product's default for a fresh profile is the system locale.
  env.PERFUMER_DESKTOP_DATA_DIR=path.join(output,'chinese-locale-profile');workspace=await launch('zh-CN');guide=await setup();
  await guide.waitForFunction(()=>document.documentElement.lang==='zh');
  await workspace.waitForFunction(()=>document.querySelector('#desktop-chrome [data-menu="file"]')?.innerText==='文件');assert.equal(await nativeMenu(),'文件');
  pass('A fresh profile starts in the system language (Chinese locale gives Chinese guide, titlebar and native menus)');
  assert.deepEqual(errors,[]);fs.writeFileSync(path.join(output,'report.json'),JSON.stringify({ok:true,checks,errors,profile,output},null,2));
  console.log('Report: '+path.join(output,'report.json'));
}catch(error){fs.writeFileSync(path.join(output,'report.json'),JSON.stringify({ok:false,checks,errors,error:error.stack,profile,output},null,2));throw error;}
finally{await stop();}
