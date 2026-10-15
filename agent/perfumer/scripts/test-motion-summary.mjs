import assert from 'node:assert/strict';
import {atomicMotionSummary} from '../src/motion-summary.mjs';
import {localizedToolSummary,localizeDownload} from '../src/language.mjs';
import {buildSessionMemory,renderSessionMemory,searchSessionMemory} from '../src/memory.mjs';
const atoms=Array.from({length:200},(_,i)=>({index:i+1,element:'Si',start_cart_A:[0,0,0],
  displacement_cart_A:[0,0,i/1000],displacement_A:i/1000,unit_direction_cart:[0,0,1]}));
const motion={available:true,method:'minimum_image_fixed_cell',trajectory_available:true,
  trend:Array(101).fill({phase:'ai',step:0}),stages:[{id:'total',n_atoms:200,target:'qe_final',verified:true,
    summary:{max_displacement_A:.199,mean_displacement_A:.0995,rms_displacement_A:.115,max_atom_index:200},atoms}]};
const summary=atomicMotionSummary(motion);
assert.equal(summary.stages[0].largest_atoms.length,3);
assert.equal(summary.stages[0].largest_atoms[0].index,200);
assert(!JSON.stringify(summary).includes('start_cart_A'));
assert.equal(summary.recorded_trend_points,101);
assert.equal(atomicMotionSummary(motion,{historical:true}).stages[0].verified,false);
assert.equal(atomicMotionSummary(null).available,false);
const result={atomic_motion:motion,converged:true,phases:[{steps:100}],fmax_final_ev_per_A:.01};
assert.match(localizedToolSummary('relax_structure',result,'zh',''),/净位移 0.199 Å/);
assert.match(localizedToolSummary('relax_structure',result,'en',''),/net displacement 0.199 Å/);
for(const filename of ['atomic_displacements.csv','atomic_displacements.json','atomic_motion_trajectory.csv','atomic_motion_trajectory.json']){
  const file=localizeDownload({filename,label:'中文',description:'中文'},'en');
  assert(!/[\u4e00-\u9fff]/.test(file.label+file.description));
  assert.notEqual(file.label,filename);
}
const remembered=buildSessionMemory({id:'test',events:[{type:'tool_result',name:'relax_structure',result}],
  imported_from:{requires_local_verification:true,original_event_count:1}});
assert.equal(remembered.facts[0].fields.atomic_motion.stages[0].verified,false);
assert.equal(remembered.facts[0].fields.atomic_motion.stages[0].largest_atoms.length,1);

// Full precision, all phases and abundant ancillary facts used to exceed 2200
// characters and leave the model with truncated AI JSON and no QE stage.
const realPrecisionMotion={...motion,stages:['total','ai','qe'].map((id,phase)=>({
  id,target:id==='ai'?'ai_final':'qe_final',verified:id!=='ai',n_atoms:3,
  summary:{max_displacement_A:.003487239501793613*(phase+1),mean_displacement_A:.001286835789034567*(phase+1),
    rms_displacement_A:.002098176240847599*(phase+1),max_atom_index:3},
  atoms:Array.from({length:3},(_,i)=>({index:i+1,element:i?'Se':'W',
    displacement_A:.001162413167264538*(i+1)*(phase+1),
    displacement_cart_A:[.0001287634189064839*(i+1),-.0003970927417542106*(phase+1),.0005276454817319023*(i+1)],
    unit_direction_cart:[.19123848520938412,-.58975391834093481,.78473219083273912]}))
}))};
const before=JSON.stringify(realPrecisionMotion);
const preciseResult={atomic_motion:realPrecisionMotion,formula:'WSe2',n_atoms:3,converged:true,ai_converged:true,
  refinement_run:true,ai_steps_requested:100,ai_step_mode:'fixed',n_steps_run:105,
  fmax_initial_ev_per_A:.22948502394426873,fmax_final_ev_per_A:.013248520458394759,
  fmax_target_ev_per_A:.05,ai_energy_change_ev:-.023479084734790238,qe_energy_change_ev:-.029487502385793459,
  input_hash:'a'.repeat(64),structure_hash:'b'.repeat(64),structure_path:'exports/long-scientific-run/final.json',
  qe:{engine:'Quantum ESPRESSO pw.x',converged:true,job_done:true,returncode:0,steps:5,
    fmax_final_ev_per_A:.013248520458394759,runner:{returncode:0},method:'Detailed scientific method '.repeat(20)},
  phases:Array.from({length:3},()=>({name:'Long calculation phase '.repeat(20),steps:100,converged:true,
    energy_change_ev:-.03479234092380472}))};
