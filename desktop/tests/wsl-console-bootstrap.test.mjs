import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import WSL from '../wsl-prerequisites.cjs';

const quote=value=>"'"+String(value).replaceAll("'","''")+"'";
const powershell=path.win32.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
function execute(script,env={}) {
  const result=spawnSync(powershell,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],
    {encoding:'utf8',windowsHide:true,timeout:30000,env:{...process.env,...env}});
  assert.equal(result.status,0,result.error?.message||result.stderr||result.stdout);
  return result;
}

// Exercise the real Windows process boundary, with a harmless native executable
// replacing wsl.exe. No UAC, WSL command, registry or feature changes are made.
test('fresh WSL bootstrap receives a hidden real console without a CMD workaround', {skip:process.platform!=='win32',timeout:60000},t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),"perfumer wsl console ' "));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const executable=path.join(directory,'console-fixture.exe'),report=path.join(directory,'console.json');
  const native=`using System;
using System.IO;
using System.Runtime.InteropServices;
public class ConsoleFixture {
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int kind);
  [DllImport("kernel32.dll")] static extern bool GetConsoleMode(IntPtr handle,out uint mode);
  [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  public static int Main(string[] args) {
    uint mode;
    bool input=GetConsoleMode(GetStdHandle(-10),out mode),output=GetConsoleMode(GetStdHandle(-11),out mode);
    IntPtr window=GetConsoleWindow();
    string json="{\\"inputConsole\\":"+input.ToString().ToLowerInvariant()+",\\"outputConsole\\":"+output.ToString().ToLowerInvariant()+",\\"hasConsole\\":"+(window!=IntPtr.Zero).ToString().ToLowerInvariant()+",\\"visible\\":"+IsWindowVisible(window).ToString().ToLowerInvariant()+",\\"arguments\\":\\""+String.Join(" ",args)+"\\"}";
    File.WriteAllText(Environment.GetEnvironmentVariable("PERFUMER_CONSOLE_REPORT"),json);
    return Int32.Parse(Environment.GetEnvironmentVariable("PERFUMER_CONSOLE_EXIT")??"0");
  }
}`;
  execute(`$ErrorActionPreference='Stop';Add-Type -TypeDefinition @'\n${native}\n'@ -OutputAssembly ${quote(executable)} -OutputType ConsoleApplication`);

  for(const [name,update,exitCode,redirected] of [['install',false,0,false],['update',true,0,false],['reboot',false,3010,false],['old-redirected',false,0,true]]){
    const prefix=path.join(directory,name),job={receipt:prefix+'.json',stdout:prefix+'.out',stderr:prefix+'.err',stdin:prefix+'.stdin'};
    fs.writeFileSync(job.stdin,'');
    const launcher=WSL.elevationScript(job,{update});
    let worker=Buffer.from(/'-EncodedCommand','([^']+)'/.exec(launcher)[1],'base64').toString('utf16le');
    const productionPath="$wsl=Join-Path $env:SystemRoot 'System32\\wsl.exe'";
    assert(worker.includes(productionPath));
    worker=worker.replace(productionPath,'$wsl='+quote(executable));
    if(redirected)worker=worker.replace("$code=Run-Fixed $wsl $arguments 'wsl-install' $true","$code=Run-Fixed $wsl $arguments 'wsl-install' $false");
    execute("function Get-WindowsOptionalFeature { @{State='Enabled'} }\n"+worker,{PERFUMER_CONSOLE_REPORT:report,PERFUMER_CONSOLE_EXIT:String(exitCode)});
    const observed=JSON.parse(fs.readFileSync(report)),receipt=JSON.parse(fs.readFileSync(job.receipt));
    assert.equal(observed.inputConsole,!redirected,name+': stdin must remain a console for WSL bootstrap');
    if(!redirected){assert.equal(observed.outputConsole,true);assert.equal(observed.hasConsole,true);assert.equal(observed.visible,false);}
    assert.equal(observed.arguments,update?'--update --web-download':'--install --no-distribution --web-download');
    assert.equal(receipt.state,'completed');assert.equal(receipt.exitCode,exitCode);
  }
});
