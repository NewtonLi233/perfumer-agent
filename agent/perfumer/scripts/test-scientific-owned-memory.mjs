/**
 * Owned scientific processes (src/owned-process.mjs) with the real band model, and the Windows job memory cap.
 *
 * With a band checkpoint (PERFUMER_BAND_CHECKPOINT, else <repository>/models/Perfumer-band-model.pt) the worker
 * predicts examples/band-v2/WSe2-request.json through runTool, and scripts/profile-scientific-worker.py predicts the
 * same request again in an owned process: it must reproduce the worker's bands, complete and leave no process,
 * repeat identically without growing memory by more than 256 MB, give the same bands with a smaller query chunk,
 * and a cancelled profile must be killed. Without a checkpoint those cases are skipped; the job cap case still runs.
 *
 *   node scripts/test-scientific-owned-memory.mjs
 *
 * PERFUMER_SCIENCE_TEST_DIR keeps the evidence in that folder; otherwise everything is written to a temporary
 * folder that is removed after a pass. PERFUMER_PROFILE_ONLY_LARGE=1 runs only a 128-atom memory stress profile.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {runOwnedProcess} from '../src/owned-process.mjs';

const app=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const root=path.resolve(app,'../..');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'perfumer-owned-memory-'));
const task=process.env.PERFUMER_SCIENCE_TEST_DIR?path.resolve(process.env.PERFUMER_SCIENCE_TEST_DIR):path.join(temp,'task');
fs.mkdirSync(task,{recursive:true});
process.env.PERFUMER_DATA_DIR=path.join(temp,'data');
const checkpoint=path.resolve(process.env.PERFUMER_BAND_CHECKPOINT||path.join(root,'models','Perfumer-band-model.pt'));
const hasModel=fs.existsSync(checkpoint)&&fs.statSync(checkpoint).isFile();
if(hasModel) process.env.PERFUMER_BAND_CHECKPOINT=checkpoint;
const {runTool,sessionWorkspace,resolveScientificExecutable}=await import('../src/worker-runner.mjs');
const python=resolveScientificExecutable();
const large=Boolean(process.env.PERFUMER_PROFILE_ONLY_LARGE);
const env={...process.env,PYTHONDONTWRITEBYTECODE:'1',PYTHONUTF8:'1',OMP_NUM_THREADS:'4',MKL_NUM_THREADS:'4',OPENBLAS_NUM_THREADS:'1',
  PERFUMER_BAND_CHECKPOINT:checkpoint,PERFUMER_WORKER_MEMORY_BYTES:String(4*1024**3)};
const alive=pid=>{try{process.kill(pid,0);return true;}catch{return false;}};
const cases=[];
let passed=false;
try {
  if(!hasModel) {
    console.log(`SKIP model cases: no band checkpoint at ${checkpoint} (set PERFUMER_BAND_CHECKPOINT or provide models/Perfumer-band-model.pt)`);
  } else {
    const source=path.join(task,'WSe2-worker-ml_bands.json');
    if(!large) {
      const session='owned-memory',ws=sessionWorkspace(session),started=Date.now();
      fs.copyFileSync(path.join(app,'examples/band-v2/WSe2-request.json'),path.join(ws,'WSe2-request.json'));
      const reference=await runTool(session,'predict_band_structure',{structure_spec:'WSe2-request.json',use_relaxed:false,library_mode:'off'});
      assert.deepEqual([reference.n_spin,reference.eigenvalues_ev[0].length,reference.eigenvalues_ev[0][0].length],[1,77,12]);
      const real=file=>{const value=fs.realpathSync.native(file);return process.platform==='win32'?value.toLowerCase():value;};
      assert.equal(real(reference.model_provenance.checkpoint.path),real(checkpoint));   // the workers resolve links such as a models junction
      assert.match(reference.model_provenance.checkpoint.sha256,/^[0-9a-f]{64}$/);
      assert.equal(reference.analysis.schema_version,'perfumer-band-analysis-v4');
      assert(reference.model_input&&reference.input_structure,'the worker result lacks its model input');
      fs.writeFileSync(source,JSON.stringify(reference));
      cases.push({mode:'worker_reference',elapsed_ms:Date.now()-started,model_release_version:reference.model_provenance.model_release_version,
        query_chunk:reference.model_provenance.query_chunk,band_gap_ev:reference.analysis.band_gap_ev});
    }
    for(const mode of large?['large']:['predict','cancel']) {
      const controller=new AbortController();let output='',errors='',pid;
      const started=Date.now(),out=path.join(task,`${mode}-profile.json`);
      const outcome=await runOwnedProcess(python,['-B',path.join(app,'scripts/profile-scientific-worker.py'),'--source',source,'--out',out,'--mode',mode],{
        cwd:task,env,signal:controller.signal,memoryLimitBytes:4*1024**3,timeoutMs:600000,graceMs:100,settleMs:3000,
        onStdout:chunk=>{output+=chunk;for(const line of output.split('\n')){try{const r=JSON.parse(line);if(r.profile_ready||r.profile_complete)pid=r.pid;if(r.profile_ready)controller.abort();}catch{}}},
        onStderr:chunk=>{errors=(errors+chunk).slice(-5000);},
      }).then(value=>({value}),error=>({error:{name:error.name,message:error.message}}));
      assert(pid,'real profile did not reach its ready/completion marker: '+JSON.stringify(outcome)+' '+errors);
      if(mode!=='cancel') assert.equal(outcome.value?.code,0,errors); else assert.equal(outcome.error?.name,'AbortError',errors);
      assert(!alive(pid),'owned model process survived completion/cancel');
      const profile=mode==='cancel'?null:JSON.parse(fs.readFileSync(out,'utf8'));
      if(profile) assert.equal(profile.passed,true);
      cases.push({mode,pid,elapsed_ms:Date.now()-started,outcome,process_reclaimed:true,
        ...(mode==='predict'?{worker_result_max_delta_ev:profile.worker_result_max_delta_ev,rss_growth_mb:+(profile.rss_growth_bytes/1024**2).toFixed(1),
          default_query_chunk:profile.default_query_chunk,default_chunk_vs3_max_delta_ev:profile.default_chunk_vs3_max_delta_ev,
          peak_rss_mb:+(profile.iterations.at(-1).peak_rss_bytes/1024**2).toFixed(0)}:{}),
        ...(mode==='large'?{estimated_peak_bytes:profile.resource_plan.estimated_peak_bytes,peak_rss_mb:+(profile.after.peak_rss_bytes/1024**2).toFixed(0)}:{})});
    }
  }
  if(process.platform==='win32') {
    const fixture=path.join(task,'bounded-allocation.py');
    fs.writeFileSync(fixture,"import json,os\nheld=[]\ntry:\n for i in range(12):held.append(bytearray(16*1024*1024))\nexcept MemoryError:\n print(json.dumps({'limited':True,'allocated_mb':len(held)*16,'pid':os.getpid()}),flush=True)\nelse:\n raise RuntimeError('Job cap was not enforced')\n");
    let output='',errors='';
    const result=await runOwnedProcess(python,['-B',fixture],{cwd:task,env,memoryLimitBytes:96*1024**2,timeoutMs:15000,
      onStdout:c=>{output+=c;},onStderr:c=>{errors+=c;}});
    assert.equal(result.code,0,errors);const probe=JSON.parse(output.trim());assert(probe.limited&&probe.allocated_mb<192);assert(!alive(probe.pid));
    cases.push({mode:'bounded_job_cap',...probe,process_reclaimed:true});
  } else {
    console.log('SKIP bounded_job_cap: the job memory cap is a Windows Job Object');
  }
  const evidence=path.join(task,large?'large-owned-memory-evidence.json':'owned-memory-evidence.json');
  fs.writeFileSync(evidence,JSON.stringify({passed:true,model_cases:hasModel,checkpoint:hasModel?checkpoint:null,cases},null,2));
  passed=true;
  console.log(JSON.stringify({passed:true,model_cases:hasModel,evidence:process.env.PERFUMER_SCIENCE_TEST_DIR?evidence:null,cases}));
} finally {
  if(passed) fs.rmSync(temp,{recursive:true,force:true});
  else console.error('Test files kept in '+temp);
}
