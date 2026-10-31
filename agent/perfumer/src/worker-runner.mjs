import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {WORKSPACES_ROOT} from './paths.mjs';
import {materialEnvironment} from './material-config.mjs';
import {attachDownloadUrls} from './downloads.mjs';
import {runOwnedProcess} from './owned-process.mjs';
import {scientificBudget} from './scientific-budget.mjs';
import {assertUnlinkedPath,assertWorkspaceTreeUnlinked,snapshotStructureInput,readWorkspaceFile,writeWorkspaceFile,belowWorkspace} from './workspace-boundary.mjs';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const VENV_PY=path.resolve(ROOT,'..','..','.venv',process.platform==='win32'?'Scripts/python.exe':'bin/python');
const PY=process.env.PERFUMER_PYTHON||(fs.existsSync(VENV_PY)?VENV_PY:process.platform==='win32'?'python':'python3');
export function resolveScientificExecutable(value=PY) {
  if(path.isAbsolute(value)||/[\\/]/.test(value)) return path.resolve(value);
  // Resolve only explicit absolute PATH entries before entering the workspace.
  // Windows CreateProcess otherwise checks cwd first, allowing a model-created
  // python.exe to replace the interpreter even though bash is disabled.
  const names=process.platform==='win32'&&!path.extname(value)?[value+'.exe']:[value];
  for(const directory of String(process.env.PATH||'').split(path.delimiter)) {
    if(!path.isAbsolute(directory)) continue;
    for(const name of names) {const candidate=path.join(directory,name);try{if(fs.statSync(candidate).isFile())return candidate;}catch{}}
  }
  throw Object.assign(new Error('Scientific Python interpreter is unavailable. Complete scientific environment setup.'),{code:'SCIENTIFIC_PYTHON_MISSING'});
}
export const SANDBOX_MODE='checked-workspace-files';
export function sessionWorkspace(session) {
  if(typeof session!=='string'||!/^[a-zA-Z0-9_-]{1,120}$/.test(session)) throw new Error('Invalid conversation workspace ID.');
  const ws=path.join(WORKSPACES_ROOT,session);
  assertUnlinkedPath(ws,{allowMissing:true});fs.mkdirSync(ws,{recursive:true});assertUnlinkedPath(ws);
  return ws;
}

const parameters={
  search_material_library:['query','limit','offset'],
  load_material_library_structure:['record_id'],
  inspect_structure:['structure_spec','require_monolayer','vacuum_A'],
  prepare_structure:['structure_spec','vacuum_A','layer_index','normal_axis','require_monolayer'],
  relax_structure:['structure_spec','fmax','ai_steps','ai_step_mode','continue_relax','monolayer','vacuum_A','require_monolayer'],
  predict_band_structure:['structure_spec','convention','n_kpoints','use_relaxed','library_mode','library_record_id','monolayer','vacuum_A','require_monolayer','kpath_frac','requested_band_indices','n_spin','physical_conditions'],
  validate_band_input:['structure_spec','convention','n_kpoints','kpath_frac','requested_band_indices','n_spin','physical_conditions'],
  generate_material_candidates:['structure_spec','substitutions','isotropic_strains','max_candidates','target_band_gap_ev','target_metallic','convention','n_kpoints','screen_bands','requested_band_indices','n_spin','physical_conditions'],
};

/** Only trusted scientific code runs out of process. Model file access is checked in process. */
export async function runTool(session,tool,params={},onProgress,signal) {
  const minMB=tool==='relax_structure'?3072:['predict_band_structure','generate_material_candidates','validate_band_input'].includes(tool)?2048:128;
  const lease=await scientificBudget.acquire({signal,onProgress,minBytes:minMB*1024**2});
  try {return await runAdmittedTool(session,tool,params,onProgress,signal,lease.bytes);}
  finally {lease.release();}
}

