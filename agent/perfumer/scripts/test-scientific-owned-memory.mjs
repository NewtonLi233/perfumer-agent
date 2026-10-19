import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {runOwnedProcess} from '../src/owned-process.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../..');
const task=path.resolve(process.env.PERFUMER_SCIENCE_TEST_DIR||'D:/PerfumerRepair20261019/science');
const python=process.env.PERFUMER_PYTHON;
const assets=process.env.PERFUMER_TEST_MODEL_DIR;
const asset=name=>fs.existsSync(path.join(assets,name))?path.join(assets,name):path.join(assets,name+'.pmodel');
assert(python&&path.isAbsolute(python)&&assets,'Explicit test Python and model directory required');
fs.mkdirSync(task,{recursive:true});
const env={...process.env,PYTHONDONTWRITEBYTECODE:'1',PYTHONUTF8:'1',OMP_NUM_THREADS:'4',MKL_NUM_THREADS:'4',OPENBLAS_NUM_THREADS:'4',
  PERFUMER_BAND_CHECKPOINT:asset('Perfumer-band-model.pt'),PERFUMER_BAND_FEATURE_MODEL:asset('Perfumer-relax-model.model'),
  PERFUMER_MACE_NORM:asset('band-normalization.npz'),PERFUMER_WORKER_MEMORY_BYTES:String(4*1024**3)};
const alive=pid=>{try{process.kill(pid,0);return true;}catch{return false;}};
const cases=[];
for(const mode of (process.env.PERFUMER_PROFILE_ONLY_LARGE?['large']:['predict','cancel'])) {
  const controller=new AbortController();let output='',errors='',pid;
  const started=Date.now();
  const outcome=await runOwnedProcess(python,['-B',path.join(root,'agent/perfumer/scripts/profile-scientific-worker.py'),
    '--source',path.join(task,'InSb-original-ml_bands.json'),'--out',path.join(task,mode==='large'?'large-inference-profile.json':'real-inference-profile.json'),'--mode',mode],{
    cwd:task,env,signal:controller.signal,memoryLimitBytes:4*1024**3,timeoutMs:240000,graceMs:100,settleMs:3000,
    onStdout:chunk=>{output+=chunk;for(const line of output.split('\n')){try{const r=JSON.parse(line);if(r.profile_ready||r.profile_complete)pid=r.pid;if(r.profile_ready)controller.abort();}catch{}}},
    onStderr:chunk=>{errors=(errors+chunk).slice(-5000);},
  }).then(value=>({value}),error=>({error:{name:error.name,message:error.message}}));
  assert(pid,'real profile did not reach its ready/completion marker: '+JSON.stringify(outcome)+' '+errors);
  if(mode!=='cancel')assert.equal(outcome.value?.code,0,errors);else assert.equal(outcome.error?.name,'AbortError',errors);
  assert(!alive(pid),'owned model process survived completion/cancel');
  cases.push({mode,pid,elapsed_ms:Date.now()-started,outcome,process_reclaimed:true});
}
if(process.platform==='win32') {
  const fixture=path.join(task,'bounded-allocation.py');
  fs.writeFileSync(fixture,"import json,os\nheld=[]\ntry:\n for i in range(12):held.append(bytearray(16*1024*1024))\nexcept MemoryError:\n print(json.dumps({'limited':True,'allocated_mb':len(held)*16,'pid':os.getpid()}),flush=True)\nelse:\n raise RuntimeError('Job cap was not enforced')\n");
  let output='',errors='';
  const result=await runOwnedProcess(python,['-B',fixture],{cwd:task,env,memoryLimitBytes:96*1024**2,timeoutMs:15000,
    onStdout:c=>{output+=c;},onStderr:c=>{errors+=c;}});
  assert.equal(result.code,0,errors);const probe=JSON.parse(output.trim());assert(probe.limited&&probe.allocated_mb<192);assert(!alive(probe.pid));
  cases.push({mode:'bounded_job_cap',...probe,process_reclaimed:true});
}
const output=path.join(task,process.env.PERFUMER_PROFILE_ONLY_LARGE?'large-owned-memory-evidence.json':'owned-memory-evidence.json');
fs.writeFileSync(output,JSON.stringify({passed:true,cases},null,2));
console.log(JSON.stringify({passed:true,evidence:output}));
