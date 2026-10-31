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
  await assert.rejects(runTool(session,'validate_band_input',{structure_spec:'Si',convention:'vb'}),/BAND_INPUT_REQUIRED/);
  await assert.rejects(runTool(session,'validate_band_input',{...params,physical_conditions:{spin:{representation:'scalar'},known_mask:{}}}),/known_mask|known|mask/);
  await assert.rejects(runTool(session,'validate_band_input',{...params,physical_conditions:{spin:{representation:'scalar',spin_orbit:true},known_mask:true}}),/SOC|unsupported/);
  await assert.rejects(runTool(session,'predict_band_structure',{...params,requested_band_indices:undefined,library_mode:'off',use_relaxed:false}),/BAND_INPUT_REQUIRED/);
  if(originalCheckpoint) {
    process.env.PERFUMER_BAND_CHECKPOINT=originalCheckpoint;
    const result=await runTool(session,'predict_band_structure',{structure_spec:'input.json',use_relaxed:false,library_mode:'off'});
    assert.deepEqual([result.n_spin,result.eigenvalues_ev[0].length,result.eigenvalues_ev[0][0].length],[1,77,12]);
    assert.equal(result.model_provenance.model_release_version,'2.0.0');
    assert.equal(result.analysis.classification,'requested_group_separation');
    assert.equal(result.analysis.band_gap_ev,null);
    assert.equal(result.analysis.eligible_for_gap_target,false);
    assert(result.downloads.length>0);
  }
  console.log('PASS real v2 worker preflight, input validation, workspace boundary, scalar/collinear forwarding'+(originalCheckpoint?', actual checkpoint prediction and exports':''));
} finally {
  assert(path.resolve(temp).startsWith(path.resolve(os.tmpdir())+path.sep));
  fs.rmSync(temp,{recursive:true,force:true});
}
