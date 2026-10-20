import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import '../web/result-store.js';
import {UIStateStore} from '../src/ui-state.mjs';
import {testOutputRoot} from './test-paths.mjs';
const Store=globalThis.PerfumerResultStore;
const structure={formula:'Si',lattice:[[4,0,0],[0,4,0],[0,0,4]],sites:[{element:'Si',frac:[0,0,0]}]};
const store=Store.create('fixture');
const add=(id,name,result,status='completed')=>store.add({call_id:id,name,result,status});
const inspected=add('inspected','inspect_structure',{structure});
const relaxed=add('relaxed','relax_structure',{relaxed_structure:structure,converged:true});
const band=add('band','predict_band_structure',{input_structure:structure,eigenvalues_ev:[[[-1,1]]]});
const partial=add('partial','continue_relax',{trajectory:[{energy_ev:-1}]},'failed');
const candidate=add('batch','screen_material_candidates',{candidates:[{candidate_id:'saved',structure,structure_path:'candidates/saved.json'}],downloads:[{path:'candidates/saved-bands.json',url:'/artifacts/fixture/saved-bands.json'}]});

test('each pane exposes only compatible records including lazy bands and historical relaxations',()=>{
  assert.deepEqual(Store.forPane(store.records,'p-band'),[band,candidate]);
  assert.deepEqual(Store.forPane(store.records,'p-relax'),[relaxed,partial]);
  assert.deepEqual(Store.forPane(store.records,'p-motion'),[relaxed,partial]);
  assert.deepEqual(Store.forPane(store.records,'p-struct'),[inspected,relaxed,band,candidate]);
  assert.deepEqual(Store.forPane(store.records,'p-json'),store.records);
  assert.deepEqual(Store.forPane(store.records,'unknown'),[]);
});

test('pane choice preserves valid saved selection, rejects wrong types, and tolerates stale history IDs',()=>{
  assert.equal(Store.chooseForPane(store.records,'p-relax',partial.id,band.id),partial);
  assert.equal(Store.chooseForPane(store.records,'p-relax',band.id,band.id),relaxed);
  assert.equal(Store.chooseForPane(store.records,'p-band','deleted',band.id),band);
  assert.equal(Store.chooseForPane(store.records,'p-band','deleted','old'),candidate);
  assert.equal(Store.chooseForPane([partial],'p-relax','deleted',null),partial);
  assert.equal(Store.chooseForPane([band],'p-relax',band.id,band.id),null);
});

test('profile state upgrades old single selections and persists bounded pane selections across restart',()=>{
  fs.mkdirSync(testOutputRoot,{recursive:true});const root=fs.mkdtempSync(path.join(testOutputRoot,'pane-state-')),sessionsRoot=path.join(root,'sessions');fs.mkdirSync(sessionsRoot);
  fs.writeFileSync(path.join(sessionsRoot,'a.json'),'{}');fs.writeFileSync(path.join(root,'ui-state.json'),JSON.stringify({selectedSession:'a',selectedResults:{a:'old-band'},revision:2}));
  const api=new UIStateStore({dataRoot:root,sessionsRoot});assert.deepEqual(api.get().selectedResultViews,{});assert.equal(api.get().selectedResults.a,'old-band');
  const view={pane:'p-relax',selections:{'p-band':'band-one','p-relax':'relax-two','p-json':'band-one'}};
  const saved=api.update({expected_revision:2,selectedResultViews:{a:view}});assert.equal(saved.selectedResults.a,'old-band');
  assert.deepEqual(new UIStateStore({dataRoot:root,sessionsRoot}).get(),saved);
  for(const bad of [{pane:'bad',selections:{}},{pane:'p-band',selections:{bad:'id'}},{pane:'p-band',selections:{'p-band':'bad\nvalue'}},{pane:'p-band',selections:[]},{pane:'p-band',selections:{},key:'forbidden'}])assert.throws(()=>api.update({expected_revision:saved.revision,selectedResultViews:{a:bad}}));
  assert.deepEqual(api.get(),saved,'Malformed pane state is rejected atomically');
  const snapshot=api.get();snapshot.selectedResultViews.a.selections['p-band']='mutated';assert.equal(api.get().selectedResultViews.a.selections['p-band'],'band-one');
  fs.renameSync(path.join(sessionsRoot,'a.json'),path.join(root,'removed-session.json'));assert.deepEqual(api.get().selectedResultViews,{});assert.deepEqual(api.get().selectedResults,{});
});
