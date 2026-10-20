import assert from 'node:assert/strict';
import fs from 'node:fs';
import {test} from 'node:test';
import '../web/result-store.js';
const Store=globalThis.PerfumerResultStore;
const fixture=JSON.parse(fs.readFileSync(new URL('./fixtures/material-identity-latest.json',import.meta.url),'utf8'));
const structure=(formula,name)=>({formula,name,lattice:[[4,0,0],[0,4,0],[0,0,4]],sites:[{element:formula,frac:[0,0,0]}]});
const band=(formula,name)=>({input_structure:structure(formula,name),model_version:'Perfumer-band model v1.0',eigenvalues_ev:[[[-1,1],[-.5,2]]],analysis:{band_gap_ev:1.5}});

test('latest real PdSe2/CuFeS2 empty failures do not become calculation results',()=>{
  const store=Store.create('latest');
  for(const event of fixture.events)event.type==='tool_call'?store.noteCall(event):store.add(event);
  assert.equal(store.records.length,0);
  const identities=fixture.events.filter(event=>event.type==='tool_call').map(event=>Store.materialIdentity({},null,event.arguments.structure_spec));
  assert.deepEqual(identities.map(record=>record.name),['PdSe2.cif','CuFeS2.cif','PdSe2.cif']);
  assert(identities.every(record=>!Store.materialLabel(record).includes('Perfumer')));
});
test('model brands and generated input identifiers never override material formulas',()=>{
  for(const name of ['Perfumer-band model','Perfumer-band model v1.0','pooled_point_lr1e4_final','input-d3160541-0626-419b-a5b7-af0dd7ccfcc3']){
    const record=Store.create('a').add({name:'predict_band_structure',result:band('Si',name)});
    assert.equal(record.name,'Si');assert.equal(record.model,'Perfumer-band model v1.0');
  }
});
test('explicit material names survive and actual formula is not replaced by a file name',()=>{
  const result={...band('Ga4P4','input-d3160541-0626-419b-a5b7-af0dd7ccfcc3'),material:'web_sources/InP_COD9008846.cif'},before=JSON.stringify(result);
  const record=Store.create('a').add({name:'predict_band_structure',result});
  assert.equal(record.name,'Ga4P4');assert.equal(Store.materialLabel(record),'Ga4P4 · InP_COD9008846.cif');
  assert.equal(JSON.stringify(result),before);
  const named=Store.create('b').add({name:'predict_band_structure',result:{...band('Si','Silicon sample'),material_name:'Measured Si'}});
  assert.equal(named.name,'Measured Si');assert.equal(named.formula,'Si');
});
test('same-formula structures use distinct source labels and stable call/download bindings',()=>{
  const store=Store.create('a');
  for(const id of ['mp','cod'])store.noteCall({name:'predict_band_structure',call_id:id,arguments:{structure_spec:'web_sources/00000000-0000-0000-0000-000000000000-Si_'+id+'.cif'}});
  for(const id of ['cod','mp'])store.add({name:'predict_band_structure',call_id:id,result:{...band('Si'),artifact_urls:{band:'/artifacts/a/Si_'+id+'.json'}}});
  assert.deepEqual(store.records.map(Store.materialLabel),['Si · Si_cod.cif','Si · Si_mp.cif']);
  assert.equal(store.records[0].artifacts.band,'/artifacts/a/Si_cod.json');assert.equal(store.records[0].callId,'cod');
});
test('library MP identifiers remain visible with formulas and distinguish polymorphs',()=>{
  const store=Store.create('a');
  for(const id of ['mp-149','mp-165'])store.add({name:'predict_band_structure',result:{...band('Si'),material_library:{selected_record:{mp_id:id}}}});
  assert.deepEqual(store.records.map(Store.materialLabel),['Si · mp-149','Si · mp-165']);
});
test('imported historical results without calls recover material provenance',()=>{
  const store=Store.create('legacy'),result={...band('InSb'),material:'uploads/InSb-input.cif'};
  const record=store.add({name:'predict_band_structure',result});
  assert.equal(record.source,'uploads/InSb-input.cif');assert.equal(Store.materialLabel(record),'InSb · InSb-input.cif');
});
test('Materials Project imported paths expose the MP ID without random storage suffixes',()=>{
  const store=Store.create('mp'),source='materials_project/mp-149-00000000-0000-0000-0000-000000000000.json';
  store.noteCall({name:'predict_band_structure',call_id:'mp',arguments:{structure_spec:source}});
  const record=store.add({name:'predict_band_structure',call_id:'mp',result:{...band('Si','Si'),artifact_urls:{structure:'/artifacts/mp/'+source}}});
  assert.equal(Store.materialLabel(record),'Si · mp-149');assert.equal(record.source,source);assert.equal(record.artifacts.structure,'/artifacts/mp/'+source);
});
test('candidate batches preserve per-candidate geometry and download paths',()=>{
  const store=Store.create('a');store.add({name:'generate_material_candidates',call_id:'batch',result:{candidates:['01','02'].map(id=>({candidate_id:'candidate-'+id,formula:'Si',structure_path:'candidates/candidate-'+id+'.json',structure:structure('Si','candidate-'+id)})),downloads:['01','02'].map(id=>({path:'candidates/candidate-'+id+'.cif',url:'/artifacts/a/candidate-'+id+'.cif'}))}});
  assert.equal(store.records.length,2);assert.notEqual(Store.materialLabel(store.records[0]),Store.materialLabel(store.records[1]));
  assert.equal(store.records[0].structure.name,'candidate-01');assert.deepEqual(Object.values(store.records[0].artifacts),['/artifacts/a/candidate-01.cif']);
});
