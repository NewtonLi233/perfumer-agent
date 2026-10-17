// Exercise native extraction/languages, then build the complete upstream template
// and install/uninstall a fixture with independent identities and no shortcuts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {prepareInstallerInclude} from './prepare-installer.mjs';
import {shortSource} from './short-source.mjs';
const require=createRequire(import.meta.url);
const {getMakeNsisPath}=require('app-builder-lib/out/toolsets/windows.js');
const desktop=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const work=fs.mkdtempSync(path.join(os.tmpdir(),'pic-')),payload=path.join(work,'payload');fs.mkdirSync(payload);
fs.writeFileSync(path.join(payload,'app.txt'),'Installer integration fixture.');
fs.mkdirSync(path.join(payload,'子目录'));fs.writeFileSync(path.join(payload,'子目录','data.txt'),'Unicode paths are retained.');
const deep=path.join('scientific-'+('a'.repeat(55)),'runtime-'+('b'.repeat(55)),'长文件名称.txt');
fs.mkdirSync(path.dirname(path.join(payload,deep)),{recursive:true});fs.writeFileSync(path.join(payload,deep),'Long nested paths are retained.');
const maker=await getMakeNsisPath();
const run=(exe,args,options={})=>{
  const r=spawnSync(exe,args,{windowsHide:true,encoding:'utf8',timeout:45000,...options});
  assert.equal(r.error,undefined,r.error?.message);assert.equal(r.status,0,r.stdout+'\n'+r.stderr);return r;
};
const script=path.join(work,'test.nsi'),exe=path.join(work,'test.exe');
const source=shortSource(payload);
const mappings=[[1033,1033],[1041,1033],[1031,1033],[2052,2052],[4100,2052],[1028,1028],[3076,1028],[5124,1028]];
fs.writeFileSync(script,`Unicode true
RequestExecutionLevel user
SetCompressor zlib
SetCompress auto
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "WinMessages.nsh"
!include "${path.join(desktop,'node_modules/app-builder-lib/templates/nsis/include/StdUtils.nsh')}"
!include "${path.join(desktop,'build/installer-ui.nsh')}"
OutFile "${exe}"
Name "Perfumer installer integration check"
InstallDir "${path.join(work,'default')}"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "TradChinese"
!insertmacro customHeader
Function .onInit
  !insertmacro preInit
  WriteINIStr "${path.join(work,'language.ini')}" "system" "default" "$LANGUAGE"
  !insertmacro MUI_LANGDLL_DISPLAY
FunctionEnd
Section
  SetOutPath "$INSTDIR"
  File /r "${source.path}\\*.*"
${mappings.map(([id])=>`  StrCpy $0 ${id}\n  !insertmacro perfumerMapWindowsLanguage\n  WriteINIStr "${path.join(work,'language.ini')}" "mapping" "${id}" "$LANGUAGE"`).join('\n')}
SectionEnd
`);
try {run(maker.path,['-V3','-WX',script],{env:{...process.env,...maker.env}});}
finally {source.close();}
assert.equal(fs.existsSync(source.path),false);
assert.equal(fs.readFileSync(path.join(payload,'app.txt'),'utf8'),'Installer integration fixture.');
let longestPath=0;
for(const existing of [false,true]){
  const out=path.join(work,existing?'已有文件':'中文安装路径-'+('p'.repeat(53)));
  if(existing){fs.mkdirSync(out);fs.writeFileSync(path.join(out,'keep-me.txt'),'Unrelated existing file.');}
  run(exe,['/S',`/D=${out}`]);
  assert.equal(fs.readFileSync(path.join(out,'app.txt'),'utf8'),'Installer integration fixture.');
  assert.equal(fs.readFileSync(path.join(out,'子目录','data.txt'),'utf8'),'Unicode paths are retained.');
  assert.equal(fs.readFileSync(path.join(out,deep),'utf8'),'Long nested paths are retained.');
  longestPath=Math.max(longestPath,path.join(out,deep).length);
  if(existing)assert.equal(fs.readFileSync(path.join(out,'keep-me.txt'),'utf8'),'Unrelated existing file.');
}
const languageBytes=fs.readFileSync(path.join(work,'language.ini'));
const languageText=languageBytes.toString(languageBytes[0]===0xff&&languageBytes[1]===0xfe?'utf16le':'utf8').replace(/^\uFEFF/,'');
for(const [id,expected] of mappings)assert.match(languageText,new RegExp(`(?:^|\\n)${id}=${expected}\\r?(?:\\n|$)`));
const include=prepareInstallerInclude(payload,path.join(work,'generated'));
const generated=fs.readFileSync(path.join(path.dirname(include),'installSection.nsh'),'utf8');
assert.match(generated,/!insertmacro CHECK_APP_RUNNING/);
assert.match(generated,/!insertmacro uninstallOldVersion SHELL_CONTEXT/);
assert.match(generated,/!insertmacro addStartMenuLink/);
assert.match(generated,/!insertmacro addDesktopLink/);
const header=fs.readFileSync(include,'utf8');
assert.match(header,/!define APP_BUILD_DIR/);assert.match(header,/SetCompressor \/FINAL zlib/);
// Exercise the complete builder template, including its first uninstaller pass.
// Distinct identities also keep any future fixture execution clear of Perfumer's
// registry, shortcut, application-data and updater-cache names.
const fixtureName='perfumer-installer-check-'+Date.now(),productName='PerfumerCheck'+Date.now(),fixtureGuid=randomUUID();
fs.copyFileSync(exe,path.join(payload,productName+'.exe'));
const fixtureOutput=path.join(work,'builder-output'),fixtureConfig=path.join(work,'builder-config.json');
const fixtureSource=shortSource(payload);
const fixtureInclude=prepareInstallerInclude(fixtureSource.path,path.join(work,'full-template'));
const config=JSON.parse(fs.readFileSync(path.join(desktop,'package.json'),'utf8')).build;
fs.writeFileSync(fixtureConfig,JSON.stringify({...config,appId:'org.perfumer.installercheck.'+Date.now(),productName,
  extraMetadata:{name:fixtureName},directories:{output:fixtureOutput,buildResources:path.join(desktop,'build')},
  win:{...config.win,signAndEditExecutable:false},nsis:{...config.nsis,include:fixtureInclude,guid:fixtureGuid,
    createDesktopShortcut:false,createStartMenuShortcut:false,shortcutName:productName,artifactName:'fixture-setup.exe',
    deleteAppDataOnUninstall:false,runAfterFinish:false}},null,2));
