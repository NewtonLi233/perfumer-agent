/** Actual runTool timeout fallback with synthetic owned native processes only. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {testOutputRoot} from './test-paths.mjs';
if(process.platform!=='win32') {console.log('SKIP Windows native runTool fixture');process.exit(0);}
const app=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),validation=path.join(testOutputRoot,'boundaries');
fs.mkdirSync(validation,{recursive:true});const root=fs.mkdtempSync(path.join(validation,'runner-cancel-'));
const source=path.join(root,'Unresponsive.cs'),exe=path.join(root,'Unresponsive.exe');
fs.writeFileSync(source,`using System;using System.IO;using System.Diagnostics;using System.Threading;using System.Web.Script.Serialization;using System.Collections.Generic;
class OwnedFixture {public static int Main(string[] args) {
if(args[0]=="leaf") {Thread.Sleep(Timeout.Infinite);return 0;}
var job=new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(File.ReadAllText(args[args.Length-1]));
var leaf=Process.Start(new ProcessStartInfo {FileName=Process.GetCurrentProcess().MainModule.FileName,Arguments="leaf",UseShellExecute=false,CreateNoWindow=true,RedirectStandardOutput=true,RedirectStandardError=true});
var ready=Path.Combine((string)job["workspace"],"fixture-tree.json");
File.WriteAllText(ready+".tmp",new JavaScriptSerializer().Serialize(new {worker=Process.GetCurrentProcess().Id,leaf=leaf.Id,cancel=(string)job["cancelPath"]}));
File.Move(ready+".tmp",ready);
Thread.Sleep(Timeout.Infinite);return 0;}}
`);
const compiler=path.join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe');
const compiled=spawnSync(compiler,['/nologo','/target:exe','/r:System.Web.Extensions.dll','/out:'+exe,source],{windowsHide:true,encoding:'utf8'});assert.equal(compiled.status,0,compiled.stdout+compiled.stderr);
process.env.PERFUMER_DATA_DIR=path.join(root,'profile');process.env.PERFUMER_PYTHON=exe;
const {runTool}=await import('../src/tools.mjs');
const sentinel=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'});
const controller=new AbortController(),started=Date.now();let tree,outcome;
const pending=runTool('owned','inspect_structure',{structure_spec:'Si'},undefined,controller.signal).then(
  value=>(outcome={value}),error=>(outcome={error:{name:error.name,code:error.code,message:error.message}}));
const alive=pid=>{try{process.kill(pid,0);return true;}catch{return false;}};
const file=path.join(root,'profile','workspaces','owned','fixture-tree.json');
const waitForCompletion=()=>Promise.race([pending,delay(21000,undefined,{ref:false}).then(()=>({timedOut:true}))]);
try {
  // Cold native/PowerShell startup is separate from the cancellation deadline.
  // Surface an early worker error immediately instead of hiding it as a timeout.
  const startupDeadline=Date.now()+60000;
  while(!fs.existsSync(file)&&!outcome&&Date.now()<startupDeadline) await delay(50);
  assert(!outcome,'Native fixture exited before readiness: '+JSON.stringify(outcome));
  assert(fs.existsSync(file),'Native fixture did not become ready within 60 seconds');
  tree=JSON.parse(fs.readFileSync(file));
  const startupMs=Date.now()-started;
  const cancelled=Date.now();controller.abort();
  const result=await waitForCompletion();await delay(100);
  const evidence={root,tree,result,startup_ms:startupMs,elapsed_ms:Date.now()-started,cancel_elapsed_ms:Date.now()-cancelled,cancel_marker_written:fs.readFileSync(tree.cancel,'utf8')==='cancel',worker_alive:alive(tree.worker),leaf_alive:alive(tree.leaf),unrelated_alive:alive(sentinel.pid)};
  fs.writeFileSync(path.join(root,'evidence.json'),JSON.stringify(evidence,null,2));
  assert(!result.timedOut);assert.equal(result.error?.name,'AbortError');assert.equal(evidence.worker_alive,false);assert.equal(evidence.leaf_alive,false);assert.equal(evidence.unrelated_alive,true);assert(evidence.cancel_elapsed_ms<20000);
  console.log(JSON.stringify({passed:true,evidence:path.join(root,'evidence.json'),startup_ms:startupMs,cancel_elapsed_ms:evidence.cancel_elapsed_ms},null,2));
} catch(error) {
  const evidence={passed:false,root,tree,outcome,elapsed_ms:Date.now()-started,error:{name:error.name,message:error.message}};
  fs.writeFileSync(path.join(root,'failure.json'),JSON.stringify(evidence,null,2));
  console.error(JSON.stringify(evidence,null,2));
  throw error;
} finally {
  // Readiness failures must also stop the owned launcher and its descendants.
  controller.abort();await waitForCompletion();
  sentinel.kill();
  if(!tree&&fs.existsSync(file)) tree=JSON.parse(fs.readFileSync(file));
  // Emergency cleanup is scoped only to this fixture's recorded process IDs.
  if(tree) for(const pid of [tree.worker,tree.leaf]) if(alive(pid)) spawnSync('taskkill.exe',['/PID',String(pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
}
