import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import WSL from '../wsl-prerequisites.cjs';
import qe from '../qe-installer.cjs';
function fixture(t,{exitCode=0,afterReady=true,rejectElevation=false,missingExecutable=false,restartRequired=false,workerOutput=''}={}) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'perfumer wsl isolated ')),calls=[],events=[];
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}));
  let installed=false;
  const options={dataDir,python:path.join(dataDir,'python.exe'),platform:'win32',
    runCommand:async(exe,args,opt={})=>{
      calls.push({exe,args,opt});
      if(args[0]==='--status'){
        if(!installed||!afterReady)throw Object.assign(Error('WSL_E_WSL_OPTIONAL_COMPONENT_REQUIRED'),{code:missingExecutable?'ENOENT':'COMMAND_FAILED'});
        return 'Default Version: 2';
      }
      if(args[0]==='--list')return '';
      assert(exe.endsWith('powershell.exe'),'fixture never executes a real system command');
      opt.onChild?.({pid:process.pid});
      if(rejectElevation)throw Object.assign(Error('PERFUMER_UAC_CANCELLED'),{exitCode:1223});
      opt.onOutput?.('PERFUMER_WSL_ELEVATED');
      fs.writeFileSync(opt.wslJob.receipt,JSON.stringify({state:'completed',exitCode,restartRequired}));
      fs.writeFileSync(opt.wslJob.stdout,workerOutput);
      installed=true;return '';
    }};
  const installer=qe.createInstaller({...options,onProgress:event=>events.push(event)});
  // This test suite isolates the boundary; existing QE installer tests cover all
  // import/provision/SCF steps and ensure configuration is published only afterward.
  let continued=0;
  installer.install=async()=>{continued++;return installer.status();};
  return {dataDir,options,installer,calls,events,allowElevation(){rejectElevation=false;},get continued(){return continued;}};
}
test('no-distribution exit is valid WSL readiness and does not require an unrelated Ubuntu installation',async()=>{
  const result=await WSL.probe({platform:'win32',wsl:'fake',run:async(_exe,args)=>{
    if(args[0]==='--status')return 'Default Version: 2';
    throw Error('Wsl/WSL_E_DEFAULT_DISTRO_NOT_FOUND');
  }});
  assert.equal(result.available,true);assert.deepEqual(result.distributions,[]);
  assert.match(result.message,/no Linux distribution/);
});
test('missing executable, kernel, virtualization, restart and network failures give distinct next steps',()=>{
  for(const [error,code,action] of [
    [{code:'ENOENT',message:'missing'},'WSL_REQUIRED',/Install WSL/],
    ['Press any key to install Windows Subsystem for Linux.','WSL_REQUIRED',/Install WSL/],
    ['Error 0x800701bc','WSL_UPDATE_REQUIRED',/wsl --update/],
    ['Error 0x80370102','WSL_VIRTUALIZATION_REQUIRED',/BIOS/],
    [{exitCode:3010},'WSL_RESTART_REQUIRED',/restart Windows/],
    ['Error 0x80072efd','WSL_NETWORK_FAILED',/internet/],
    [{exitCode:1223},'WSL_ELEVATION_CANCELLED',/approve/],
    ['Invalid command line option: --web-download','WSL_UPDATE_REQUIRED',/current WSL MSI/]
  ]){const result=WSL.classify(error);assert.equal(result.code,code);assert.match(result.nextAction,action);assert.equal(result.available,false);}
});

