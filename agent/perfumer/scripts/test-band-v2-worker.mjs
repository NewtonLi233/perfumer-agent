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
  assert.deepEqual(explicit.model_input,JSON.parse(fs.readFileSync(path.join(ws,'input.json'),'utf8')));
  assert.equal(fs.existsSync(path.join(ws,'exports')),false);
  // Si (8 valence electrons) is too small for the six-plus-six window; GaAs has 18.
  await assert.rejects(runTool(session,'validate_band_input',{structure_spec:'Si'}),/BAND_CELL_TOO_SMALL: this Si2 cell has 8 valence electrons/);
  const params={structure_spec:'GaAs',convention:'vb',requested_band_indices:[Array.from({length:12},(_,i)=>i+1)],
    n_spin:1,kpath_frac:[[0,0,0],[.1,0,0]]};
  const custom=await runTool(session,'validate_band_input',params);
  assert.equal(custom.validated,true);
  assert.deepEqual(custom.band_request.requested_channels,['scalar']);
  const conditions={spin:{representation:'collinear',spin_orbit:false,noncollinear:false},
    known_mask:{spin:{representation:true,spin_orbit:true,noncollinear:true}}};
  const collinear=await runTool(session,'validate_band_input',{...params,n_spin:2,
    requested_band_indices:[params.requested_band_indices[0],params.requested_band_indices[0]],physical_conditions:conditions});
  assert.deepEqual(collinear.band_request.requested_channels,['up','down']);
  // Partial conditions specify overrides, not a complete archived request.
  // The supplied spin leaves remain exact while the standard target reaches
  // the encoder with its electron count and other trained condition fields.
  for(const [field,value] of Object.entries(conditions.spin)) {
    assert.equal(collinear.input_conditions.spin[field],value);
    assert.equal(collinear.input_conditions.known_mask.spin[field],true);
  }
  assert.equal(collinear.input_conditions.electron_count,18);
  assert.equal(collinear.input_conditions.known_mask.electron_count,true);
  assert.equal(collinear.input_conditions.precision.plane_wave_cutoff_ev,520);
  assert.deepEqual(collinear.input_conditions.pseudopotentials.by_site,
    [{type:'paw',xc_functional:'PBE'},{type:'paw',xc_functional:'PBE'}]);
  assert.equal(collinear.band_request_resolution.electron_count.value,18);
  assert.equal(collinear.band_request_resolution.electron_count.encoded_as_target,true);
  assert.equal(collinear.band_request_resolution.electron_count.verified,false);
  assert.equal(collinear.band_request_resolution.target_protocol.kind,'training_default');
  assert.equal(collinear.band_request_resolution.target_protocol.known_mask_meaning,'specified_model_target_not_measurement');
  assert(collinear.band_request_resolution.target_protocol.explicit_fields.includes('spin.representation'));
  assert(collinear.band_request_resolution.target_protocol.defaulted_fields.includes('electron_count'));
  assert.deepEqual(collinear.band_request.requested_band_indices,[params.requested_band_indices[0],params.requested_band_indices[0]]);
  assert.equal(collinear.band_request.energy_reference,'shared_vbm_zero');
  assert.deepEqual(collinear.model_input.k_geometry.kpoints_fractional,params.kpath_frac);
  const silicon=JSON.parse(fs.readFileSync(path.join(app,'examples/GaAs.json'),'utf8'));
  assert.deepEqual(collinear.model_input.structure.lattice,{matrix:silicon.lattice,pbc:[true,true,true]});
  assert.deepEqual(collinear.model_input.structure.sites,silicon.sites.map(site=>({abc:site.frac,species:[{element:site.element,occu:1}]})));
  assert.equal(collinear.model_input.structure.crystal_system.category,'cubic');
  const automatic=await runTool(session,'validate_band_input',{structure_spec:'GaAs'});
  assert.equal(automatic.validated,true);assert.equal(automatic.model_loaded,false);
  assert.equal(automatic.band_request.requested_band_indices[0].length,12);
  assert(automatic.band_request.requested_band_indices[0].every((rank,i,row)=>rank>0&&(i===0||rank===row[i-1]+1)));
  const partial=await runTool(session,'validate_band_input',{structure_spec:'GaAs',convention:'vb'});
  assert.equal(partial.band_request.energy_reference,'shared_vbm_zero');
  await assert.rejects(runTool(session,'validate_band_input',{...params,physical_conditions:{spin:{representation:'scalar'},known_mask:{}}}),/known_mask|known|mask/);
  await assert.rejects(runTool(session,'validate_band_input',{...params,physical_conditions:{spin:{representation:'scalar',spin_orbit:true},known_mask:{spin:{representation:true,spin_orbit:true}}}}),/SOC|unsupported/);
  await assert.rejects(runTool(session,'validate_band_input',{...params,physical_conditions:{spin:{representation:'scalar'},known_mask:true}}),/known_mask|object|mask/);
  await assert.rejects(runTool(session,'validate_band_input',{...params,requested_band_indices:[[1,2,4]]}),/consecutive|12/);
  if(originalCheckpoint) {
    process.env.PERFUMER_BAND_CHECKPOINT=originalCheckpoint;
    const result=await runTool(session,'predict_band_structure',{structure_spec:'input.json',use_relaxed:false,library_mode:'off'});
    assert.deepEqual([result.n_spin,result.eigenvalues_ev[0].length,result.eigenvalues_ev[0][0].length],[1,77,12]);
    assert.equal(result.model_provenance.model_release_version,'3.0.0');
    assert.equal(result.analysis.schema_version,'perfumer-band-analysis-v4');
    assert.equal(typeof result.analysis.band_gap_ev,'number');
    assert.equal(result.analysis.eligible_for_gap_target,true);
    assert(result.downloads.length>0);
    // Band edges belong to a gap: a prediction with a gap names its VBM and CBM, and a metallic one names the bands
    // that cross the Fermi level (or the overlap of its edges). GaAs has a gap. The built-in GeSi cell is the
    // displaced start of the relaxation example: release 3.0.0 predicts overlapping bands for it, and a gap for
    // the same cell with its atoms on the zinc-blende sites, which is predicted next to it.
    const example=JSON.parse(fs.readFileSync(path.join(app,'examples/GeSi.json'),'utf8'));
    fs.writeFileSync(path.join(ws,'GeSi-ideal.json'),JSON.stringify({name:'GeSi',lattice:example.lattice,
      sites:[{element:'Si',frac:[0,0,0]},{element:'Ge',frac:[.25,.25,.25]}]}));
    for(const [material,gapExpected] of [['GaAs',true],['GeSi',null],['GeSi-ideal.json',true]]){
      const automatic=await runTool(session,'predict_band_structure',{structure_spec:material,use_relaxed:false,library_mode:'off',n_kpoints:10});
      assert.equal(automatic.n_spin,1);assert.equal(automatic.eigenvalues_ev[0][0].length,12);
      assert(automatic.eigenvalues_ev[0].every(row=>row.every((v,i)=>Number.isFinite(v)&&(i===0||v>=row[i-1]))));
      const analysis=automatic.analysis;
      assert(automatic.band_request_resolution);assert.equal(typeof analysis.band_gap_ev,'number');
      assert.equal(typeof analysis.is_metallic_by_prediction,'boolean');
      if(gapExpected!==null)assert.equal(analysis.is_metallic_by_prediction,!gapExpected,material+' '+analysis.electronic_character);
      if(analysis.is_metallic_by_prediction){
        assert.equal(analysis.band_gap_ev,0);assert.equal(analysis.gap_type,null);
        assert(analysis.bands_crossing_fermi?.length>0||analysis.band_overlap_ev>=0,'a metal names its crossing bands or its overlap');
        assert(analysis.bands_crossing_fermi?.every(band=>analysis.band_numbers.includes(band))??true);
      }else{
        assert(analysis.band_gap_ev>0);assert(analysis.vbm&&analysis.cbm);assert(['direct','indirect'].includes(analysis.gap_type));
        assert(Math.abs(analysis.cbm.energy_ev-analysis.vbm.energy_ev-analysis.band_gap_ev)<1e-9);
        assert.equal(analysis.vbm.band,analysis.occupied_bands);
      }
      assert(automatic.downloads.length>0);
      console.log('PASS automatic structure-only '+material+' reaches a real 12-band prediction ('+analysis.electronic_character+') and exports without manual selectors');
    }
  }
  console.log('PASS real v2 worker preflight, input validation, workspace boundary, scalar/collinear forwarding'+(originalCheckpoint?', actual checkpoint prediction and exports':''));
} finally {
  assert(path.resolve(temp).startsWith(path.resolve(os.tmpdir())+path.sep));
  fs.rmSync(temp,{recursive:true,force:true});
}
