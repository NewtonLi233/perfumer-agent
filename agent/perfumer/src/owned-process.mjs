/** Owned scientific processes: Windows Job Object, POSIX dedicated process group. */
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
const launcher=fileURLToPath(new URL('./owned-job.ps1',import.meta.url));
const quoteWindows=value=>'"'+String(value).replace(/(\\*)"/g,'$1$1\\"').replace(/(\\+)$/,'$1$1')+'"';

export function runOwnedProcess(command,args,{cwd,env,signal,onStdout,onStderr,onStop,
  graceMs=15000,settleMs=5000,timeoutMs=40*60*1000,memoryLimitBytes}={}) {
  signal?.throwIfAborted();
  if(!path.isAbsolute(command)) throw new Error('An owned process requires an explicitly resolved executable path.');
  let executable=command,arguments_=args,launchFile;
  if(process.platform==='win32') {
    launchFile=path.join(cwd,'.perfumer-jobs','launch-'+crypto.randomUUID()+'.json');
    fs.mkdirSync(path.dirname(launchFile),{recursive:true});
    if(memoryLimitBytes!==undefined&&(!Number.isSafeInteger(memoryLimitBytes)||memoryLimitBytes<64*1024**2)) throw new Error('Invalid owned process memory limit.');
    fs.writeFileSync(launchFile,JSON.stringify({command:[command,...args].map(quoteWindows).join(' '),cwd,ownerPid:process.pid,memoryLimitBytes}),{flag:'wx',mode:0o600});
    executable=path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
    arguments_=['-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',launcher,'-LaunchFile',launchFile];
  }
  return new Promise((resolve,reject)=>{
    let failure,stopTimer,settleTimer,settled=false,exited=false;
    const child=spawn(executable,arguments_,{cwd,env,windowsHide:true,detached:process.platform!=='win32',stdio:['ignore','pipe','pipe']});
    const killOwned=()=>{
      if(!child.pid) return;
      try { if(process.platform==='win32') child.kill('SIGKILL'); else process.kill(-child.pid,'SIGKILL'); }
      catch(error) { if(error.code!=='ESRCH') failure=Object.assign(new Error('Could not terminate the owned scientific process.'),{code:'PROCESS_CLEANUP_FAILED',cause:error}); }
    };
    const finish=(error,code)=>{
      if(settled) return; settled=true;
      clearTimeout(timeout);clearTimeout(stopTimer);clearTimeout(settleTimer);
      signal?.removeEventListener('abort',onAbort);
      child.stdout?.destroy();child.stderr?.destroy();
      if(launchFile) { try { fs.unlinkSync(launchFile); } catch {} }
      if(error) reject(error); else resolve({code});
    };
    const forceStop=()=>{
      killOwned();
      // Never let a descendant's inherited stdio delay completion indefinitely.
      settleTimer=setTimeout(()=>finish(exited?failure:Object.assign(new Error('Owned process cleanup timed out. Check the calculation environment before retrying.'),{code:'PROCESS_CLEANUP_TIMEOUT',cause:failure})),settleMs);
    };
    const stop=reason=>{
      if(failure||settled) return;
      failure=reason;
      try { onStop?.(); } catch(error) { failure.cause=error; }
      stopTimer=setTimeout(forceStop,graceMs);
    };
    const onAbort=()=>stop(Object.assign(new Error('Calculation cancelled by the user.'),{name:'AbortError'}));
    const timeout=setTimeout(()=>stop(Object.assign(new Error('Scientific calculation exceeded its time limit.'),{code:'TOOL_TIMEOUT'})),timeoutMs);
    child.stdout?.on('data',chunk=>onStdout?.(chunk));child.stderr?.on('data',chunk=>onStderr?.(chunk));
    child.on('error',error=>{killOwned();finish(error);});
    child.on('exit',code=>{
      exited=true;
      // The Windows launcher closes its job before exit. POSIX children in this
      // worker's dedicated group are also reclaimed when the root exits first.
      if(process.platform!=='win32') killOwned();
      if(failure) finish(failure);
      else settleTimer=setTimeout(()=>finish(null,code),Math.min(settleMs,250));
    });
    child.on('close',code=>finish(failure,code));
    signal?.addEventListener('abort',onAbort,{once:true});
    if(signal?.aborted) onAbort();
  });
}