const preciseSession={id:'precision',events:[{type:'tool_result',name:'relax_structure',result:preciseResult,timestamp:1700000000000}]};
const memory=buildSessionMemory(preciseSession);
const memoryMotion=memory.facts[0].fields.atomic_motion;
assert.deepEqual(memoryMotion.stages.map(s=>s.id),['total','ai','qe']);
assert(memoryMotion.stages.every(s=>s.largest_atoms.length===1));
assert.equal(memoryMotion.stages[0].summary.max_displacement_A,.00348724);
assert.equal(memoryMotion.stages[0].largest_atoms[0].index,3);
assert.equal(atomicMotionSummary(realPrecisionMotion).stages[0].largest_atoms.length,3);
assert.equal(atomicMotionSummary(realPrecisionMotion).stages[0].summary.max_displacement_A,.003487239501793613);
assert.equal(JSON.stringify(realPrecisionMotion),before,'Summary must not mutate original coordinates or precision');
function assertCompleteRenderedFacts(value){
  const rendered=renderSessionMemory(value,{query:'原子位移方向',language:'zh'});
  const factLine=rendered.split('\n').find(line=>line.startsWith('[fact;'));
  assert(factLine,'At least one complete fact should fit the default memory token budget');
  const fields=JSON.parse(factLine.slice(factLine.indexOf('{')));
  assert.deepEqual(fields.atomic_motion.stages.map(s=>s.id),['total','ai','qe']);
  assert(fields.atomic_motion.stages.every(s=>s.largest_atoms.length===1));
  assert.equal(fields.qe_verified,true);
  assert(fields.omitted_fields>0,'Long ancillary facts should be omitted structurally');
  assert(factLine.slice(factLine.indexOf('relax_structure:')).length<=2200);
}
assertCompleteRenderedFacts(memory);
// Persisted pre-fix memories can carry the original top-three/full-precision
// summary. Rendering must compact those too, without mutating the saved record.
const legacy=structuredClone(memory);
legacy.facts[0].fields.atomic_motion=atomicMotionSummary(realPrecisionMotion);
assertCompleteRenderedFacts(legacy);
assert.equal(legacy.facts[0].fields.atomic_motion.stages[0].largest_atoms.length,3);
for(const query of ['原子位移方向','atomic displacement directions']){
  const hits=searchSessionMemory(preciseSession,query);
  const fact=hits.find(hit=>hit.source==='tool');
  assert(fact,`Motion query must retrieve tool facts: ${query}`);
  assert(fact.excerpt.length<=500);
  for(const phase of ['total','ai','qe'])assert.match(fact.excerpt,new RegExp(`\\b${phase} `));
  assert.match(fact.excerpt,/dir=\[/,'Default excerpt must include complete direction vectors');
  assert.match(fact.excerpt,/max\/mean\/rms/);
}
for(const maxChars of [80,200,500,2000]){
  const [{excerpt}]=searchSessionMemory(preciseSession,'位移',{maxChars});
  assert(excerpt.length<=maxChars);
  for(const phase of ['total','ai','qe'])assert.match(excerpt,new RegExp(`\\b${phase} `));
}
const [{excerpt:convergenceExcerpt}]=searchSessionMemory(preciseSession,'convergence');
assert.doesNotThrow(()=>JSON.parse(convergenceExcerpt.slice(convergenceExcerpt.indexOf('{'))));
console.log('PASS bounded displacement facts, all-phase memory/retrieval, complete JSON, full-precision exports, bilingual summaries and historical provenance.');
