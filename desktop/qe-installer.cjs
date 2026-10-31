/** Optional managed QE installer. Imports only its own WSL2 distro; OS prerequisites require a separate explicit action. */
'use strict';
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');
const dns = require('node:dns').promises;
const {spawn} = require('node:child_process');
const {Transform} = require('node:stream');
const {pipeline} = require('node:stream/promises');
const WSL = require('./wsl-prerequisites.cjs');
const CONDA_LOCK = require('./qe-assets/conda-lock.json');
const MAMBA = {name:'micromamba-linux-64.tar.bz2',size:6988090,url:'https://github.com/mamba-org/micromamba-releases/releases/download/2.9.0-0/micromamba-linux-64.tar.bz2',sha256:'8761c382127e6363bd9e0a2451aa3ef90d071a79133f736e2f759a3bf13040dd'};

const ROOTFS = {name:'ubuntu-base-24.04.5-base-amd64.tar.gz',size:30028293,
  url:'https://cdimage.ubuntu.com/ubuntu-base/releases/24.04/release/ubuntu-base-24.04.5-base-amd64.tar.gz',
  sha256:'e77b6f10c2590cef872b33ee9f635a0e3fd1f57fb074c0e52b5c7f56147a0c86'};
const SSSP_BASE = 'https://archive.materialscloud.org/api/records/rcyfm-68h65/files/';
const DOWNLOADS = [ROOTFS,
  {name:'SSSP_1.3.0_PBE_efficiency.tar.gz',size:59513522,url:SSSP_BASE+'SSSP_1.3.0_PBE_efficiency.tar.gz/content',sha256:'7a85b71fa3d68df1b5ed33c55c7057681fbf10377ae3b3eac9392924d9189f12'},
  {name:'SSSP_1.3.0_PBE_efficiency.json',size:22376,url:SSSP_BASE+'SSSP_1.3.0_PBE_efficiency.json/content',sha256:'2c8642a70308ecd072a209a30c160bf51423560bb202116cb31fd5275eff814a'},
  {name:'SSSP-LICENSE.txt',size:3673,url:SSSP_BASE+'LICENSE.txt/content',sha256:'8028d9d7fcad7932bb5551dc0a60cff6c6b7f7aa2bd480f516a2faaa09d943a1'},
  {name:'SSSP-README.md',size:2359,url:SSSP_BASE+'README.md/content',sha256:'8fa20d9daaec17545a8fbb4ec415dbdd43156f229df3b97e2f53ee3fba0cdc8b'},
  MAMBA,...CONDA_LOCK.packages,
];
const GUIDE_URL = 'https://learn.microsoft.com/en-us/windows/wsl/install';
const activeInstallers = new Map();
function failure(code,message) { const error=new Error(message);error.code=code;return error; }
function cancelled() { return failure('CANCELLED','QE installation cancelled. Completed downloads and the private environment are retained for Resume.'); }
function readJSON(file,fallback=null) { try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch(error){if(error.code==='ENOENT')return fallback;throw error;} }
function writeJSON(file,value) { fs.mkdirSync(path.dirname(file),{recursive:true});const temp=file+'.tmp';fs.writeFileSync(temp,JSON.stringify(value,null,2)+'\n');fs.renameSync(temp,file); }
function decode(buffer) { return buffer.includes(0)?buffer.toString('utf16le').replace(/^\uFEFF/,''):buffer.toString('utf8'); }
function linuxPath(file) { const normalized=path.win32.resolve(file);if(!/^[A-Za-z]:\\/.test(normalized))throw failure('LOCAL_PATH_REQUIRED','QE data must be on a local Windows drive.');return '/mnt/'+normalized[0].toLowerCase()+'/'+normalized.slice(3).replaceAll('\\','/'); }
function cleanEnvironment() {
  const root=process.env.SystemRoot||'C:\\Windows';
  const env={SystemRoot:root,WINDIR:root,PATH:path.win32.join(root,'System32'),PYTHONUTF8:'1',PYTHONIOENCODING:'utf-8',PYTHONDONTWRITEBYTECODE:'1'};
  for(const key of ['TEMP','TMP','USERPROFILE','LOCALAPPDATA','APPDATA'])if(process.env[key])env[key]=process.env[key];
  return env;
}
async function hashFile(file) {const hash=crypto.createHash('sha256');for await(const chunk of fs.createReadStream(file))hash.update(chunk);return hash.digest('hex');}
async function validDownload(file,asset) {try{return (await fsp.stat(file)).size===asset.size&&await hashFile(file)===asset.sha256;}catch(error){if(error.code==='ENOENT')return false;throw error;}}
function request(url,{signal,headers={}},redirects=0) {
  return new Promise((resolve,reject)=>{
    if(signal?.aborted)return reject(cancelled());
    const parsed=new URL(url);if(parsed.protocol!=='https:'||parsed.username||parsed.password)return reject(failure('DOWNLOAD_URL','Only public HTTPS downloads are allowed.'));
    const req=https.get(parsed,{headers:{'User-Agent':'Perfumer-QE-Setup/1.0','Accept-Encoding':'identity',...headers},signal},response=>{
      if([301,302,303,307,308].includes(response.statusCode)){
        response.resume();if(redirects>=5)return reject(failure('DOWNLOAD_REDIRECT','Too many download redirects.'));
        request(new URL(response.headers.location,url).href,{signal,headers},redirects+1).then(resolve,reject);
      }else resolve(response);
    });
    req.setTimeout(45000,()=>req.destroy(failure('DOWNLOAD_TIMEOUT','Download stalled; Resume will reuse the partial file.')));
    req.on('error',reject);
  });
}
async function download(asset,directory,{signal,onProgress,requestImpl=request}={}) {
  const target=path.join(directory,asset.name),partial=target+'.partial';await fsp.mkdir(directory,{recursive:true});
  if(await validDownload(target,asset)){onProgress?.({download:asset.name,bytes:asset.size,total:asset.size,cached:true});return target;}
  if(fs.existsSync(target))throw failure('DOWNLOAD_HASH','Cached file has an unexpected checksum: '+asset.name+'. Move it aside and retry.');
  let offset=fs.existsSync(partial)?fs.statSync(partial).size:0;
  if(offset>asset.size){await fsp.truncate(partial,0);offset=0;}
  if(offset<asset.size){
    const response=await requestImpl(asset.url,{signal,headers:offset?{Range:`bytes=${offset}-`}:{}});
    if(![200,206].includes(response.statusCode)){response.resume();throw failure('DOWNLOAD_HTTP',`Download returned HTTP ${response.statusCode}: ${asset.name}`);}
    if(response.statusCode===206){
      const match=/^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers['content-range']||'');
      if(!match||Number(match[1])!==offset||Number(match[3])!==asset.size){response.destroy();throw failure('DOWNLOAD_RANGE','The server returned an invalid resumed download range.');}
    }else offset=0;
    let received=offset,last=0;
    const meter=new Transform({transform(chunk,encoding,callback){received+=chunk.length;if(received>asset.size)return callback(failure('DOWNLOAD_SIZE','Download exceeded the expected size.'));
      if(Date.now()-last>200){last=Date.now();onProgress?.({download:asset.name,bytes:received,total:asset.size});}callback(null,chunk);}});
    await pipeline(response,meter,fs.createWriteStream(partial,{flags:offset?'a':'w'}),{signal});
  }
  if(signal?.aborted)throw cancelled();
  if(!await validDownload(partial,asset)){await fsp.rename(partial,partial+'.invalid-'+Date.now());throw failure('DOWNLOAD_HASH','Downloaded file failed its pinned SHA256 check: '+asset.name);}
  await fsp.rename(partial,target);onProgress?.({download:asset.name,bytes:asset.size,total:asset.size,verified:true});return target;
}
function command(executable,args,{input,signal,timeout=60000,onOutput,onChild}={}) {
  return new Promise((resolve,reject)=>{
    if(signal?.aborted)return reject(cancelled());
    const child=spawn(executable,args,{windowsHide:true,env:cleanEnvironment(),stdio:['pipe','pipe','pipe']});onChild?.(child);
    const chunks=[];let size=0,settled=false,timedOut=false;
    const capture=chunk=>{chunks.push(chunk);size+=chunk.length;while(size>1024*1024&&chunks.length>1)size-=chunks.shift().length;onOutput?.(decode(chunk));};
    child.stdout.on('data',capture);child.stderr.on('data',capture);
    const abort=()=>child.kill();signal?.addEventListener('abort',abort,{once:true});
    const timer=setTimeout(()=>{timedOut=true;child.kill();},timeout);
    const finish=(error,value)=>{if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);error?reject(error):resolve(value);};
    child.once('error',error=>finish(error));
    child.once('close',code=>{const output=decode(Buffer.concat(chunks));const error=signal?.aborted?cancelled():timedOut?failure('COMMAND_TIMEOUT','QE setup command timed out. Resume can retry it.'):code!==0?failure('COMMAND_FAILED',output.trim().slice(-6000)||'Command exited '+code):null;if(error)error.exitCode=code;finish(error,output);});
    child.stdin.on('error',()=>{});child.stdin.end(input||'');
  });
}
function createConfig(dataDir,root,distribution) {
  return {managed_by:'Perfumer-QE-Installer-v1',wsl_distribution:distribution,pw_executable:'/opt/perfumer-qe/bin/pw.x',mpi_executable:'/opt/perfumer-qe/bin/mpirun',library_paths:['/opt/perfumer-qe/lib'],
    pseudo_metadata:path.join(root,'SSSP_1.3.0_PBE_efficiency.json'),pseudo_directory:path.join(root,'pseudos'),mpi_ranks:1,
    timeout_seconds:1800,kspacing_inverse_A:.35,conv_thr_ry:1e-8,etot_conv_thr_ry:1e-5,nstep:100,electron_maxstep:200,mixing_beta:.3,occupations:'smearing',smearing:'mv',degauss_ry:.01,soc:false};
}
function activateDefault(dataDir,config) {
  const file=path.join(dataDir,'qe-config.json'),previous=readJSON(file);
  if(previous&&(previous.managed_by!=='Perfumer-QE-Installer-v1'||previous.wsl_distribution!==config.wsl_distribution))return false;
  writeJSON(file,config);return true;
}
class Installer {
  constructor({dataDir,python,onProgress,platform=process.platform,runCommand=command,downloadAsset=download,resolveHost=host=>dns.lookup(host,{family:4})}={}) {
    if(typeof dataDir!=='string'||!path.isAbsolute(dataDir))throw failure('INVALID_DATA_DIR','An absolute profile data directory is required.');
    if(typeof python!=='string'||!path.isAbsolute(python))throw failure('INVALID_PYTHON','The bundled Python executable is required.');
    this.dataDir=path.resolve(dataDir);this.python=python;this.platform=platform;this.run=runCommand;this.download=downloadAsset;this.listener=onProgress;this.resolveHost=resolveHost;
    this.root=path.join(this.dataDir,'runtime','qe');this.stateFile=path.join(this.root,'installer-state.json');this.logPath=path.join(this.root,'installation.log');
    this.distribution='Perfumer-QE-'+crypto.createHash('sha256').update(this.dataDir.toLowerCase()).digest('hex').slice(0,12);
    this.wsl=path.win32.join(process.env.SystemRoot||'C:\\Windows','System32','wsl.exe');this.active=null;this.owned=false;
  }
  status() {
    const state=readJSON(this.stateFile,{state:'not-installed',phase:'idle',message:'Optional Quantum ESPRESSO environment is not installed.'});
    const job=WSL.jobSnapshot(state.wslJob),externalRunning=!!job?.running;
    const interrupted=!this.running&&!externalRunning&&state.state==='installing';
    let completedJob;
    if(interrupted&&['completed','failed'].includes(job?.receipt?.state)){
      const receipt=job.receipt,restart=[3010,1641].includes(receipt.exitCode)||receipt.restartRequired||state.wslJob.restartRequired;
      if(restart&&WSL.sameBoot(state.wslJob.bootTime))completedJob={...WSL.classify({exitCode:3010,message:job.output}),progress:null,error:null};
      else if(receipt.state==='completed'&&(receipt.exitCode===0||restart))completedJob={state:'prerequisite',phase:'wsl-verify',message:'Windows WSL setup finished. Check WSL before continuing QE setup.',nextAction:'Choose Check again, then continue QE setup when WSL is detected.',progress:null,error:null};
      else {const issue=WSL.classify({exitCode:receipt.exitCode,message:receipt.message||job.output});completedJob={...issue,progress:null,error:{code:issue.code,message:issue.message,details:issue.details}};}
    }
    return {...state,...(interrupted?{state:'interrupted',message:'Installation was interrupted. Resume will reuse completed work.'}:{}),
      ...completedJob,
      ...(externalRunning?{state:'installing',phase:job.receipt?.phase||'wsl-elevation',message:job.receipt?'Windows is installing WSL. Keep this window open to follow progress.':'Waiting for the Windows administrator prompt. Approve it to install WSL.',progress:job.progress,nextAction:'Let Windows setup finish. This operation continues if Perfumer closes.'}:{}),
      distribution:this.distribution,configPath:path.join(this.root,'qe-config.json'),logPath:this.logPath,running:!!this.running||externalRunning,
      guideURL:GUIDE_URL,administratorCommand:state.administratorCommand||WSL.ADMINISTRATOR_COMMAND};
  }
  emit(value) {
    this.state={...this.state,...value,distribution:this.distribution,updatedAt:new Date().toISOString()};
    // Large apt logs stay in a log file; status polling reads only this small JSON.
    writeJSON(this.stateFile,this.state);const event=this.status();
    try{this.listener?.(event);}catch{}try{this.callback?.(event);}catch{}
  }
  log(text) {fs.mkdirSync(this.root,{recursive:true});fs.appendFileSync(this.logPath,text.replace(/\u001b\[[0-9;]*m/g,''));const phase=/PERFUMER_PHASE ([^\r\n]+)/.exec(text);if(phase)this.emit({message:phase[1]});}
  async probe({signal}={}) {
    return WSL.probe({platform:this.platform,wsl:this.wsl,run:this.run,signal});
  }
  async checkPrerequisites() {
    if(this.active||activeInstallers.has(this.root)||this.status().running)return this.status();
    this.state=readJSON(this.stateFile,{ownerToken:crypto.randomUUID()});
    const job=WSL.jobSnapshot(this.state.wslJob);
    if(job?.receipt&&([3010,1641].includes(job.receipt.exitCode)||job.receipt.restartRequired||this.state.wslJob.restartRequired)&&WSL.sameBoot(this.state.wslJob.bootTime)){
      this.emit({...WSL.classify({exitCode:3010,message:job.output}),progress:null,error:null});return this.status();
    }
    const release=this.acquireLock();activeInstallers.set(this.root,this);this.running=true;this.operation='check';this.owned=false;
    this.controller=new AbortController();
    this.active=(async()=>{
      this.emit({phase:'wsl-check',message:'Checking Windows WSL readiness.',progress:null,error:null});
      const result=await this.probe({signal:this.controller.signal});
      if(this.state.state==='ready'&&result.available){this.emit({wslAvailable:true,phase:'complete',message:'WSL is detected. Check QE dependencies to verify the installed environment.',progress:null,error:null});}
      else this.emit({...result,wslAvailable:result.available,progress:null,error:result.available?null:{code:result.code,message:result.message,details:result.details}});
    })().catch(error=>{
      if(this.controller.signal.aborted)this.emit({state:'interrupted',phase:'wsl-check',message:'WSL check stopped. Choose Check again to retry.',progress:null,error:null});
      else throw error;
    }).finally(()=>{release();activeInstallers.delete(this.root);this.active=null;this.running=false;});
    await this.active;
    return this.status();
  }
  async ownedDistribution(signal) {
    const output=await this.run(this.wsl,['--distribution',this.distribution,'--user','root','--exec','/bin/cat','/etc/perfumer-qe-owner'],{signal,timeout:20000});
    if(output.trim()!==this.state.ownerToken)throw failure('OWNERSHIP_MISMATCH','The named WSL distribution is not owned by this profile. No changes were made to it.');
    this.owned=true;
  }
  async stopOwned() {
    if(this.stopPromise)return this.stopPromise;
    this.stopPromise=this.performStopOwned();return this.stopPromise;
  }
  async performStopOwned() {
    if(this.operation==='prerequisites')return;
    if(!this.owned)return;
    // Setup and verification each own a Linux process group. Never terminate the
    // entire distro: a previously published environment can have user jobs in it.
    const kinds=this.operation==='verify'?['verify']:['install','verify'];
    const script='set -eu; test "$(cat /etc/perfumer-qe-owner)" = "$1"; for kind in ${2}; do file="/tmp/perfumer-qe-$kind-$1.pid"; if test -f "$file"; then read -r pid < "$file"; case "$pid" in (*[!0-9]*|\"\") exit 1;; esac; if test -f "/proc/$pid/cmdline" && grep -Fq -- "$1" "/proc/$pid/cmdline"; then kill -TERM -- "-$pid" 2>/dev/null || true; sleep 0.2; kill -KILL -- "-$pid" 2>/dev/null || true; fi; rm -f -- "$file"; fi; done';
    await this.run(this.wsl,['--distribution',this.distribution,'--user','root','--exec','/bin/bash','-c',script,'perfumer-cancel',this.state.ownerToken,kinds.join(' ')],{timeout:8000}).catch(error=>this.log(error.message));
  }
  acquireLock() {
    const file=path.join(this.root,'installer.lock');fs.mkdirSync(this.root,{recursive:true});
    if(fs.existsSync(file)){
      const old=readJSON(file);let alive=false;try{process.kill(old.pid,0);alive=true;}catch{}
      if(alive)throw failure('INSTALLER_BUSY','QE setup is already running for this profile.');
      fs.unlinkSync(file);
    }
    const fd=fs.openSync(file,'wx');fs.writeFileSync(fd,JSON.stringify({pid:process.pid}));fs.closeSync(fd);return()=>{try{fs.unlinkSync(file);}catch{}};
  }
  async install({onProgress}={}) {
    if(this.active||activeInstallers.has(this.root)||this.status().running)throw failure('INSTALLER_BUSY','Windows or QE setup is already running. Let it finish before retrying.');
    if(this.status().state==='ready')return this.verify({onProgress});
    this.callback=onProgress;this.controller=new AbortController();const signal=this.controller.signal;
    const release=this.acquireLock();activeInstallers.set(this.root,this);this.running=true;this.operation='install';this.owned=false;this.stopPromise=null;
    this.active=this.performInstall(signal).catch(async error=>{
      await this.stopOwned();const isCancelled=signal.aborted||error.code==='CANCELLED';
      const windowsIssue=error.wsl||(/WSL_|HCS_|0x80370102|0x8007019e|0x800701bc/.test(error.message)?WSL.classify(error):null);
      this.emit({...windowsIssue,state:isCancelled?'cancelled':windowsIssue?.state||'failed',message:isCancelled?cancelled().message:windowsIssue?.message||error.message,
        nextAction:isCancelled?'Choose Resume to continue using completed downloads.':windowsIssue?.nextAction||'Choose Resume to retry this stage. Completed downloads and the private environment will be reused.',
        retryable:true,error:isCancelled?null:{code:windowsIssue?.code||error.code||'INSTALL_FAILED',message:error.message,details:windowsIssue?.details},progress:null});
      if(!isCancelled)throw error;
    }).finally(()=>{release();activeInstallers.delete(this.root);this.active=null;this.running=false;this.callback=null;});
    await this.active;return this.status();
  }
  async performInstall(signal) {
    this.state=readJSON(this.stateFile,{ownerToken:crypto.randomUUID()});
    if(!/^[0-9a-f-]{36}$/.test(this.state.ownerToken||''))throw failure('INVALID_OWNER','Invalid QE ownership record.');
    const previousJob=WSL.jobSnapshot(this.state.wslJob);
    if(previousJob?.receipt&&([3010,1641].includes(previousJob.receipt.exitCode)||previousJob.receipt.restartRequired||this.state.wslJob.restartRequired)&&WSL.sameBoot(this.state.wslJob.bootTime)){
      const issue=WSL.classify({exitCode:3010,message:previousJob.output});throw Object.assign(failure(issue.code,issue.message),{wsl:issue});
    }
    this.emit({state:'installing',phase:'wsl-check',message:'Checking WSL prerequisites',error:null,progress:null,nextAction:'Wait for the WSL check.',retryable:false});
    const prerequisite=await this.probe({signal});if(!prerequisite.available)throw Object.assign(failure('WSL_REQUIRED',prerequisite.message),{wsl:prerequisite});
    this.emit({wslAvailable:true,restartRequired:false,nextAction:'Wait for QE setup to finish. You may cancel and resume this stage.'});
    if(signal.aborted)throw cancelled();
    const cache=path.join(this.root,'downloads'),notices=path.join(this.root,'notices');fs.mkdirSync(notices,{recursive:true});
    for(const asset of DOWNLOADS){
      this.emit({phase:'download',message:'Downloading '+asset.name,progress:null});
      await this.download(asset,cache,{signal,onProgress:value=>this.emit({progress:value})});
    }
    for(const name of ['SSSP_1.3.0_PBE_efficiency.json'])fs.copyFileSync(path.join(cache,name),path.join(this.root,name));
    for(const name of ['SSSP-LICENSE.txt','SSSP-README.md'])fs.copyFileSync(path.join(cache,name),path.join(notices,name));
    writeJSON(path.join(notices,'DOWNLOADS.json'),{assets:DOWNLOADS,rootfsChecksumSource:'https://cdimage.ubuntu.com/ubuntu-base/releases/24.04/release/SHA256SUMS',
      ssspSource:'https://archive.materialscloud.org/records/rcyfm-68h65',ssspCitation:'Prandini et al., npj Computational Materials 4,72(2018), DOI10.1038/s41524-018-0127-2',
      qeSource:'https://anaconda.org/conda-forge/qe',qeLicense:'GPL-2.0-only; full package license files retained. QE and complete dependency closure are SHA256-pinned conda-forge builds.',
      sources:'This optional installer downloads official upstream files directly for local use. It does not redistribute a Linux image. Source package links are recorded by Ubuntu package documentation.'});
    for(const name of ['prepare_qe.py','verify_qe.py'])fs.copyFileSync(path.join(__dirname,'qe-assets',name),path.join(this.root,name));
    writeJSON(path.join(this.root,'conda-lock.json'),CONDA_LOCK);
    this.emit({phase:'pseudopotentials',message:'Verifying every SSSP pseudopotential and recommended cutoff',progress:null});
    await this.run(this.python,['-B','-X','utf8',path.join(this.root,'prepare_qe.py'),'pseudos',path.join(cache,DOWNLOADS[1].name),path.join(this.root,'pseudos'),path.join(this.root,DOWNLOADS[2].name)],{signal,timeout:180000,onOutput:text=>this.log(text)});
    await this.run(this.python,['-B','-X','utf8',path.join(this.root,'prepare_qe.py'),'micromamba',path.join(cache,MAMBA.name),this.root],{signal,timeout:60000});
    if(prerequisite.distributions.some(name=>name.toLowerCase()===this.distribution.toLowerCase())){
      if(!this.state.importPrepared)throw failure('DISTRO_COLLISION','A distribution already has this profile name. Perfumer will not alter it.');
      this.emit({phase:'distribution-check',message:'Checking the existing private Linux distribution',progress:null});
      await this.ownedDistribution(signal);
    }else{
      this.emit({phase:'prepare',message:'Preparing the private Linux filesystem'});
      const tar=path.join(this.root,'owned-rootfs.tar');
      await this.run(this.python,['-B','-X','utf8',path.join(this.root,'prepare_qe.py'),'rootfs',path.join(cache,ROOTFS.name),tar,this.state.ownerToken],{signal,timeout:180000});
      this.emit({phase:'import',importPrepared:true,message:'Registering a separate Perfumer WSL 2 environment'});
      const installPath=path.join(this.root,'distribution');fs.mkdirSync(installPath,{recursive:true});
      await this.run(this.wsl,['--import',this.distribution,installPath,tar,'--version','2'],{signal,timeout:300000,onOutput:text=>this.log(text)});
      this.emit({phase:'distribution-start',message:'Starting the private WSL 2 distribution for the first time',progress:null});
      await this.ownedDistribution(signal);
    }
    this.emit({phase:'packages',message:'Installing the verified QE 7.5 binary environment'});
    const repositoryAddresses=[];
    for(const host of ['archive.ubuntu.com','security.ubuntu.com']){
      try{const {address}=await this.resolveHost(host);if(/^\d+\.\d+\.\d+\.\d+$/.test(address))repositoryAddresses.push(address+' '+host);}catch{}
    }
    await this.run(this.wsl,['--distribution',this.distribution,'--user','root','--exec','/usr/bin/setsid','--wait','/bin/bash','-s','--',linuxPath(this.root),this.state.ownerToken],
      {input:fs.readFileSync(path.join(__dirname,'qe-assets','provision.sh'),'utf8').replaceAll('\r\n','\n').replace('# PERFUMER_WINDOWS_REPOSITORY_ADDRESSES',repositoryAddresses.map(value=>`printf '%s\\n' '${value} # perfumer-repository' >> /etc/hosts`).join('\n')),signal,timeout:30*60*1000,onOutput:text=>this.log(text)});
    this.emit({phase:'verify',message:'Verifying MPI, all pseudopotentials, and a small silicon SCF calculation'});
    const evidence=await this.runVerification(signal,'scf');
    if(signal.aborted)throw cancelled();
    const config=createConfig(this.dataDir,this.root,this.distribution);writeJSON(path.join(this.root,'qe-config.json'),config);
    const defaultActivated=activateDefault(this.dataDir,config);
    this.emit({state:'ready',phase:'complete',message:'Ready — Quantum ESPRESSO '+evidence.qe_package_version+'; SSSP 1.3.0 PBE efficiency verified',progress:null,verification:evidence,installationVerification:evidence,defaultActivated,error:null,nextAction:'Use the verified QE environment for calculations.',retryable:false});
  }
  async runVerification(signal,mode='dependencies') {
    await this.ownedDistribution(signal);
    const output=await this.run(this.wsl,['--distribution',this.distribution,'--user','root','--exec','/usr/bin/python3',linuxPath(path.join(this.root,'verify_qe.py')),linuxPath(this.root),this.state.ownerToken,mode],
      {signal,timeout:mode==='scf'?200000:60000,onOutput:text=>this.log(text)});
    const line=output.split(/\r?\n/).find(line=>line.startsWith('PERFUMER_QE_RESULT='));
    if(!line)throw failure('VERIFICATION_FAILED','QE verification did not return a result.');
    const evidence=JSON.parse(line.slice('PERFUMER_QE_RESULT='.length));if(!evidence.success)throw failure('VERIFICATION_FAILED','QE verification failed.');
    writeJSON(path.join(this.root,'verification.json'),evidence);return evidence;
  }
  async verify({onProgress}={}) {
    if(this.active||activeInstallers.has(this.root)||this.status().running)throw failure('INSTALLER_BUSY','Windows or QE setup is still running.');
    this.state=readJSON(this.stateFile);if(!this.state?.ownerToken||!fs.existsSync(path.join(this.root,'qe-config.json')))throw failure('NOT_INSTALLED','Complete QE installation and its silicon calculation check first.');
    this.callback=onProgress;this.controller=new AbortController();const signal=this.controller.signal;
    const release=this.acquireLock();activeInstallers.set(this.root,this);this.running=true;this.operation='verify';this.owned=false;this.stopPromise=null;
    this.active=(async()=>{
      this.emit({phase:'verify',message:'Checking the private QE environment'});
      try{const evidence=await this.runVerification(signal,'dependencies');this.emit({state:'ready',phase:'complete',message:'Ready — Quantum ESPRESSO '+evidence.qe_package_version,verification:evidence,error:null});}
      catch(error){await this.stopOwned();if(signal.aborted)this.emit({phase:'complete',message:'QE dependency check cancelled.'});else{this.emit({state:'failed',phase:'verify',message:error.message,error:{code:error.code||'VERIFICATION_FAILED',message:error.message}});throw error;}}
    })().finally(()=>{release();activeInstallers.delete(this.root);this.active=null;this.running=false;this.callback=null;});
    await this.active;return this.status();
  }
  async installPrerequisites() {
    // Call only after the dedicated user-facing button explains UAC and reboot.
    // This is deliberately never called by install(), probe(), or app startup.
    if(this.platform!=='win32')throw failure('WINDOWS_REQUIRED','WSL prerequisites require Windows.');
    if(this.active||activeInstallers.has(this.root)||this.status().running)throw failure('INSTALLER_BUSY','Windows or QE setup is already running. Let it finish before retrying.');
    this.state=readJSON(this.stateFile,{ownerToken:crypto.randomUUID()});
    const priorJob=WSL.jobSnapshot(this.state.wslJob);
    if(priorJob?.receipt&&([3010,1641].includes(priorJob.receipt.exitCode)||priorJob.receipt.restartRequired||this.state.wslJob.restartRequired)&&WSL.sameBoot(this.state.wslJob.bootTime)){
      this.emit({...WSL.classify({exitCode:3010,message:priorJob.output}),progress:null,error:null});return this.status();
    }
    const powershell=path.win32.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
    this.controller=new AbortController();const signal=this.controller.signal;
    const release=this.acquireLock();activeInstallers.set(this.root,this);this.running=true;this.operation='prerequisites';this.owned=false;this.stopPromise=null;
    let continueQE=false;
    this.active=(async()=>{
      let monitor;
      try{
        this.emit({state:'installing',phase:'wsl-check',message:'Checking whether Windows WSL needs installation.',progress:null,error:null,nextAction:'Wait for the WSL check.',retryable:false});
        const before=await this.probe({signal});
        if(before.available){this.emit({...before,error:null,progress:null});continueQE=true;return;}
        const id=crypto.randomUUID(),prefix=path.join(this.root,'wsl-'+id);
        const job={id,receipt:prefix+'.json',stdout:prefix+'.out.log',stderr:prefix+'.err.log',stdin:prefix+'.stdin',bootTime:WSL.bootTime()};
        fs.writeFileSync(job.stdin,'');
        this.emit({state:'installing',phase:'wsl-elevation',message:'Approve the Windows administrator prompt to install WSL. Windows may require a restart.',progress:null,error:null,wslJob:job,wslAvailable:false,
          nextAction:'Approve the Windows administrator prompt. If it is hidden, check the Windows taskbar.',retryable:false,restartRequired:false});
        const poll=()=>{
          const snapshot=WSL.jobSnapshot(this.state.wslJob);
          if(snapshot?.receipt?.state==='running')this.emit({phase:snapshot.receipt.phase||'wsl-install',message:'Windows is installing WSL. Progress below is reported by Windows when available.',progress:snapshot.progress,nextAction:'Wait for Windows setup to finish. A required restart will be shown here.'});
        };
        monitor=setInterval(poll,700);monitor.unref?.();
        let launchError;
        try{
          await this.run(powershell,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(WSL.elevationScript(job,{update:before.code==='WSL_UPDATE_REQUIRED'}),'utf16le').toString('base64')],
            {signal,timeout:45*60*1000,wslJob:job,onChild:child=>this.emit({wslJob:{...job,launcherPid:child.pid}}),
              onOutput:text=>{this.log(text);if(text.includes('PERFUMER_WSL_ELEVATED'))this.emit({phase:'wsl-install',message:'Administrator approval received. Windows is installing WSL.',progress:null,nextAction:'Wait for Windows setup to finish.'});}});
        }catch(error){launchError=error;}
        clearInterval(monitor);monitor=null;
        this.emit({wslJob:{...this.state.wslJob,launcherPid:null}});
        const snapshot=WSL.jobSnapshot(this.state.wslJob),receipt=snapshot?.receipt;
        if(snapshot?.output)this.log('\nWindows WSL setup output:\n'+snapshot.output+'\n');
        if(snapshot?.running){
          this.emit({state:'installing',phase:receipt?.phase||'wsl-install',message:'Windows WSL setup is still running. Reopen settings to follow the same operation.',progress:snapshot.progress,nextAction:'Let Windows setup finish, then choose Check again. Do not start another installer.',error:null});return;
        }
        if(receipt&&([3010,1641].includes(receipt.exitCode)||receipt.restartRequired||WSL.classify(snapshot.output).state==='restart-required')){
          this.emit({...WSL.classify({exitCode:3010,message:snapshot.output}),wslJob:{...this.state.wslJob,restartRequired:true},progress:null,error:null,restartMayBeRequired:true});return;
        }
        if(launchError||!receipt||receipt.state==='failed'||receipt.exitCode!==0){
          const error=launchError||failure('WSL_INSTALL_FAILED',receipt?.message||snapshot?.output||'Windows setup did not return a completion receipt. Choose Check again before retrying.');
          error.exitCode=receipt?.exitCode??error.exitCode;
          if(snapshot?.output)error.message+='\n'+snapshot.output;
          throw error;
        }
        this.emit({state:'installing',phase:'wsl-verify',message:'Windows setup exited. Checking whether WSL is actually available.',progress:null,nextAction:'Wait for the WSL check.'});
        const after=await this.probe({signal});
        if(!after.available){this.emit({...after,wslAvailable:false,progress:null,error:{code:after.code,message:after.message,details:after.details}});return;}
        this.emit({...after,error:null,progress:null});continueQE=true;
      }catch(error){
        const issue=WSL.classify(error);
        this.emit({...issue,progress:null,error:{code:issue.code,message:issue.message,details:issue.details}});
        throw error;
      }finally{
        if(monitor)clearInterval(monitor);
      }
    })().finally(()=>{release();activeInstallers.delete(this.root);this.active=null;this.running=false;});
    await this.active;
    // This remains the same explicit installation action. System elevation is
    // over; import/provisioning always uses the original user's WSL identity.
    if(continueQE)return this.install();
    return this.status();
  }
  async cancel() {
    const pending=this.active;if(!pending)return this.status();
    // Stopping the unelevated waiter cannot cancel Windows servicing safely.
    // Keep its lock/receipt alive so a second click cannot launch another worker.
    if(this.operation==='prerequisites'){this.emit({nextAction:'Windows setup continues in the background. Let it finish; reopen settings or choose Check again afterward.'});return this.status();}
    this.controller.abort();await this.stopOwned();await pending.catch(()=>{});return this.status();
  }
  assertIdleForMigration() {
    const status=this.status();
    if(status.running&&(this.operation==='prerequisites'||/^wsl-/.test(status.phase||'')))
      throw failure('WSL_INSTALLER_BUSY','Windows WSL setup is still running. Wait for it to finish before moving the workspace data folder.');
  }
}
module.exports={createInstaller:options=>new Installer(options),DOWNLOADS,GUIDE_URL,
  _test:{decode,linuxPath,download,command,createConfig,activateDefault,hashFile,Installer}};
