import {_electron as electron} from 'playwright';
import fs from 'node:fs';import path from 'node:path';import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';import {setTimeout as delay} from 'node:timers/promises';
const desktop=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const output=path.join(desktop,'test-results','window-bounds-'+Date.now()),profile=path.join(output,'profile');fs.mkdirSync(path.join(profile,'data'),{recursive:true});
fs.writeFileSync(path.join(profile,'data','config.json'),JSON.stringify({builtin:false,model:'REPLACE_WITH_YOUR_MODEL',base_url:'http://127.0.0.1:9/v1',context_length:131072,context_mode:'auto',ui_language:'en'}));
const env={...process.env,PERFUMER_DESKTOP_DATA_DIR:profile};delete env.ELECTRON_RUN_AS_NODE;
const report={output,checks:[],observations:[]};let app;
async function until(fn){for(let i=0;i<200;i++){const result=await fn();if(result)return result;await delay(50);}throw Error('Timed out waiting for window');}
const inspect=()=>app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().map(w=>({url:w.webContents.getURL(),bounds:w.getBounds(),normal:w.getNormalBounds(),maximized:w.isMaximized(),modal:w.isModal(),movable:w.isMovable(),resizable:w.isResizable()})));
try{
  app=await electron.launch({args:[desktop],cwd:desktop,env});const page=await until(()=>app.windows().find(p=>p.url().startsWith('http:')));
  await app.evaluate(({BrowserWindow,screen})=>{const main=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().startsWith('http:')),a=screen.getDisplayMatching(main.getBounds()).workArea;main.setBounds({x:a.x+50,y:a.y+45,width:Math.min(1200,a.width-100),height:Math.min(850,a.height-90)});});
  for(const maximized of [false,true]){
    if(maximized){await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().startsWith('http:')).maximize());await delay(200);}
    const baseline=(await inspect()).find(w=>w.url.startsWith('http:'));
    for(const childFile of ['about.html','setup.html']){
      await page.evaluate(file=>file==='about.html'?window.perfumerDesktop.openAbout():window.perfumerDesktop.openSetup({onboarding:false}),childFile);
      const child=await until(()=>app.windows().find(p=>p.url().endsWith('/'+childFile)));await child.locator('#desktop-chrome').waitFor();await delay(150);
      const before=(await inspect()).find(w=>w.url.endsWith('/'+childFile));
      assert.equal(await child.locator('#desktop-chrome [data-menu]').count(),0,'Secondary chrome contains menus');
      const expected=await app.evaluate(({BrowserWindow,screen},file)=>{const main=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().startsWith('http:')),w=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().endsWith('/'+file)),p=main.getBounds(),b=w.getBounds(),a=screen.getDisplayMatching(p).workArea;return {x:Math.max(a.x,Math.min(a.x+a.width-b.width,Math.round(p.x+(p.width-b.width)/2))),y:Math.max(a.y,Math.min(a.y+a.height-b.height,Math.round(p.y+(p.height-b.height)/2)))};},childFile);
      assert.equal(before.bounds.x,expected.x);assert.equal(before.bounds.y,expected.y);
      const geometry=await app.evaluate(({BrowserWindow,screen},file)=>{const w=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().endsWith('/'+file)),a=screen.getDisplayMatching(w.getBounds()).workArea,b=w.getBounds();const desired={x:a.x+25,y:a.y+25,width:Math.min(b.width+30,a.width-50),height:Math.min(b.height+20,a.height-50)};w.setBounds(desired);return {workArea:a,desired};},childFile);
      await delay(120);const moved=(await inspect()).find(w=>w.url.endsWith('/'+childFile));
      await child.screenshot({path:path.join(output,(maximized?'max-':'normal-')+childFile+'.png')});
      await child.locator('#desktop-chrome [data-action="close"]').click();await until(()=>!app.windows().some(p=>p.url().endsWith('/'+childFile)));await delay(150);
      const after=(await inspect()).find(w=>w.url.startsWith('http:'));report.observations.push({childFile,maximized,baseline,before,moved,after,geometry});
      assert.deepEqual(after.bounds,baseline.bounds,'Main native bounds changed after '+childFile);assert.equal(after.maximized,baseline.maximized);assert.deepEqual(moved.bounds,geometry.desired);assert.ok(before.movable&&before.resizable&&!before.modal);
      report.checks.push(childFile+' preserves '+(maximized?'maximized':'normal')+' main native bounds and can move/resize');
    }
  }
  report.ok=true;
}catch(error){report.ok=false;report.error=error.stack;throw error;}
finally{fs.writeFileSync(path.join(output,'report.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));await app?.close();}