test('a bootstrap installation prompt is not WSL readiness even when the stub exits zero',async()=>{
  for(const stage of ['--status','--list']){
    const calls=[];
    const result=await WSL.probe({platform:'win32',wsl:'fake',run:async(_exe,args)=>{
      calls.push(args);return args[0]===stage?'Press any key to install Windows Subsystem for Linux.':'Default Version: 2';
    }});
    assert.equal(result.available,false);assert.equal(result.code,'WSL_REQUIRED');
    assert.equal(calls.length,stage==='--status'?1:2);
  }
});
test('successful process exit is not enough: follow-up probe must detect WSL before continuing QE',async t=>{
  const f=fixture(t,{afterReady:false});await f.installer.installPrerequisites();
  assert.equal(f.continued,0);assert.equal(f.installer.status().state,'prerequisite');assert.equal(f.installer.status().wslAvailable,false);
  assert.equal(f.calls.filter(call=>call.args[0]==='--status').length,2);
});
test('first missing WSL shows elevation and verification stages then continues exactly once after actual detection',async t=>{
  const f=fixture(t,{missingExecutable:true});await f.installer.installPrerequisites();
  assert.equal(f.continued,1);assert.equal(f.installer.status().state,'wsl-ready');
  const phases=f.events.map(event=>event.phase);assert(phases.includes('wsl-elevation'));assert(phases.includes('wsl-install'));assert(phases.includes('wsl-verify'));
  assert(f.events.every(event=>!event.progress||event.progress.source==='wsl-output'));
  const call=f.calls.find(call=>call.exe.endsWith('powershell.exe'));
  const launcher=Buffer.from(call.args.at(-1),'base64').toString('utf16le');
  assert.match(launcher,/-Verb RunAs -WindowStyle Hidden/);
  const worker=Buffer.from(/'-EncodedCommand','([^']+)'/.exec(launcher)[1],'base64').toString('utf16le');
  assert.match(worker,/@\('--install','--no-distribution','--web-download'\)/);
  assert.match(worker,/VirtualMachinePlatform/);assert.match(worker,/\/norestart/);
  assert.doesNotMatch(worker,/--shutdown|--unregister|--set-default|Restart-Computer/);
});
test('UAC cancellation remains actionable and can retry without stale running state',async t=>{
  const f=fixture(t,{rejectElevation:true});
  await assert.rejects(f.installer.installPrerequisites(),/PERFUMER_UAC_CANCELLED/);
  assert.equal(f.installer.status().running,false);
  assert.equal(f.installer.status().error.code,'WSL_ELEVATION_CANCELLED');
  assert.equal(f.installer.status().retryable,true);assert.equal(f.continued,0);
  // Persisted launcher PID must not make a completed cancelled operation look active.
  const persisted=JSON.parse(fs.readFileSync(f.installer.stateFile));assert.equal(persisted.wslJob.launcherPid,null);
  f.allowElevation();await f.installer.installPrerequisites();
  assert.equal(f.continued,1);assert.equal(f.installer.status().state,'wsl-ready');
});
test('3010 requires restart even if status would claim available; same boot cannot launch again',async t=>{
  const f=fixture(t,{exitCode:3010});await f.installer.installPrerequisites();
  assert.equal(f.installer.status().state,'restart-required');assert.equal(f.continued,0);
  const count=f.calls.length;
  await f.installer.checkPrerequisites();await f.installer.installPrerequisites();
  assert.equal(f.calls.length,count);assert.equal(f.installer.status().restartRequired,true);
  // Simulate a subsequent boot only inside this isolated saved fixture.
  const state=JSON.parse(fs.readFileSync(f.installer.stateFile));state.wslJob.bootTime-=3600000;
  fs.writeFileSync(f.installer.stateFile,JSON.stringify(state));
  await f.installer.checkPrerequisites();assert.equal(f.installer.status().state,'wsl-ready');
});
test('exit zero still requires restart when Windows reports pending features or a reboot message',async t=>{
  for(const configuration of [
    {restartRequired:true},
    {workerOutput:'Changes will not be effective until the system is rebooted.'},
    {workerOutput:'直到重新启动系统前更改将不会生效。'}
  ]){
    const f=fixture(t,configuration);await f.installer.installPrerequisites();
    assert.equal(f.installer.status().state,'restart-required');assert.equal(f.continued,0);
    const count=f.calls.length;await f.installer.checkPrerequisites();assert.equal(f.calls.length,count);
  }
});
test('a restored app follows the durable running worker and refuses duplicate elevation',async t=>{
  const f=fixture(t),root=f.installer.root;fs.mkdirSync(root,{recursive:true});
  const job={receipt:path.join(root,'worker.json'),stdout:path.join(root,'out'),stderr:path.join(root,'err'),launcherPid:process.pid,bootTime:WSL.bootTime()};
  fs.writeFileSync(job.receipt,JSON.stringify({state:'running',phase:'wsl-install',pid:process.pid}));
  fs.writeFileSync(job.stdout,Buffer.from('Downloading: WSL [ 42.5% ]','utf16le'));
  fs.writeFileSync(f.installer.stateFile,JSON.stringify({state:'installing',wslJob:job}));
  const restarted=qe.createInstaller(f.options),status=restarted.status();
  assert.equal(status.running,true);assert.equal(status.progress.percent,42.5);assert.equal(status.progress.source,'wsl-output');
  await assert.rejects(restarted.installPrerequisites(),error=>error.code==='INSTALLER_BUSY');
  await assert.rejects(restarted.install(),error=>error.code==='INSTALLER_BUSY');
  await assert.rejects(restarted.verify(),error=>error.code==='INSTALLER_BUSY');
  assert.equal((await restarted.checkPrerequisites()).running,true);assert.equal(f.calls.length,0);
  assert.throws(()=>restarted.assertIdleForMigration(),error=>error.code==='WSL_INSTALLER_BUSY');
  job.bootTime-=3600000;
  fs.writeFileSync(restarted.stateFile,JSON.stringify({state:'installing',wslJob:job}));
  assert.equal(restarted.status().running,false,'a reused PID from an earlier Windows boot cannot block setup');
  assert.doesNotThrow(()=>restarted.assertIdleForMigration());
});
test('progress is indeterminate without a Windows percentage and never reuses a terminal percentage',t=>{
  const f=fixture(t),root=f.installer.root;fs.mkdirSync(root,{recursive:true});
  const job={receipt:path.join(root,'worker.json'),stdout:path.join(root,'out'),stderr:path.join(root,'err'),bootTime:WSL.bootTime()};
  fs.writeFileSync(job.receipt,JSON.stringify({state:'running',phase:'wsl-install',pid:process.pid}));
  fs.writeFileSync(job.stdout,'Windows is installing components');
  assert.equal(WSL.jobSnapshot(job).progress,null);
  fs.writeFileSync(job.stdout,'Downloading 100%');
  assert.equal(WSL.jobSnapshot(job).progress.percent,100);
  fs.writeFileSync(job.receipt,JSON.stringify({state:'completed',exitCode:0}));
  assert.equal(WSL.jobSnapshot(job).progress,null);
});

