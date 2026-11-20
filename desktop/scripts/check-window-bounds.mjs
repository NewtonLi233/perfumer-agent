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
// Windows keeps a window in whole physical pixels. At fractional display scaling (125 %, 150 % ...) Electron keeps the
// requested position but reports a frameless window a few DIP larger than requested (1080x900 reads back as 1082x904 at
// 150 %), so centring the reported size is not what the placement rule did. Hidden probe windows of the same kind tell
// which requested sizes Windows reports as the child's size; the child must sit exactly where the rule centres one of them.
// At integer scaling only the reported size itself qualifies, which is the exact check this script always made.
const PROBE_SPAN=8;
function placementCandidates(file){
  return app.evaluate(({BrowserWindow,screen},{file,span})=>{
    const all=BrowserWindow.getAllWindows(),main=all.find(w=>w.webContents.getURL().startsWith('http:')),w=all.find(w=>w.webContents.getURL().endsWith('/'+file));
    const p=main.getBounds(),b=w.getBounds(),display=screen.getDisplayMatching(p),a=display.workArea;
    const centre=(start,extent,areaStart,areaExtent,size)=>Math.max(areaStart,Math.min(areaStart+areaExtent-size,Math.round(start+(extent-size)/2)));
    const probe=bounds=>{const win=new BrowserWindow({...bounds,show:false,frame:false,roundedCorners:true,accentColor:false,skipTaskbar:true,parent:main});const result=win.getBounds();win.destroy();return result;};
    const x=[],y=[];
    for(let less=0;less<=span;less++){
      const width=b.width-less,height=b.height-less;
      if(width>0){const left=centre(p.x,p.width,a.x,a.width,width),seen=probe({x:left,y:b.y,width,height:b.height});if(seen.x===left&&seen.width===b.width)x.push({requested:width,x:left});}
      if(height>0){const top=centre(p.y,p.height,a.y,a.height,height),seen=probe({x:b.x,y:top,width:b.width,height});if(seen.y===top&&seen.height===b.height)y.push({requested:height,y:top});}
    }
    return {scaleFactor:display.scaleFactor,parent:p,child:b,workArea:a,x,y};
  },{file,span:PROBE_SPAN});
}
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
      const placement=await placementCandidates(childFile);
      assert.deepEqual(placement.child,before.bounds,'Child bounds changed while probing');
      if(Number.isInteger(placement.scaleFactor)){assert.deepEqual(placement.x.map(c=>c.requested),[before.bounds.width]);assert.deepEqual(placement.y.map(c=>c.requested),[before.bounds.height]);}
      assert.ok(placement.x.some(c=>c.x===before.bounds.x),childFile+' is not horizontally centred on the workspace: '+JSON.stringify(placement));
      assert.ok(placement.y.some(c=>c.y===before.bounds.y),childFile+' is not vertically centred on the workspace: '+JSON.stringify(placement));
      const geometry=await app.evaluate(({BrowserWindow,screen},file)=>{const main=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().startsWith('http:')),w=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().endsWith('/'+file)),a=screen.getDisplayMatching(w.getBounds()).workArea,b=w.getBounds();const desired={x:a.x+25,y:a.y+25,width:Math.min(b.width+30,a.width-50),height:Math.min(b.height+20,a.height-50)};w.setBounds(desired);
        // A free frameless window given the same bounds shows what Windows makes of them on this display.
        const probe=new BrowserWindow({...b,show:false,frame:false,roundedCorners:true,accentColor:false,skipTaskbar:true,parent:main});probe.setBounds(desired);const free=probe.getBounds();probe.destroy();
        return {workArea:a,desired,free};},childFile);
      await delay(120);const moved=(await inspect()).find(w=>w.url.endsWith('/'+childFile));
      await child.screenshot({path:path.join(output,(maximized?'max-':'normal-')+childFile+'.png')});
      // The button closes its own window, so the click may report the page closed; the wait below proves it closed.
      await child.locator('#desktop-chrome [data-action="close"]').click().catch(error=>{if(!/has been closed/.test(error.message))throw error;});await until(()=>!app.windows().some(p=>p.url().endsWith('/'+childFile)));await delay(150);
      const after=(await inspect()).find(w=>w.url.startsWith('http:'));report.observations.push({childFile,maximized,baseline,before,placement,moved,after,geometry});
      assert.deepEqual(after.bounds,baseline.bounds,'Main native bounds changed after '+childFile);assert.equal(after.maximized,baseline.maximized);
      assert.equal(moved.bounds.x,geometry.desired.x);assert.equal(moved.bounds.y,geometry.desired.y);assert.deepEqual(moved.bounds,geometry.free);
      if(Number.isInteger(placement.scaleFactor))assert.deepEqual(moved.bounds,geometry.desired);
      assert.ok(before.movable&&before.resizable&&!before.modal);
      report.checks.push(childFile+' opens centred and preserves '+(maximized?'maximized':'normal')+' main native bounds and can move/resize');
    }
  }
  report.ok=true;
}catch(error){report.ok=false;report.error=error.stack;throw error;}
finally{fs.writeFileSync(path.join(output,'report.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));await app?.close();}
