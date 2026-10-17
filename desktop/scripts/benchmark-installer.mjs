import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {shortSource} from './short-source.mjs';
const require=createRequire(import.meta.url);
const {getPath7za}=require('app-builder-lib/out/toolsets/7zip.js');
const {getMakeNsisPath,getNsisPluginsPath}=require('app-builder-lib/out/toolsets/windows.js');
const desktop=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const source=path.resolve(process.argv[2]||path.join(desktop,'dist','win-unpacked'));
const work=fs.mkdtempSync(path.join(os.tmpdir(),'pbi-'));
const full=process.env.PERFUMER_BENCHMARK_FULL==='1';
const sample=full?source:path.join(work,'sample');if(!full)fs.mkdirSync(sample);
console.log('Benchmark directory: '+work);
function walk(dir){return fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name)).flatMap(entry=>{
  const file=path.join(dir,entry.name);return entry.isDirectory()?walk(file):entry.isFile()?[file]:[];
});}
const python=path.join(source,'resources','perfumer','runtime','python');
const selected=full?walk(source):[path.join(source,'resources','perfumer','models','Perfumer-relax-model.model'),
  path.join(python,'Lib','site-packages','torch','lib','torch_python.dll'),
  ...walk(path.join(python,'Lib','site-packages')).filter(file=>file.endsWith('.py')).slice(0,2200)];
const native=walk(path.join(python,'Lib','site-packages')).filter(file=>/scipy\.libs[\\/].*\.dll$/i.test(file));
if(!full&&native.length)selected.push(native[0]);
if(!full)for(const file of selected){const out=path.join(sample,path.relative(source,file));fs.mkdirSync(path.dirname(out),{recursive:true});fs.copyFileSync(file,out);}
const sevenZip=await getPath7za(),makensis=await getMakeNsisPath(),plugins=await getNsisPluginsPath();
function run(exe,args,options={}){
  const started=performance.now(),r=spawnSync(exe,args,{windowsHide:true,encoding:'utf8',maxBuffer:4*1024*1024,...options});
  if(r.error||r.status!==0)throw Error(r.error?.message||`${exe} failed (${r.status}): ${r.stdout}\n${r.stderr}`);
  return (performance.now()-started)/1000;
}
const report={source:full?'Complete existing win-unpacked payload':'Representative scientific model, native libraries and 2,200 Python sources from win-unpacked',
  file_count:selected.length,bytes:selected.reduce((n,f)=>n+fs.statSync(f).size,0),runs:[],work};
const variants=process.env.PERFUMER_BENCHMARK_NATIVE_ONLY==='1'?[{name:'native-nsis-zlib',native:true,modes:['direct']}]:full?[{name:'baseline-level9-nonsolid',level:9,solid:false,archive:path.resolve(process.env.PERFUMER_BENCHMARK_BASELINE),modes:['copy']},{name:'zip-level3',level:3,zip:true,modes:['rename']}]:process.env.PERFUMER_BENCHMARK_ZIP_ONLY==='1'?
  [{name:'zip-level3',level:3,zip:true},{name:'zip-level6',level:6,zip:true}]:
  [{name:'baseline-level9-nonsolid',level:9,solid:false},{name:'level3-nonsolid',level:3,solid:false},{name:'level3-solid',level:3,solid:true}];
for(const [variantIndex,variant] of variants.entries()){
  const archive=variant.archive||path.join(work,variant.name+(variant.zip?'.zip':'.7z'));
  let compressionSeconds=variant.archive||variant.native?null:run(sevenZip,['a','-bd',`-mx=${variant.level}`,...(variant.zip?['-mm=Deflate','-mcu']:['-md=1m',variant.solid?'-ms=on':'-ms=off','-mf=BCJ','-mtm=off','-mta=off']),'-mtc=off',archive,'.'],{cwd:sample});
  for(const mode of variant.modes||['copy','rename']){
    const nativeSource=variant.native?shortSource(sample):null;
    const out=path.join(work,`v${variantIndex}-${mode}`),staged=out+'-stage',exe=out+'.exe',script=out+'.nsi';
    const extract=variant.zip?`nsisunz::UnzipToLog "${archive}" "${staged}"\nPop $0\nStrCmp $0 "success" +3\nSetErrorLevel 3\nQuit`:`Nsis7z::ExtractWithDetails "${archive}" "Extracting %s"`;
    const text=variant.native?`Unicode true\nRequestExecutionLevel user\nSilentInstall silent\nSetCompressor zlib\nSetCompress auto\nOutFile "${exe}"\nSection\nSetOutPath "${out}"\nFile /r "${nativeSource.path}\\*.*"\nSectionEnd\n`:
      `Unicode true\nRequestExecutionLevel user\nSilentInstall silent\nSetCompress off\n!addplugindir /x86-unicode "${path.join(plugins,'x86-unicode')}"\nOutFile "${exe}"\nSection\nSetOutPath "${staged}"\n${extract}\nSetOutPath "$TEMP"\n${mode==='copy'?`CreateDirectory "${out}"\nCopyFiles /SILENT "${staged}\\*" "${out}"`:`Rename "${staged}" "${out}"`}\nIfErrors 0 +3\nSetErrorLevel 2\nQuit\nSectionEnd\n`;
    fs.writeFileSync(script,text);let compileSeconds;
    try {compileSeconds=run(makensis.path,['-V2',script],{env:{...process.env,...makensis.env}});}
    finally {nativeSource?.close();}
    if(variant.native)compressionSeconds=compileSeconds;
    const installSeconds=run(exe,['/S']);
    console.log(JSON.stringify({phase:'extracted',variant:variant.name,mode,seconds:installSeconds}));
    const actual=walk(out);if(actual.length!==selected.length)throw Error('Extracted file count mismatch');
    // Full hashes keep this diagnostic honest; hashing time is outside measured installation.
    for(const file of actual){const original=path.join(sample,path.relative(out,file));
      const digest=f=>createHash('sha256').update(fs.readFileSync(f)).digest('hex');
      if(digest(file)!==digest(original))throw Error('Extracted hash mismatch: '+path.relative(out,file));}
    const result={...variant,mode,archive_bytes:fs.statSync(variant.native?exe:archive).size,compression_seconds:compressionSeconds,installation_seconds:installSeconds,hashes_match:true};
    report.runs.push(result);console.log(JSON.stringify(result));
  }
}
fs.writeFileSync(path.join(work,'report.json'),JSON.stringify(report,null,2)+'\n');
console.log('Benchmark report: '+path.join(work,'report.json'));