async function runAdmittedTool(session,tool,params={},onProgress,signal,memoryLimitBytes) {
  signal?.throwIfAborted();
  if(!Object.hasOwn(parameters,tool)||!params||typeof params!=='object'||Array.isArray(params)
    ||Object.keys(params).some(key=>!parameters[tool].includes(key))) throw Object.assign(new Error('Unsupported scientific tool or parameters.'),{code:'WORKSPACE_BOUNDARY'});
  const ws=sessionWorkspace(session);assertWorkspaceTreeUnlinked(ws);
  const id=crypto.randomUUID(),jobDirectory=path.join(ws,'.perfumer-jobs',id);
  fs.mkdirSync(jobDirectory,{recursive:true});
  const jobPath=path.join(jobDirectory,`job-${id}.json`),resultPath=path.join(jobDirectory,`result-${id}.json`),cancelPath=path.join(jobDirectory,'cancel');
  const safeParams=structuredClone(params);
  if('structure_spec' in safeParams) safeParams.structure_spec=snapshotStructureInput(ws,safeParams.structure_spec,jobDirectory);
  const relative=file=>path.relative(ws,file).split(path.sep).join('/');
  writeWorkspaceFile(ws,relative(jobPath),JSON.stringify({tool,session,workspace:ws,params:safeParams,resultPath,cancelPath}),{internalAccess:true,exclusive:true,maxBytes:20*1024*1024});
  let err='',stdoutBuffer='';
  const {code}=await runOwnedProcess(resolveScientificExecutable(),[path.join(ROOT,'python','worker.py'),jobPath],{
    cwd:ws,signal,memoryLimitBytes,
    env:{...materialEnvironment(),PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,
      TEMP:process.env.TEMP,TMP:process.env.TMP,USERPROFILE:process.env.USERPROFILE,
      PERFUMER_QE_CONFIG:process.env.PERFUMER_QE_CONFIG,PYTHONDONTWRITEBYTECODE:process.env.PYTHONDONTWRITEBYTECODE,
      PERFUMER_WORKER_MEMORY_BYTES:String(memoryLimitBytes),
      PYTHONUTF8:'1',MPLCONFIGDIR:path.join(ws,'.matplotlib'),TORCH_HOME:path.join(ws,'.torch'),
      OMP_NUM_THREADS:'4',MKL_NUM_THREADS:'4',OPENBLAS_NUM_THREADS:'4',PYTHONWARNINGS:'ignore'},
    onStop:()=>writeWorkspaceFile(ws,relative(cancelPath),'cancel',{internalAccess:true}),
    onStdout:chunk=>{
      stdoutBuffer+=chunk.toString();let end;
      while((end=stdoutBuffer.indexOf('\n'))>=0) {
        const line=stdoutBuffer.slice(0,end);stdoutBuffer=stdoutBuffer.slice(end+1);
        try {const event=JSON.parse(line);if(event.progress) onProgress?.(event.progress);} catch {}
      }
      if(stdoutBuffer.length>65536) stdoutBuffer=stdoutBuffer.slice(-65536);
    },
    onStderr:chunk=>{err=(err+chunk.toString()).slice(-20000);},
  });
  signal?.throwIfAborted();
  if(code!==0) throw Object.assign(new Error(`worker exit ${code}: ${err.slice(-600)||'The owned calculation stopped, possibly at its memory limit. Reduce the structure or free memory before retrying.'}`),{code:err.includes('RESOURCE_BUDGET')?'RESOURCE_BUDGET':'SCIENTIFIC_WORKER_FAILED'});
  let result;
  try {result=JSON.parse(readWorkspaceFile(ws,relative(resultPath),{internalAccess:true,maxBytes:32*1024*1024}).toString('utf8'));}
  catch(error) {throw new Error(`bad worker result: ${error.message}`);}
  const files={...result.artifacts};if(result.structure_path) files.structure=result.structure_path;if(result.cif_path) files.cif=result.cif_path;
  result.artifact_urls={};
  for(const [label,file] of Object.entries(files)) {
    if(typeof file!=='string') continue;
    const target=path.resolve(ws,file);
    if(belowWorkspace(ws,target)) result.artifact_urls[label]='/artifacts/'+[path.basename(ws),...path.relative(ws,target).split(path.sep)].map(encodeURIComponent).join('/');
  }
  return attachDownloadUrls(session,ws,result);
}
