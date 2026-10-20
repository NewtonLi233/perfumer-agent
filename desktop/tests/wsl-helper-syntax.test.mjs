import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import WSL from '../wsl-prerequisites.cjs';

test('Windows PowerShell parses both hidden launcher and elevated worker without executing either', {skip:process.platform!=='win32'},t=>{
  const unusual="C:\\Users\\A User\\资料 ' folder\\qe\\wsl-job";
  const launcher=WSL.elevationScript({receipt:unusual+'.json',stdout:unusual+'.out',stderr:unusual+'.err',stdin:unusual+'.stdin'});
  const worker=Buffer.from(/'-EncodedCommand','([^']+)'/.exec(launcher)[1],'base64').toString('utf16le');
  assert(Buffer.from(launcher,'utf16le').toString('base64').length<30000,'encoded launcher fits the Windows command-line limit');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'perfumer-wsl-parser-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const sources=[launcher,worker].map((source,index)=>{const file=path.join(directory,index+'.ps1');fs.writeFileSync(file,source,'utf8');return file.replaceAll("'","''");});
  const parser=`$ErrorActionPreference='Stop';foreach ($file in @('${sources.join("','")}')) {$source=[IO.File]::ReadAllText($file);$tokens=$null;$errors=$null;[void][Management.Automation.Language.Parser]::ParseInput($source,[ref]$tokens,[ref]$errors);if ($errors.Count) {$errors|ForEach-Object {Write-Output $_.Message};exit 1}};Write-Output 'PARSED_TWO_HELPERS'`;
  const result=spawnSync(path.win32.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(parser,'utf16le').toString('base64')],{encoding:'utf8',windowsHide:true,timeout:20000});
  assert.equal(result.status,0,result.error?.message||result.stderr||result.stdout);assert.match(result.stdout,/PARSED_TWO_HELPERS/);
});
