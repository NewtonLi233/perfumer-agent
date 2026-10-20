import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {Readable} from 'node:stream';
import qe from '../qe-installer.cjs';

function temporary(t) {const root=fs.mkdtempSync(path.join(os.tmpdir(),'perfumer qe test '));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return root;}
function fakeRuntime(t,{existing=[],blockPackages=false,blockVerify=false}={}) {
  const dataDir=temporary(t),commands=[],distros=[...existing];let owner='',blockedResolve;
  const blocked=new Promise(resolve=>blockedResolve=resolve);
  const options={dataDir,python:path.join(dataDir,'Python With Spaces','python.exe'),platform:'win32',resolveHost:async()=>({address:'192.0.2.1'}),
    downloadAsset:async(asset,directory)=>{fs.mkdirSync(directory,{recursive:true});const output=path.join(directory,asset.name);fs.writeFileSync(output,'test-only fixture');return output;},
    runCommand:async(exe,args,options={})=>{
      commands.push({exe,args,input:options.input});
      if(args[0]==='--status')return 'WSL 2 available';
      if(args[0]==='--list')return distros.join('\n');
      if(args.includes('rootfs')){owner=args.at(-1);fs.writeFileSync(args.at(-2),'test-only rootfs');return '';}
      if(args[0]==='--import'){distros.push(args[1]);return '';}
      if(args.includes('/bin/cat'))return owner||JSON.parse(fs.readFileSync(path.join(dataDir,'runtime','qe','installer-state.json'))).ownerToken;
      if((blockPackages&&args.includes('-s'))||(blockVerify&&args.some(arg=>arg.endsWith('/verify_qe.py')))){
        blockedResolve();return new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(Object.assign(Error('test cancellation'),{code:'CANCELLED'})),{once:true}));
      }
      if(args.some(arg=>arg.endsWith('/verify_qe.py')))return 'PERFUMER_QE_RESULT='+JSON.stringify({success:true,qe_package_version:'FAKE-TEST',pseudopotentials:103,scf_run:args.at(-1)==='scf'});
      return '';
    }};
  return {dataDir,commands,distros,options,blocked,installer:qe.createInstaller(options),unblock(){blockPackages=false;blockVerify=false;}};
}

test('status is cheap, makes no commands or files, and Windows paths with spaces remain argv values',t=>{
  const f=fakeRuntime(t);assert.equal(f.installer.status().state,'not-installed');assert.equal(f.commands.length,0);assert.equal(fs.existsSync(path.join(f.dataDir,'runtime')),false);
  assert.equal(qe._test.linuxPath('C:\\User Data\\My Profile\\qe'),'/mnt/c/User Data/My Profile/qe');
  assert.throws(()=>qe._test.linuxPath('\\\\server\\share\\qe'),/local Windows drive/);
  assert.equal(qe._test.decode(Buffer.from('Ubuntu\r\n','utf16le')),'Ubuntu\r\n');
});

test('complete installation publishes configuration only after verification and never targets another distro',async t=>{
  const f=fakeRuntime(t,{existing:['Ubuntu','production-distro']});let verified=false;
  const result=await f.installer.install({onProgress:state=>{if(state.phase==='verify'){assert.equal(fs.existsSync(path.join(f.dataDir,'qe-config.json')),false);verified=true;}}});
  assert.equal(result.state,'ready');assert(verified);assert.equal(result.defaultActivated,true);
  const config=JSON.parse(fs.readFileSync(result.configPath));assert.equal(config.wsl_distribution,f.installer.distribution);assert.equal(config.soc,false);assert.equal(config.pw_executable,'/opt/perfumer-qe/bin/pw.x');
  for(const call of f.commands){const index=call.args.indexOf('--distribution');if(index>=0)assert.equal(call.args[index+1],f.installer.distribution);assert(!call.args.includes('--install'));assert(!call.args.includes('--shutdown'));assert(!call.args.includes('--unregister'));}
  assert(f.commands.find(call=>call.args[0]==='--import').args.includes('--version'));
});

