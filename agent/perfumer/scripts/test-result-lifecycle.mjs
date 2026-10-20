import assert from 'node:assert/strict';
import {test} from 'node:test';
import '../web/result-store.js';
const Store=globalThis.PerfumerResultStore;
const structure=(element='Si',scale=4)=>({formula:element,lattice:[[scale,0,0],[0,scale,0],[0,0,scale]],sites:[{element,frac:[0,0,0]}]});
const band=element=>({input_structure:structure(element),eigenvalues_ev:[[[-1,1],[-2,2]]],structure_fingerprint:'fp-'+element});

test('pending calls and empty terminal failures never create or replace a result',()=>{
  const store=Store.create('session');
  const valid=store.add({name:'inspect_structure',call_id:'valid',result:{structure:structure()}});
  for(const name of ['inspect_structure','prepare_structure','relax_structure','continue_relax','predict_band_structure','generate_material_candidates','screen_material_candidates']){
    for(const status of ['pending','queued','running','cancelling','failed','cancelled','interrupted']){
      const id=name+'-'+status;store.noteCall({name,call_id:id,arguments:{structure_spec:'uploads/Ge.cif'}});
      assert.equal(store.add({name,call_id:id,status,isError:Store.failedStatus(status),result:{}}),null);
    }
  }
  assert.deepEqual(store.records,[valid]);
});

test('a pending result carrying a structure waits for its completed result',()=>{
  const store=Store.create('session');store.noteCall({name:'inspect_structure',call_id:'same',run_id:'run',arguments:{structure_spec:'uploads/Si.cif'}});
  assert.equal(store.add({name:'inspect_structure',call_id:'same',run_id:'run',status:'running',result:{structure:structure()}}),null);
  const done=store.add({name:'inspect_structure',call_id:'same',run_id:'run',status:'completed',result:{structure:structure()}});
  assert.equal(done.status,'completed');assert.equal(done.source,'uploads/Si.cif');assert.equal(done.sequence,1);
  assert.equal(store.add({name:'inspect_structure',call_id:'same',run_id:'run',result:{structure:structure()}}),done);
  assert.equal(store.records.length,1);
});

test('empty and malformed scientific placeholders do not count as products',()=>{
  const store=Store.create('session');
  for(const result of [{structure:{}},{structure:{sites:[]}},{structure:{...structure(),sites:[{element:'Si',frac:[NaN,0,0]}]}},{input_structure:{formula:'Si'}},{trajectory:[]},{phases:{}},{atomic_motion:{available:false}},{atomic_motion:{available:true,stages:[{atoms:[{}]}]}},{eigenvalues_ev:[]},{eigenvalues_ev:[[[]]]},{eigenvalues_ev:[[[NaN]]]},{eigenvalues_ev:[[[-1,1],[1]]]}]){
    assert.equal(store.add({name:result.eigenvalues_ev?'predict_band_structure':'relax_structure',status:'failed',isError:true,result}),null);
  }
  assert.equal(store.records.length,0);
});

test('a malformed final structure can fall back only to the actual valid input structure',()=>{
  const input=structure('Ge');const record=Store.create('a').add({name:'relax_structure',status:'failed',isError:true,result:{relaxed_structure:{},input_structure:input}});
  assert.equal(record.structure,input);assert.equal(record.status,'failed');assert.equal(record.name,'Ge');
});

test('real partial outputs preserve their failed, interrupted or cancelled status',()=>{
  for(const status of ['failed','cancelled','interrupted']){
    const record=Store.create('a').add({name:'predict_band_structure',status,isError:true,result:band('Si')});
    assert.equal(record.status,status);assert(record.band);assert.equal(record.structure.formula,'Si');
  }
  const curve=Store.create('b').add({name:'relax_structure',status:'failed',isError:true,result:{trajectory:[{step:0,energy_ev:-4,fmax_ev_per_A:.8}]}});
  assert.equal(curve.status,'failed');assert(curve.relax);assert.equal(curve.structure,null);
  const qe=Store.create('qe').add({name:'continue_relax',status:'interrupted',result:{qe:{trajectory:[{step:0,energy_ev:-3}]}}});
  assert.equal(qe.status,'interrupted');assert(qe.relax);
  const raw=Store.create('raw').add({name:'predict_band_structure',result:{raw_eigenvalues_ev:[[[-1,1],[-2,2]]],eigenvalues_ev:[]}});
  assert(raw.band);assert.equal(raw.structure,null);
});

