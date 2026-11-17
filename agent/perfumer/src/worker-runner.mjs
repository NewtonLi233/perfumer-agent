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
  build_heterostructure:['layers','stacking','upper_atom','lower_atom','twist_deg','shift_frac','interlayer_gap_A','interlayer_distance_A','vacuum_A','lattice','max_strain_percent'],
  make_supercell:['structure_spec','repeat'],
  relax_structure:['structure_spec','fmax','ai_steps','ai_step_mode','continue_relax','monolayer','vacuum_A','require_monolayer'],
  predict_band_structure:['structure_spec','convention','n_kpoints','use_relaxed','library_mode','library_record_id','monolayer','vacuum_A','require_monolayer','kpath','kpath_frac','requested_band_indices','n_spin','physical_conditions'],
  validate_band_input:['structure_spec','convention','n_kpoints','kpath','kpath_frac','requested_band_indices','n_spin','physical_conditions'],
  generate_material_candidates:['structure_spec','substitutions','isotropic_strains','max_candidates','target_band_gap_ev','target_metallic','convention','n_kpoints','kpath','screen_bands','requested_band_indices','n_spin','physical_conditions'],
};

/** Only trusted scientific code runs out of process. Model file access is checked in process. */
// Reading, cutting and stacking structures needs little memory: these run beside a long calculation instead of queueing behind it.
const LIGHT_TOOLS=new Set(['search_material_library','load_material_library_structure','inspect_structure','prepare_structure','build_heterostructure','make_supercell']);
const LIGHT_MEMORY_BYTES=1536*1024**2;

/** A relaxation may use the whole Quantum ESPRESSO time limit after its model phase. */
function toolTimeoutMs(tool) {
  if(tool!=='relax_structure') return undefined;
  try {
    const seconds=Number(JSON.parse(fs.readFileSync(process.env.PERFUMER_QE_CONFIG,'utf8').replace(/^\uFEFF/,'')).timeout_seconds);
    if(Number.isFinite(seconds)&&seconds>0) return Math.max(40*60*1000,Math.min(6*60*60*1000,(seconds+20*60)*1000));
  } catch {}
  return undefined;
}

/** The Python exception a worker ended with, without the traceback above it. */
export function workerFailure(stderr) {
  const lines=String(stderr||'').trimEnd().split(/\r?\n/);
  for(let index=lines.length-1;index>=0;index--) {
    const match=/^(?:[\w.]+\.)?(\w*(?:Error|Exception|Exit|Interrupt)):\s?(.*)$/.exec(lines[index]);
    if(match&&!/^\s/.test(lines[index])) return {type:match[1],message:[match[2],...lines.slice(index+1)].join(' ').trim().slice(0,1800)};
  }
  return null;
}

/**
 * Memory a calculation is given (budget) and memory that must be free for it to start (resident), in MiB.
 * Measured on Windows with four threads, in GiB. A band prediction commits 0.83 to 0.91 and keeps 0.64 to
 * 0.71 in use, from 3 to 432 atoms. The model phase of a relaxation commits 0.62 and keeps 0.49 in use for
 * 3 atoms, 0.92 and 0.81 for 48; Quantum ESPRESSO then uses 0.46 for a three-atom slab, inside WSL.
 * Larger cells are planned by the worker from the budget, which grows with the free memory.
 */
export const TOOL_MEMORY_MB={
  relax_structure:{budget:1536,resident:1152},
  predict_band_structure:{budget:1280,resident:768},
  generate_material_candidates:{budget:1280,resident:768},
  validate_band_input:{budget:1280,resident:768},
};

export async function runTool(session,tool,params={},onProgress,signal) {
  if(LIGHT_TOOLS.has(tool)) return runAdmittedTool(session,tool,params,onProgress,signal,LIGHT_MEMORY_BYTES);
  const need=TOOL_MEMORY_MB[tool]||{budget:128,resident:128};
  const lease=await scientificBudget.acquire({signal,onProgress,minBytes:need.budget*1024**2,residentBytes:need.resident*1024**2});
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
  if(tool==='build_heterostructure') {
    if(!Array.isArray(safeParams.layers)||safeParams.layers.length<2||safeParams.layers.length>4)
      throw Object.assign(new Error('HETERO_INPUT: layers must list two to four structures, from bottom to top.'),{code:'HETERO_INPUT'});
    // The original names label the layers; the worker reads snapshots.
    safeParams.layer_sources=safeParams.layers.map(spec=>typeof spec==='string'&&spec.length<300&&!spec.trimStart().startsWith('{')?spec:'inline structure');
    safeParams.layers=safeParams.layers.map(spec=>snapshotStructureInput(ws,spec,jobDirectory));
  }
  const relative=file=>path.relative(ws,file).split(path.sep).join('/');
  writeWorkspaceFile(ws,relative(jobPath),JSON.stringify({tool,session,workspace:ws,params:safeParams,resultPath,cancelPath}),{internalAccess:true,exclusive:true,maxBytes:20*1024*1024});
  let err='',stdoutBuffer='';
  const {code}=await runOwnedProcess(resolveScientificExecutable(),[path.join(ROOT,'python','worker.py'),jobPath],{
    cwd:ws,signal,memoryLimitBytes,...(toolTimeoutMs(tool)?{timeoutMs:toolTimeoutMs(tool)}:{}),
    env:{...materialEnvironment(),PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,
      TEMP:process.env.TEMP,TMP:process.env.TMP,USERPROFILE:process.env.USERPROFILE,
      PERFUMER_QE_CONFIG:process.env.PERFUMER_QE_CONFIG,PYTHONDONTWRITEBYTECODE:process.env.PYTHONDONTWRITEBYTECODE,
      PERFUMER_WORKER_MEMORY_BYTES:String(memoryLimitBytes),
      PYTHONUTF8:'1',MPLCONFIGDIR:path.join(ws,'.matplotlib'),TORCH_HOME:path.join(ws,'.torch'),
      // numpy and scipy each reserve about 32 MB per OpenBLAS thread; the models compute on torch's own threads.
      OMP_NUM_THREADS:'4',MKL_NUM_THREADS:'4',OPENBLAS_NUM_THREADS:'1',PYTHONWARNINGS:'ignore'},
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
  if(code!==0) {
    // The model and the user read the reason the worker gave, not a traceback tail.
    const failure=workerFailure(err),named=/^([A-Z][A-Z0-9_]{3,}):/.exec(failure?.message||'')?.[1];
    const text=failure?(named||['ValueError','RuntimeError'].includes(failure.type)?failure.message:`${failure.type}: ${failure.message}`)
      :`worker exit ${code}: ${err.slice(-600)||'The calculation stopped, possibly at its memory limit. Free memory before retrying.'}`;
    throw Object.assign(new Error(text),{code:err.includes('RESOURCE_BUDGET')?'RESOURCE_BUDGET':named||'SCIENTIFIC_WORKER_FAILED',stderr_tail:err.slice(-2000)});
  }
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
