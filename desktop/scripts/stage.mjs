import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import settings from '../settings.cjs';
import modelUpdates from '../model-updates.cjs';
import relaxUpdates from '../relax-model-updates.cjs';
const requireRelaxSource=channel=>relaxUpdates._test.source('',channel);
const desktop=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),root=path.dirname(desktop),stage=path.join(desktop,'stage');
const {version}=JSON.parse(fs.readFileSync(path.join(desktop,'package.json'),'utf8'));
const runtime=process.env.PERFUMER_BUILD_PYTHON_DIR;
if(!runtime||!path.isAbsolute(runtime)||!fs.existsSync(path.join(runtime,'python.exe'))||!fs.existsSync(path.join(runtime,'runtime.json')))throw Error('Set PERFUMER_BUILD_PYTHON_DIR to the prepared portable scientific runtime.');
const inputs={band_checkpoint:process.env.PERFUMER_BUILD_BAND_CHECKPOINT,relax_model:process.env.PERFUMER_BUILD_MACE_MODEL};
async function sha256(file){const hash=createHash('sha256');for await(const chunk of fs.createReadStream(file))hash.update(chunk);return hash.digest('hex');}
for(const file of settings.scienceFiles){
  const input=inputs[file.key];
  if(!input||!path.isAbsolute(input))throw Error('Missing authorized build input: '+file.name);
  if(fs.statSync(input).size!==file.size||await sha256(input)!==file.sha256)throw Error('Incorrect scientific asset: '+file.name);
}
if(path.dirname(stage)!==desktop||path.basename(stage)!=='stage')throw Error('Invalid staging target');
fs.rmSync(stage,{recursive:true,force:true});fs.mkdirSync(stage,{recursive:true});
// Explicit distributable source allowlist. Never copy a working tree wholesale.
const trees=['agent/perfumer/src','agent/perfumer/web','agent/perfumer/python','agent/perfumer/examples','band_package','band8-prediction','licenses'];
const tracked=new Set(execFileSync('git',['ls-files','-z'],{cwd:root,encoding:'utf8',windowsHide:true}).split('\0'));
const denied=/(^|\/)(?:node_modules|__pycache__|models|data|logs|workspaces|sessions|uploads|\.venv)(\/|$)|\.(?:pyc|pt|model|npz|gguf|sqlite3?|db|jsonl|log|tmp|pid)$/i;
function copyTree(relative){
  const src=path.join(root,relative);for(const item of fs.readdirSync(src,{withFileTypes:true})){
    const rel=(relative+'/'+item.name).replaceAll('\\','/');if(denied.test(rel))continue;
    if(item.isSymbolicLink())throw Error('Unexpected source symlink: '+rel);
    if(item.isDirectory())copyTree(rel);else if(tracked.has(rel))copy(rel);
  }
}
function copy(relative){const out=path.join(stage,relative);fs.mkdirSync(path.dirname(out),{recursive:true});fs.copyFileSync(path.join(root,relative),out);}
for(const tree of trees)copyTree(tree);
// This compact, user-authorized decision catalog is application data, not a
// user workspace or the original scientific corpus. Keep its one binary path
// explicit; the general denylist still excludes arbitrary databases/JSONL.
const priorDirectory='band_package/electronic-prior',priorManifest=priorDirectory+'/manifest.json';
const prior=JSON.parse(fs.readFileSync(path.join(root,priorManifest),'utf8'));
const priorDatabase=priorDirectory+'/decisions.sqlite3';
if(prior.schema_version!=='perfumer-electronic-prior-v3'||prior.artifact?.basename!=='decisions.sqlite3'||
  !tracked.has(priorManifest)||!tracked.has(priorDatabase)||
  fs.statSync(path.join(root,priorDatabase)).size!==prior.artifact.size_bytes||
  await sha256(path.join(root,priorDatabase))!==prior.artifact.sha256)throw Error('Internal electronic decision catalog integrity check failed.');