test('a reopened app reports the completed Windows operation instead of a stale interrupted installer',t=>{
  const f=fixture(t),root=f.installer.root;fs.mkdirSync(root,{recursive:true});
  const job={receipt:path.join(root,'worker.json'),stdout:path.join(root,'out'),stderr:path.join(root,'err'),bootTime:WSL.bootTime()};
  fs.writeFileSync(f.installer.stateFile,JSON.stringify({state:'installing',phase:'wsl-install',wslJob:job}));
  fs.writeFileSync(job.receipt,JSON.stringify({state:'completed',exitCode:0}));
  let status=qe.createInstaller(f.options).status();
  assert.equal(status.state,'prerequisite');assert.equal(status.phase,'wsl-verify');assert.equal(status.running,false);
  assert.match(status.nextAction,/Check again/);assert.notEqual(status.wslAvailable,true);
  fs.writeFileSync(job.receipt,JSON.stringify({state:'completed',exitCode:3010}));
  status=qe.createInstaller(f.options).status();assert.equal(status.state,'restart-required');assert.equal(status.restartRequired,true);
  fs.writeFileSync(job.receipt,JSON.stringify({state:'failed',exitCode:5,message:'Access denied'}));
  status=qe.createInstaller(f.options).status();assert.equal(status.error.code,'WSL_PERMISSION_DENIED');assert.equal(status.running,false);
  assert.equal(f.calls.length,0,'status only reads receipts; it cannot restart Windows setup');
});
test('a pending readiness check cannot overwrite a newly started installation',async t=>{
  const f=fixture(t);let releaseProbe;
  const installer=qe.createInstaller({...f.options,runCommand:async(_exe,args)=>{
    if(args[0]==='--status')return new Promise(resolve=>releaseProbe=resolve);
    return '';
  }});
  const pending=installer.checkPrerequisites();
  assert.equal(installer.status().running,true);
  await assert.rejects(installer.installPrerequisites(),error=>error.code==='INSTALLER_BUSY');
  await assert.rejects(installer.install(),error=>error.code==='INSTALLER_BUSY');
  releaseProbe('Default Version: 2');await pending;
  assert.equal(installer.status().running,false);assert.equal(installer.status().state,'wsl-ready');
});
