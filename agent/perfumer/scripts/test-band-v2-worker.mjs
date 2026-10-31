/** Real isolated worker boundary and v2 preflight; no network, LLM or QE jobs. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';

const app=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'perfumer-v2-worker-'));
const originalCheckpoint=process.env.PERFUMER_BAND_CHECKPOINT;
process.env.PERFUMER_DATA_DIR=temp;
// A valid preflight must succeed with no available weights.
process.env.PERFUMER_BAND_CHECKPOINT=path.join(temp,'intentionally-absent.pt');
const {runTool,sessionWorkspace}=await import('../src/worker-runner.mjs');
try {
  const session='v2-contract',ws=sessionWorkspace(session);
  fs.copyFileSync(path.join(app,'examples/band-v2/WSe2-request.json'),path.join(ws,'input.json'));
  const explicit=await runTool(session,'validate_band_input',{structure_spec:'input.json'});
  assert.equal(explicit.validated,true);
  assert.equal(explicit.model_loaded,false);
  assert.equal(explicit.inference_performed,false);
  assert.deepEqual(explicit.band_request.requested_band_indices,[Array.from({length:12},(_,i)=>i+7)]);
  assert.equal(fs.existsSync(path.join(ws,'exports')),false);
  const params={structure_spec:'Si',convention:'vb',requested_band_indices:[Array.from({length:12},(_,i)=>i+1)],
    n_spin:1,kpath_frac:[[0,0,0],[.1,0,0]]};
  const custom=await runTool(session,'validate_band_input',params);
  assert.equal(custom.validated,true);
  assert.deepEqual(custom.band_request.requested_channels,['scalar']);
  const conditions={spin:{representation:'collinear',spin_orbit:false,noncollinear:false},
    known_mask:{spin:{representation:true,spin_orbit:true,noncollinear:true}}};
  const collinear=await runTool(session,'validate_band_input',{...params,n_spin:2,
    requested_band_indices:[params.requested_band_indices[0],params.requested_band_indices[0]],physical_conditions:conditions});
  assert.deepEqual(collinear.band_request.requested_channels,['up','down']);
  assert.deepEqual(collinear.input_conditions,conditions);
  const automatic=await runTool(session,'validate_band_input',{structure_spec:'Si'});
  assert.equal(automatic.validated,true);assert.equal(automatic.model_loaded,false);
  assert.equal(automatic.band_request.requested_band_indices[0].length,12);
  assert(automatic.band_request.requested_band_indices[0].every((rank,i,row)=>rank>0&&(i===0||rank===row[i-1]+1)));
  const partial=await runTool(session,'validate_band_input',{structure_spec:'Si',convention:'vb'});
  assert.equal(partial.band_request.energy_reference,'shared_vbm_zero');
  await assert.rejects(runTool(session,'validate_band_input',{...params,physical_conditions:{spin:{representation:'scalar'},known_mask:{}}}),/known_mask|known|mask/);
  await assert.rejects(runTool(session,'validate_band_input',{...params,physical_conditions:{spin:{representation:'scalar',spin_orbit:true},known_mask:{spin:{representation:true,spin_orbit:true}}}}),/SOC|unsupported/);
  await assert.rejects(runTool(session,'validate_band_input',{...params,physical_conditions:{spin:{representation:'scalar'},known_mask:true}}),/known_mask|object|mask/);
  await assert.rejects(runTool(session,'validate_band_input',{...params,requested_band_indices:[[1,2,4]]}),/consecutive|12/);
  if(originalCheckpoint) {
    process.env.PERFUMER_BAND_CHECKPOINT=originalCheckpoint;
    const result=await runTool(session,'predict_band_structure',{structure_spec:'input.json',use_relaxed:false,library_mode:'off'});
    assert.deepEqual([result.n_spin,result.eigenvalues_ev[0].length,result.eigenvalues_ev[0][0].length],[1,77,12]);
    assert.equal(result.model_provenance.model_release_version,'2.0.0');
    assert.equal(result.analysis.classification,'requested_group_separation');
    assert.equal(result.analysis.band_gap_ev,null);
    assert.equal(result.analysis.eligible_for_gap_target,false);
    assert(result.downloads.length>0);
    for(const material of ['Si','Al']){
      const automatic=await runTool(session,'predict_band_structure',{structure_spec:material,use_relaxed:false,library_mode:'off',n_kpoints:10});
      assert.equal(automatic.n_spin,1);assert.equal(automatic.eigenvalues_ev[0][0].length,12);
      assert(automatic.eigenvalues_ev[0].every(row=>row.every((v,i)=>Number.isFinite(v)&&(i===0||v>=row[i-1]))));
      assert(automatic.band_request_resolution);assert.equal(automatic.analysis.band_gap_ev,null);
      assert.equal(automatic.analysis.eligible_for_gap_target,false);assert(automatic.downloads.length>0);
      console.log('PASS automatic structure-only '+material+' reaches a real 12-band prediction and exports without manual selectors');
    }
  }
  console.log('PASS real v2 worker preflight, input validation, workspace boundary, scalar/collinear forwarding'+(originalCheckpoint?', actual checkpoint prediction and exports':''));
} finally {
  assert(path.resolve(temp).startsWith(path.resolve(os.tmpdir())+path.sep));
  fs.rmSync(temp,{recursive:true,force:true});
}