copy(priorDatabase);
for(const file of ['agent/perfumer/package.json','agent/perfumer/package-lock.json','agent/perfumer/requirements.txt','agent/perfumer/config.example.json','agent/perfumer/qe-config.example.json','material-assets.example.json','MODEL_MANIFEST.json','DESKTOP-INSTALL.md','INSTALL.md','MODELS.md','OFFLINE-MODELS.txt','THIRD_PARTY_NOTICES.md'])copy(file);
// Publishing a model channel is deliberate. Ship only its validated public
// configuration; a missing channel leaves model updates disabled in Settings.
if(fs.existsSync(path.join(root,'MODEL-UPDATE-SOURCE.json'))){
  const channel=modelUpdates._test.source(root);
  fs.writeFileSync(path.join(stage,'MODEL-UPDATE-SOURCE.json'),JSON.stringify({manifestURL:channel.manifestURL,publicKey:channel.publicKey},null,2)+'\n');
}
if(fs.existsSync(path.join(root,'RELAX-MODEL-UPDATE-SOURCE.json'))){
  const channel=JSON.parse(fs.readFileSync(path.join(root,'RELAX-MODEL-UPDATE-SOURCE.json'),'utf8'));
  requireRelaxSource(channel);copy('RELAX-MODEL-UPDATE-SOURCE.json');
}
if(fs.existsSync(path.join(root,'docs','MODEL-UPDATES.md')))copy('docs/MODEL-UPDATES.md');
copy('docs/RELEASE-'+version+'.md');
for(const file of settings.scienceFiles){
  const out=path.join(stage,file.path);fs.mkdirSync(path.dirname(out),{recursive:true});fs.copyFileSync(inputs[file.key],out);
}
fs.cpSync(runtime,path.join(stage,'runtime','python'),{recursive:true,filter:source=>{
  if(fs.lstatSync(source).isSymbolicLink())throw Error('Portable runtime must not contain symlinks.');
  return !/(^|[\\/])__pycache__([\\/]|$)|\.pyc$/i.test(source);
}});
// The release numbers the Python identity modules fall back to are the bundled models' versions.
function bundledModelVersion(file){
  const match=/value\.get\('version',\s*'(\d+\.\d+\.\d+)'\)/.exec(fs.readFileSync(path.join(stage,'agent','perfumer','python',file),'utf8'));
  if(!match)throw Error('Cannot read the bundled model version from '+file);
  return match[1];
}
{
  const agentVersion=JSON.parse(fs.readFileSync(path.join(stage,'agent','perfumer','package.json'),'utf8')).version;
  if(agentVersion!==version)throw Error(`Version mismatch: desktop ${version}, agent ${agentVersion}.`);
}
fs.writeFileSync(path.join(stage,'SCIENCE-BUNDLE.json'),JSON.stringify({version,runtime:'runtime/python/python.exe',models:['Perfumer-relax model','Perfumer-band model'],modelVersions:{relax:bundledModelVersion('relax_identity.py'),band:bundledModelVersion('band_identity.py')},files:settings.scienceFiles,
  internalElectronicPrior:{manifest:priorManifest,database:priorDatabase,sha256:prior.artifact.sha256,source_records:prior.source.record_count}},null,2)+'\n');
const npm=process.env.npm_execpath;if(!npm)throw Error('Run staging through npm run stage.');
execFileSync(process.execPath,[npm,'ci','--omit=dev','--ignore-scripts','--no-audit','--no-fund'],{cwd:path.join(stage,'agent','perfumer'),stdio:'inherit',windowsHide:true});
const dependencies=[];
function inspectModules(directory){for(const entry of fs.readdirSync(directory,{withFileTypes:true})){
  if(entry.name.startsWith('.'))continue;const folder=path.join(directory,entry.name);
  if(entry.name.startsWith('@')){inspectModules(folder);continue;}
  const metadata=path.join(folder,'package.json');if(!fs.existsSync(metadata))continue;
  const pkg=JSON.parse(fs.readFileSync(metadata));dependencies.push({name:pkg.name,version:pkg.version,license:pkg.license||'SEE PACKAGE LICENSE',repository:pkg.repository?.url||pkg.repository||null});
  if(fs.existsSync(path.join(folder,'node_modules')))inspectModules(path.join(folder,'node_modules'));
}}
inspectModules(path.join(stage,'agent','perfumer','node_modules'));
fs.writeFileSync(path.join(stage,'NODE-DEPENDENCIES.json'),JSON.stringify(dependencies.sort((a,b)=>a.name.localeCompare(b.name)),null,2)+'\n');
const files=[];
async function inventory(directory){for(const entry of fs.readdirSync(directory,{withFileTypes:true})){
  const file=path.join(directory,entry.name);if(entry.isDirectory())await inventory(file);else files.push({path:path.relative(stage,file).replaceAll('\\','/'),size:fs.statSync(file).size,sha256:await sha256(file)});
}}
await inventory(stage);
fs.writeFileSync(path.join(stage,'PACKAGED-FILES.json'),JSON.stringify({version,baseline:execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8',windowsHide:true}).trim(),files},null,2)+'\n');
console.log(`Staged ${files.length} files; ${dependencies.length} runtime npm packages. Two scientific models and portable Python included; no personal data or chat LLM weights.`);