let completeBuild;
try{
  completeBuild=run(process.execPath,[path.join(desktop,'node_modules/electron-builder/cli.js'),'--projectDir',desktop,
    '--prepackaged',payload,'--config',fixtureConfig,'--win','nsis','--x64','--publish','never'],
    {cwd:desktop,timeout:180000,maxBuffer:8*1024*1024,env:{...process.env,ELECTRON_BUILDER_7Z_FILTER:'BCJ'}});
}finally{fixtureSource.close();}
fs.writeFileSync(path.join(work,'full-template-build.log'),completeBuild.stdout+'\n'+completeBuild.stderr);
assert.doesNotMatch(completeBuild.stdout+completeBuild.stderr,/custom NSIS script is used/);
const fullInstaller=path.join(fixtureOutput,'fixture-setup.exe');assert(fs.statSync(fullInstaller).size>100000);
const installDirectory=path.join(work,productName),profile=path.join(process.env.APPDATA,productName);
const cache=path.join(process.env.LOCALAPPDATA,fixtureName+'-updater');
const installKey='HKCU\\Software\\'+fixtureGuid,uninstallKey='HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\'+fixtureGuid;
const registry=key=>spawnSync('reg.exe',['query',key,'/reg:64'],{windowsHide:true,encoding:'utf8'});
for(const key of [installKey,uninstallKey])assert.equal(registry(key).status,1,'Fixture registry key must be new');
assert(!fs.existsSync(profile));assert(!fs.existsSync(cache));
fs.mkdirSync(profile);fs.writeFileSync(path.join(profile,'retain.txt'),'Fixture user data must survive uninstall.',{flag:'wx'});
run(fullInstaller,['/S','/currentuser',`/D=${installDirectory}`]);
assert.equal(fs.readFileSync(path.join(installDirectory,'app.txt'),'utf8'),'Installer integration fixture.');
assert.equal(fs.readFileSync(path.join(installDirectory,'子目录','data.txt'),'utf8'),'Unicode paths are retained.');
assert.equal(fs.readFileSync(path.join(installDirectory,deep),'utf8'),'Long nested paths are retained.');
assert(fs.existsSync(path.join(cache,'installer.exe')),'Native section retains the upstream updater cache copy');
for(const key of [installKey,uninstallKey])assert.equal(registry(key).status,0,'Fixture registration exists');
const uninstallerName='Uninstall '+productName+'.exe';
const uninstaller=fs.readFileSync(path.join(installDirectory,uninstallerName));
assert.equal(uninstaller.subarray(0,2).toString(),'MZ');assert(uninstaller.length>100000);
// Run a copy outside the owned install directory so its removal can finish
// synchronously, without NSIS launching a detached temporary copy.
const uninstallCopy=path.join(work,'fixture-uninstaller.exe');fs.writeFileSync(uninstallCopy,uninstaller);
run(uninstallCopy,['/S','/currentuser',`_?=${installDirectory}`]);
assert(!fs.existsSync(installDirectory),'Fixture application directory removed');
for(const key of [installKey,uninstallKey])assert.equal(registry(key).status,1,'Fixture registry entries removed');
assert.equal(fs.readFileSync(path.join(profile,'retain.txt'),'utf8'),'Fixture user data must survive uninstall.');
// Remove only the exact files created by this fixture; refuse nonempty folders.
assert.equal(path.basename(profile),productName);assert.equal(path.basename(cache),fixtureName+'-updater');
fs.unlinkSync(path.join(profile,'retain.txt'));fs.rmdirSync(profile);
fs.unlinkSync(path.join(cache,'installer.exe'));fs.rmdirSync(cache);
const report={ok:true,work,longest_path_characters:longestPath,full_template_installer:fullInstaller,
  uninstaller_bytes:uninstaller.length,fixture_guid:fixtureGuid,fixture_package:fixtureName,
  checks:['compiled actual language macros','native NSIS zlib extraction','source junction removed without deleting target','preserved unrelated destination file','Chinese destination and filenames','long nested paths','8 language mappings','retained upstream installer hooks','compiled complete builder template and standard uninstaller pass','embedded valid uninstaller executable','isolated install and uninstall removed fixture files and registry','uninstall preserved fixture user data','isolated updater cache copy verified and cleaned; production registry/cache untouched'],system_language_report:languageText};
fs.writeFileSync(path.join(work,'report.json'),JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify(report));