test('an existing custom default configuration is preserved while managed configuration is still produced',async t=>{
  const f=fakeRuntime(t);const config=path.join(f.dataDir,'qe-config.json');fs.writeFileSync(config,'{"custom":"preserve exactly"}\n');
  const result=await f.installer.install();assert.equal(result.defaultActivated,false);assert.equal(fs.readFileSync(config,'utf8'),'{"custom":"preserve exactly"}\n');assert(fs.existsSync(result.configPath));
});

test('a distro name collision cannot be adopted, provisioned, terminated or unregistered',async t=>{
  const f=fakeRuntime(t);f.distros.push(f.installer.distribution);
  await assert.rejects(f.installer.install(),error=>error.code==='DISTRO_COLLISION');
  assert.equal(f.installer.status().state,'failed');assert(!f.commands.some(call=>['--import','--terminate','--unregister','--distribution'].includes(call.args[0])));
});

test('cancel stops only the owned setup groups, keeps resumable work, then resume verifies and activates',async t=>{
  const f=fakeRuntime(t,{existing:['Ubuntu'],blockPackages:true});const installing=f.installer.install();await f.blocked;
  await assert.rejects(f.installer.install(),error=>error.code==='INSTALLER_BUSY');
  await f.installer.cancel();await installing;assert.equal(f.installer.status().state,'cancelled');assert(!fs.existsSync(path.join(f.dataDir,'qe-config.json')));
  assert(!f.commands.some(call=>call.args[0]==='--terminate'));
  const stops=f.commands.filter(call=>call.args.includes('perfumer-cancel'));assert.equal(stops.length,1);assert(stops[0].args.includes('install verify'));
  f.unblock();const resumed=qe.createInstaller(f.options);const result=await resumed.install();assert.equal(result.state,'ready');assert.equal(f.commands.filter(call=>call.args[0]==='--import').length,1);
});

test('cancel during manual verification uses only its process group and blocks install races',async t=>{
  const f=fakeRuntime(t);await f.installer.install();
  const blocking=fakeRuntime(t,{blockVerify:true});
  const options={...blocking.options,dataDir:f.dataDir};
  // The fake returns the known owned token for this same isolated profile.
  const run=options.runCommand;options.runCommand=async(exe,args,options)=>args.includes('/bin/cat')?JSON.parse(fs.readFileSync(path.join(f.dataDir,'runtime','qe','installer-state.json'))).ownerToken:run(exe,args,options);
  const checker=qe.createInstaller(options);const checking=checker.verify();await blocking.blocked;
  await assert.rejects(checker.install(),error=>error.code==='INSTALLER_BUSY');await checker.cancel();await checking;
  assert(!blocking.commands.some(call=>call.args[0]==='--terminate'));
  assert(blocking.commands.some(call=>call.args.includes('perfumer-cancel')));
});

test('missing WSL yields actionable prerequisites without invoking installation or elevation',async t=>{
  const f=fakeRuntime(t);f.options.runCommand=async()=>{throw Error('WSL is disabled');};const installer=qe.createInstaller(f.options);
  assert.equal((await installer.probe()).available,false);await assert.rejects(installer.install(),error=>error.code==='WSL_REQUIRED');
  assert.equal(installer.status().state,'prerequisite');assert.equal(installer.status().administratorCommand,'wsl --install --no-distribution --web-download');
});

test('already available WSL skips elevation and continues the requested QE installation',async t=>{
  const f=fakeRuntime(t);await f.installer.installPrerequisites();assert.equal(f.installer.status().state,'ready');
  assert(!f.commands.some(call=>call.exe.endsWith('powershell.exe')));
  assert(f.commands.some(call=>call.args[0]==='--import'));
});