test('genuine unconverged geometry stays distinct from an error or an empty result',()=>{
  const record=Store.create('a').add({name:'relax_structure',status:'completed',result:{relaxed_structure:structure(),converged:false,trajectory:[]}});
  assert.equal(record.status,'unconverged');assert.equal(record.band,null);assert(record.structure);
});

test('same tool calls resolve out of order without crossing materials or artifacts',()=>{
  const store=Store.create('parallel');
  for(const id of ['Si','Ge'])store.noteCall({name:'predict_band_structure',call_id:id,run_id:'run',arguments:JSON.stringify({structure_spec:'uploads/'+id+'.cif'})});
  for(const id of ['Ge','Si'])store.add({name:'predict_band_structure',call_id:id,run_id:'run',result:{...band(id),artifact_urls:{band:'/artifacts/parallel/'+id+'.json'}}});
  assert.deepEqual(store.records.map(record=>[record.name,record.source,record.fingerprint,record.artifacts.band]),[['Ge','uploads/Ge.cif','fp-Ge','/artifacts/parallel/Ge.json'],['Si','uploads/Si.cif','fp-Si','/artifacts/parallel/Si.json']]);
});

test('reused provider call IDs remain isolated by run even with out-of-order results',()=>{
  const store=Store.create('runs');
  for(const [run,element]of [['first','Si'],['second','Ge']])store.noteCall({name:'inspect_structure',run_id:run,call_id:'reused',arguments:{structure_spec:'uploads/'+element+'.cif'}});
  for(const [run,element]of [['second','Ge'],['first','Si']])store.add({name:'inspect_structure',run_id:run,call_id:'reused',result:{structure:structure(element)}});
  assert.deepEqual(store.records.map(record=>record.id),['runs:second:reused','runs:first:reused']);
  assert.deepEqual(store.records.map(record=>record.source),['uploads/Ge.cif','uploads/Si.cif']);
  const mixed=Store.create('mixed');
  mixed.noteCall({name:'inspect_structure',run_id:'explicit',call_id:'reused',arguments:{structure_spec:'uploads/Si.cif'}});
  mixed.noteCall({name:'inspect_structure',call_id:'reused',arguments:{structure_spec:'uploads/Ge.cif'}});
  assert.equal(mixed.add({name:'inspect_structure',run_id:'explicit',call_id:'reused',result:{structure:structure()}}).source,'uploads/Si.cif');
});

test('legacy FIFO results skip empty failures and keep the next real source binding',()=>{
  const store=Store.create('legacy');
  for(const element of ['Si','Ge'])store.noteCall({name:'predict_band_structure',arguments:{structure_spec:'uploads/'+element+'.cif'}});
  assert.equal(store.add({name:'predict_band_structure',isError:true,result:{error:'No output'}}),null);
  const record=store.add({name:'predict_band_structure',result:band('Ge')});
  assert.equal(record.source,'uploads/Ge.cif');assert.equal(record.sequence,1);
  const imported=Store.create('imported').add({name:'predict_band_structure',seq:10,result:{...band('Si'),material:'uploads/Si.cif'}});
  assert.equal(imported.id,'imported:history:legacy-result-10');assert.equal(imported.source,'uploads/Si.cif');
});

test('mixed candidate batches omit pending and empty failures while preserving scoped artifacts',()=>{
  const store=Store.create('candidates');
  const candidate=(id,screen_status,withStructure)=>({candidate_id:id,formula:'Si',screen_status,structure_path:'candidates/'+id+'.json',...(withStructure?{structure:structure('Si',Number(id.at(-1))+3)}:{})});
  const candidates=[candidate('candidate-1','predicted',true),candidate('candidate-2','failed',false),candidate('candidate-3','running',true),candidate('candidate-4','failed',true)];
  const selected=store.add({name:'screen_material_candidates',call_id:'batch',run_id:'run',result:{candidates,downloads:candidates.map(c=>({path:c.structure_path,url:'/artifacts/candidates/'+c.structure_path}))}});
  assert.equal(selected.candidateId,'candidate-1');
  assert.deepEqual(store.records.map(record=>record.candidateId),['candidate-1','candidate-4']);
  assert.deepEqual(store.records.map(record=>record.status),['completed','failed']);
  assert.deepEqual(store.records.map(record=>Object.values(record.artifacts)),[['/artifacts/candidates/candidates/candidate-1.json'],['/artifacts/candidates/candidates/candidate-4.json']]);
  assert.equal(store.records[1].structure.lattice[0][0],7);
});
