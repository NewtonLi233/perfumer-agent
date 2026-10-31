'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const GUIDE_URL = 'https://learn.microsoft.com/en-us/windows/wsl/install';
const ADMINISTRATOR_COMMAND = 'wsl --install --no-distribution --web-download';
const bootTime = () => Date.now() - os.uptime() * 1000;
function readJSON(file) {try{return JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));}catch{return null;}}
function alive(pid) {if(!Number.isSafeInteger(pid)||pid<1)return false;try{process.kill(pid,0);return true;}catch(error){return error.code==='EPERM';}}
function sameBoot(time) {return Number.isFinite(time)&&Math.abs(time-bootTime())<120000;}
function noDistributions(text) {return /WSL_E_DEFAULT_DISTRO_NOT_FOUND|WSL_E_NO_DISTRIBUTIONS|no (?:installed )?distributions|has no installed distributions|没有已安装的分发|没有安装的分发|未安装.*分发|インストール.*ディストリビューション.*ありません/i.test(text);}
function prerequisiteOutput(text) {return /0x8007019e|0x80370102|0x800701bc|HCS_E_HYPERV_NOT_INSTALLED|WSL_E_(?:WSL_OPTIONAL_COMPONENT_REQUIRED|WSL_NOT_INSTALLED|VIRTUAL_MACHINE_PLATFORM_REQUIRED)|WSL ?2.*not supported|press any key to install|按任意键.*安装|任意のキー.*インストール/i.test(text);}
function classify(error) {
  const details=String(error?.message||error||'WSL did not report readiness.').replace(/\0/g,'').slice(-6000);
  const code=error?.code,exitCode=error?.exitCode;
  const base={available:false,state:'prerequisite',phase:'wsl-check',retryable:true,details,guideURL:GUIDE_URL,administratorCommand:ADMINISTRATOR_COMMAND};
  if(code==='ENOENT'||/0x8007019e|WSL_E_WSL_OPTIONAL_COMPONENT_REQUIRED|WSL_E_WSL_NOT_INSTALLED|press any key to install.*(?:WSL|Windows Subsystem for Linux)|按任意键.*安装.*(?:WSL|Linux)|任意のキー.*インストール/i.test(details))
    return {...base,code:'WSL_REQUIRED',message:'Windows WSL is not installed or enabled.',nextAction:'Install WSL with the button below and approve the Windows administrator prompt.'};
  if(/0x80370102|HCS_E_HYPERV_NOT_INSTALLED|WSL_E_VIRTUAL_MACHINE_PLATFORM_REQUIRED|virtuali[sz]ation.*(?:disabled|not enabled)|WSL ?2.*not supported/i.test(details))
    return {...base,code:'WSL_VIRTUALIZATION_REQUIRED',message:'WSL 2 cannot start with the current Windows virtualization settings.',nextAction:'Enable Virtual Machine Platform and CPU virtualization in BIOS/UEFI, restart Windows, then check again. See the Microsoft guide.'};
  if(exitCode===3010||exitCode===1641||/restart.*(?:required|take effect)|reboot.*(?:required|take effect)|not.*effective.*(?:reboot|restart)|重(?:新[启啟]动|[启啟]).*(?:生效|需要)|需要.*重(?:新[启啟]动|[启啟])|再起動.*(?:必要|有効)/i.test(details))
    return {...base,state:'restart-required',phase:'restart-required',code:'WSL_RESTART_REQUIRED',restartRequired:true,message:'Windows must restart before WSL setup can continue.',nextAction:'Save your work and restart Windows. Reopen Perfumer and choose Check again / Continue setup.'};
  if(/0x800701bc|WSL_E_KERNEL.*(?:UPDATE|MISSING)|kernel.*(?:update|missing)/i.test(details))
    return {...base,code:'WSL_UPDATE_REQUIRED',message:'The WSL kernel needs to be installed or updated.',nextAction:'Choose Install / repair WSL, or run wsl --update --web-download in an administrator PowerShell window, then check again.',administratorCommand:'wsl --update --web-download'};
  if(exitCode===1223||/PERFUMER_UAC_CANCELLED|0x800704c7/i.test(details))
    return {...base,code:'WSL_ELEVATION_CANCELLED',message:'The Windows administrator prompt was cancelled.',nextAction:'Choose Install / repair WSL again and approve the Windows prompt.'};
  if(/0x80070005|access.*denied|requires elevation|requested operation requires elevation|拒绝访问|アクセス.*拒否/i.test(details))
    return {...base,code:'WSL_PERMISSION_DENIED',message:'Windows denied permission to install WSL.',nextAction:'Retry and approve the administrator prompt, or ask your computer administrator to run the command shown below.'};
  if(/0x80072|0x800704cf|network|download.*fail|connection.*(?:fail|timed out)|proxy|网络|网络连接/i.test(details))
    return {...base,code:'WSL_NETWORK_FAILED',message:'Windows could not download WSL.',nextAction:'Check your internet connection and proxy, then retry Install / repair WSL. The web-download command below avoids the Microsoft Store.'};
  if(/invalid (?:command.line )?(?:option|argument)|unrecognized (?:option|argument)|unsupported.*(?:option|argument)|无效.*(?:选项|参数)|無効.*(?:オプション|引数)/i.test(details))
    return {...base,code:'WSL_UPDATE_REQUIRED',message:'This Windows WSL version does not support the installation command.',nextAction:'Install Windows updates (Windows 10 build 19041 or later is required), then install the current WSL MSI from the Microsoft installation guide and check again. On supported WSL versions, an administrator can run wsl --update --web-download.'};
  if(code==='COMMAND_TIMEOUT')
    return {...base,code:'WSL_CHECK_TIMEOUT',message:'Windows did not finish the WSL check in time.',nextAction:'If Windows setup is still running, let it finish. Then choose Check again; restart Windows if setup requests it.'};
  return {...base,code:'WSL_CHECK_FAILED',message:'WSL is not ready yet.',nextAction:'Choose Install / repair WSL, then Check again. If it fails again, use the command and Microsoft guide below; details are retained in the setup log.'};
}
async function probe({platform,wsl,run,signal}) {
  if(platform!=='win32')return {...classify('Managed QE requires Windows x64 and WSL 2.'),code:'WINDOWS_REQUIRED',retryable:false};
  let output='',statusError;
  try{output=await run(wsl,['--status'],{signal,timeout:20000});}
  catch(error){if(signal?.aborted)throw error;statusError=error;if(!noDistributions(error.message))return classify(error);}
  // --status may succeed while reporting WSL 2 configuration errors.
  if(prerequisiteOutput(output))return classify(output);
  let listed='';
  try{listed=await run(wsl,['--list','--quiet'],{signal,timeout:20000});}
  catch(error){if(signal?.aborted)throw error;if(!noDistributions(error.message))return classify(error);}
  if(prerequisiteOutput(listed))return classify(listed);
  const distributions=noDistributions(listed)?[]:listed.split(/\r?\n/).map(x=>x.replace(/\0/g,'').trim()).filter(Boolean);
  return {available:true,state:'wsl-ready',phase:'wsl-ready',code:null,retryable:true,wslAvailable:true,restartRequired:false,
    message:distributions.length?'WSL is detected. Perfumer can prepare its private Linux environment.':'WSL is detected; no Linux distribution is installed yet. Perfumer will create its own WSL 2 environment.',
    nextAction:'Continue QE setup to create or check the private distribution, install QE, and run its verification calculation.',
    distributions,details:(output||statusError?.message||'').trim(),guideURL:GUIDE_URL,administratorCommand:ADMINISTRATOR_COMMAND};
}
function decode(buffer) {return buffer.includes(0)?buffer.toString('utf16le').replace(/^\uFEFF/,''):buffer.toString('utf8').replace(/^\uFEFF/,'');}
function tail(file) {try{const fd=fs.openSync(file,'r');try{const size=fs.fstatSync(fd).size,start=Math.max(0,size-16384);const buffer=Buffer.alloc(size-start);fs.readSync(fd,buffer,0,buffer.length,start);return decode(buffer);}finally{fs.closeSync(fd);}}catch{return '';}}
function jobSnapshot(job) {
  if(!job?.receipt)return null;
  const receipt=readJSON(job.receipt),output=[tail(job.stdout),tail(job.stderr)].filter(Boolean).join('\n');
  const running=sameBoot(job.bootTime)&&(receipt?.state==='running'?alive(receipt.pid):!receipt?.state||receipt.state==='launching'?alive(job.launcherPid):false);
  const matches=[...output.matchAll(/(?:^|[\s[(])(\d{1,3}(?:[.,]\d+)?)\s*%/g)];
  const percent=matches.length?Number(matches.at(-1)[1].replace(',','.')):NaN;
  return {receipt,output,running,progress:running&&Number.isFinite(percent)&&percent>=0&&percent<=100?{percent,source:'wsl-output',label:receipt?.phase||'wsl-install'}:null};
}
function quote(value) {return "'"+String(value).replaceAll("'","''")+"'";}
function elevationScript(job,{update=false}={}) {
  // Only fixed OS commands are elevated. All paths remain literal PS strings.
  // A separate durable receipt lets a restarted app follow this same operation.
  const worker=`
$ErrorActionPreference='Stop'
$receipt=${quote(job.receipt)}
$out=${quote(job.stdout)}
$err=${quote(job.stderr)}
$stdin=${quote(job.stdin)}
$encoding=New-Object System.Text.UTF8Encoding($false)
function Save-State($state,$phase,$exitCode,$message) {
  $value=@{state=$state;phase=$phase;pid=$PID;exitCode=$exitCode;message=$message;restartRequired=[bool]$script:restart;updatedAt=[DateTime]::UtcNow.ToString('o')}
  [IO.File]::WriteAllText($receipt,($value|ConvertTo-Json -Compress),$encoding)
}
function Run-Fixed($exe,$arguments,$phase,$console=$false) {
  Save-State 'running' $phase $null ''
  if ($console) {
    # The inbox WSL bootstrap requires console handles. Redirecting even an empty
    # stdin makes fresh installations refuse to start. Keep the real console hidden.
    [IO.File]::WriteAllText($out,('Starting wsl.exe '+($arguments -join ' ')), $encoding)
    [IO.File]::WriteAllText($err,'',$encoding)
    $p=Start-Process -FilePath $exe -ArgumentList $arguments -WindowStyle Hidden -Wait -PassThru
    [IO.File]::AppendAllText($out,([Environment]::NewLine+'WSL process exited '+$p.ExitCode),$encoding)
  } else {
    $p=Start-Process -FilePath $exe -ArgumentList $arguments -WindowStyle Hidden -RedirectStandardInput $stdin -RedirectStandardOutput $out -RedirectStandardError $err -Wait -PassThru
  }
  return $p.ExitCode
}
try {
  Save-State 'running' 'wsl-install' $null ''
  $wsl=Join-Path $env:SystemRoot 'System32\\wsl.exe'
  $code=0
  if (!(Test-Path -LiteralPath $wsl)) {
    $dism=Join-Path $env:SystemRoot 'System32\\dism.exe'
    foreach ($feature in @('Microsoft-Windows-Subsystem-Linux','VirtualMachinePlatform')) {
      $code=Run-Fixed $dism @('/online','/enable-feature',('/featurename:'+$feature),'/all','/norestart') 'wsl-features'
      if ($code -eq 3010 -or $code -eq 1641) {$script:restart=$true}
      elseif ($code -ne 0) {throw ('Windows optional feature installation exited '+$code)}
    }
    if ($script:restart) {Save-State 'completed' 'restart-required' 3010 '';exit 0}
    if (!(Test-Path -LiteralPath $wsl)) {throw 'WSL is still missing. Restart Windows and retry, or update Windows using the Microsoft guide.'}
  }
  $arguments=${update?"@('--update','--web-download')":"@('--install','--no-distribution','--web-download')"}
  $code=Run-Fixed $wsl $arguments 'wsl-install' $true
  if ($code -eq 0) {
    try {
      foreach ($feature in @('Microsoft-Windows-Subsystem-Linux','VirtualMachinePlatform')) {
        $featureState=(Get-WindowsOptionalFeature -Online -FeatureName $feature -ErrorAction Stop).State
        if ($featureState -eq 'EnablePending' -or $featureState -eq 'DisablePending') {$script:restart=$true}
      }
    } catch {}
  }
  Save-State 'completed' 'wsl-install' $code ''
} catch {
  Save-State 'failed' 'wsl-install' $null $_.Exception.Message
  exit 1
}`;
  const encoded=Buffer.from(worker,'utf16le').toString('base64');
  return `$ErrorActionPreference='Stop';try {$exe=Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'; $p=Start-Process -FilePath $exe -ArgumentList @('-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand','${encoded}') -Verb RunAs -WindowStyle Hidden -PassThru; Write-Output 'PERFUMER_WSL_ELEVATED'; $p.WaitForExit(); exit $p.ExitCode} catch {if ($_.Exception.NativeErrorCode -eq 1223 -or $_.Exception.InnerException.NativeErrorCode -eq 1223) {Write-Output 'PERFUMER_UAC_CANCELLED';exit 1223}; Write-Output $_.Exception.Message;exit 1}`;
}
module.exports={GUIDE_URL,ADMINISTRATOR_COMMAND,probe,classify,jobSnapshot,elevationScript,bootTime,sameBoot,noDistributions};