test('cancel aborts prerequisite probing before a download or WSL mutation',async t=>{
  const f=fakeRuntime(t);let reached;const started=new Promise(resolve=>reached=resolve);
  f.options.runCommand=async(exe,args,{signal}={})=>{assert.deepEqual(args,['--status']);reached();return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true}));};
  const installer=qe.createInstaller(f.options);const pending=installer.install();await started;
  await installer.cancel();await pending;assert.equal(installer.status().state,'cancelled');
  assert.equal(fs.existsSync(path.join(installer.root,'downloads')),false);
});

test('explicit Windows setup remains locked on cancel until the elevated worker finishes',async t=>{
  const f=fakeRuntime(t);let reached,finish;const started=new Promise(resolve=>reached=resolve);
  f.options.runCommand=async(exe,args,options={})=>{
    if(args[0]==='--status')throw Object.assign(Error('WSL missing'),{code:'ENOENT'});
    assert(exe.endsWith('powershell.exe'));options.onChild?.({pid:process.pid});reached();
    await new Promise(resolve=>finish=resolve);
    fs.writeFileSync(options.wslJob.receipt,JSON.stringify({state:'completed',exitCode:3010}));
    return '';
  };
  const installer=qe.createInstaller(f.options);const pending=installer.installPrerequisites();await started;
  assert.equal(installer.status().running,true);await assert.rejects(installer.install(),error=>error.code==='INSTALLER_BUSY');
  await installer.cancel();assert.equal(installer.status().running,true);
  await assert.rejects(installer.installPrerequisites(),error=>error.code==='INSTALLER_BUSY');
  finish();const result=await pending;assert.equal(result.state,'restart-required');assert.equal(result.running,false);
});

test('a failed first SCF cannot become Ready by pressing Check dependencies',async t=>{
  const f=fakeRuntime(t);const run=f.options.runCommand;
  f.options.runCommand=async(exe,args,options)=>{if(args.some(arg=>arg.endsWith('/verify_qe.py')))throw Error('SCF did not converge');return run(exe,args,options);};
  const installer=qe.createInstaller(f.options);await assert.rejects(installer.install(),/SCF did not converge/);
  await assert.rejects(installer.verify(),error=>error.code==='NOT_INSTALLED');assert.equal(installer.status().state,'failed');assert(!fs.existsSync(path.join(f.dataDir,'qe-config.json')));
});

test('download resumes a partial byte range, checks SHA256, and reuses verified cached content',async t=>{
  const root=temporary(t),data=Buffer.from('test verified partial download'),asset={name:'fixture.tar.gz',url:'https://example.test/file',size:data.length,sha256:crypto.createHash('sha256').update(data).digest('hex')};
  fs.writeFileSync(path.join(root,asset.name+'.partial'),data.subarray(0,5));let requests=0;
  const requestImpl=async(url,{headers})=>{requests++;assert.equal(headers.Range,'bytes=5-');return Object.assign(Readable.from([data.subarray(5)]),{statusCode:206,headers:{'content-range':`bytes 5-${data.length-1}/${data.length}`}});};
  const file=await qe._test.download(asset,root,{requestImpl});assert.deepEqual(fs.readFileSync(file),data);await qe._test.download(asset,root,{requestImpl});assert.equal(requests,1);
});

test('bad downloads never become executable assets and malformed range responses are rejected',async t=>{
  const root=temporary(t),asset={name:'bad.tar.gz',url:'https://example.test/file',size:3,sha256:'0'.repeat(64)};
  await assert.rejects(qe._test.download(asset,root,{requestImpl:async()=>Object.assign(Readable.from([Buffer.from('bad')]),{statusCode:200,headers:{}})}),error=>error.code==='DOWNLOAD_HASH');
  assert(!fs.existsSync(path.join(root,asset.name)));
  fs.writeFileSync(path.join(root,asset.name+'.partial'),'b');
  await assert.rejects(qe._test.download(asset,root,{requestImpl:async()=>Object.assign(Readable.from([Buffer.from('ad')]),{statusCode:206,headers:{'content-range':'bytes 0-1/3'}})}),error=>error.code==='DOWNLOAD_RANGE');
});
