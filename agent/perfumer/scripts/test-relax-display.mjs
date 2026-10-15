import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {fileURLToPath} from 'node:url';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(app, 'web/relax-display.js'), 'utf8');
const context = vm.createContext({}); vm.runInContext(source, context);
const build = value => JSON.parse(JSON.stringify(context.PerfumerRelax.buildModel(value)));
const row = (phase, step, energy_ev, fmax_ev_per_A) => ({phase, step, energy_ev, fmax_ev_per_A});
const sample = {engine: 'MACE + Quantum ESPRESSO', converged: false, fmax_target_ev_per_A: .05,
  fmax_final_ev_per_A: .04, phases: [
    {name: 'Perfumer relax model', steps: 2, converged: true, fmax_target_ev_per_A: .15000000000000002},
    {name: 'QE / PBE / BFGS', steps: 1, converged: false, fmax_target_ev_per_A: .03125}],
  trajectory: [row('ai', 0, 10, 2), row('ai', 1, 8, .2), row('ai', 2, 7, .1),
    row('qe', 3, -3000, .08), row('qe', 4, -3001, .04)],
  qe: {converged: false, steps: 1, trajectory: [row('qe', 0, -4000, .08), row('qe', 1, -4002, .04)]}};
const before = structuredClone(sample);
const model = build(sample), [ai, qe] = model.phaseList;
assert.equal(model.modern, true); assert.equal(model.converged, false, 'Small force cannot imply overall convergence');
assert.equal(model.finalForce, .04); assert.equal(model.targetForce, .05);
assert.deepEqual(ai.points.map(point => point.step), [0, 1, 2]);
assert.deepEqual(ai.points.map(point => point.deltaEnergy), [0, -2, -3]);
assert.deepEqual(qe.points.map(point => point.step), [1, 2]);
assert.deepEqual(qe.points.map(point => point.energy), [-4000, -4002], 'Prefer actual separate QE records');
assert.deepEqual(qe.points.map(point => point.deltaEnergy), [0, -2]);
assert.equal(qe.energyChange, -2); assert.equal(ai.energyChange, -3);
assert.equal(ai.targetForce, .15000000000000002); assert.equal(qe.targetForce, .03125);
assert.equal(qe.axisKind, 'evaluation'); assert.deepEqual(sample, before);

const fallback = structuredClone(sample); delete fallback.qe; delete fallback.phases[1].fmax_target_ev_per_A;
const fallbackQE = build(fallback).phaseList[1];
assert.deepEqual(fallbackQE.points.map(point => point.step), [1, 2]);
assert.deepEqual(fallbackQE.points.map(point => point.deltaEnergy), [0, -1]);
assert.equal(fallbackQE.targetForce, .05);

const missing = build({converged: false, engine: 'QuantumESPRESSO', fmax_final_ev_per_A: null,
  trajectory: [row('ai', 0, null, .5), row('ai', 1, -5, null), row('ai', 2, undefined, 0),
    row('ai', 3, -6, -1), row('ai', 4, NaN, Infinity), row('ai', 5, '0', '0')],
  phases: [{id: 'ai', name: 'AI', steps: 5, fmax_target_ev_per_A: null}]});
assert.equal(missing.modern, true); assert.equal(missing.finalForce, null); assert.equal(missing.targetForce, null);
assert.deepEqual(missing.phaseList[0].points.map(point => point.deltaEnergy), [null, 0, null, -1, null, null]);
assert.deepEqual(missing.phaseList[0].points.map(point => point.force), [.5, null, 0, null, null, null]);
assert.equal(missing.phaseList[0].points.length, 6, 'Retain force-only, energy-only and missing-value records');
assert.equal(missing.phaseList[0].targetForce, null);

const historical = build({engine: 'AI relaxation + traditional refinement', converged: true,
  energy_change_ev: -9999, fmax_target_ev_per_A: .05,
  phases: [{name: 'AI relaxation', steps: 2, converged: true},
    {name: 'Traditional refinement', steps: 0, converged: true, fmax_target_ev_per_A: .08}],
  trajectory: [row('ai', 0, 10, .2), row('refine', 101, 1, .1), row('refine', 102, .8, .04)]});
assert.equal(historical.modern, false); assert.equal(historical.phaseList[1].id, 'refine');
assert.equal(historical.phaseList[1].axisKind, 'record');
assert.deepEqual(historical.phaseList[1].points.map(point => point.step), [0, 1]);
assert.equal(historical.phaseList[1].steps, 0); assert.equal(historical.phaseList[1].targetForce, .08);
assert(Math.abs(historical.phaseList[1].energyChange + .2) < 1e-14);
assert.equal(build({qe: {steps: 0, trajectory: [row('qe', 0, -10, 0)]}, converged: true}).phaseList[0].steps, 0);
assert.equal(build({qe: {steps: 0, trajectory: [row('qe', 0, -10, 0)]}, converged: true}).phaseList[0].points[0].step, 1);
assert.equal(build({qe: {trajectory: [row('qe', 0, null, .01)]}}).phaseList[0].energyChange, null);
const legacyNoPhase = build({converged: false, trajectory: [
  {step: 0, energy_ev: 2, fmax_ev_per_A: .4},
  {step: 1, energy_ev: null, fmax_ev_per_A: .3},
  {step: 2, energy_ev: 1.8, fmax_ev_per_A: 0},
]});
assert.equal(legacyNoPhase.modern, false);
assert.equal(legacyNoPhase.phaseList.length, 1);
assert.equal(legacyNoPhase.phaseList[0].id, 'ai');
assert.deepEqual(legacyNoPhase.phaseList[0].points.map(point => point.step), [0, 1, 2]);
assert.deepEqual(legacyNoPhase.phaseList[0].points.map(point => point.force), [.4, .3, 0]);
assert.equal(legacyNoPhase.phaseList[0].points[1].energy, null);
assert.equal(legacyNoPhase.phaseList[0].points[2].deltaEnergy, 1.8 - 2);
assert.deepEqual(build(null), {modern: false, converged: false, finalForce: null, targetForce: null, phaseList: []});

// A synthetic equilibrium case keeps the full 100-step shape without private results.
const equilibrium = build({engine:'MACE + Quantum ESPRESSO',converged:true,fmax_target_ev_per_A:.05,
  phases:[{name:'Perfumer relax model',steps:100},{name:'QE / PBE / BFGS',steps:0,fmax_target_ev_per_A:.05}],
  trajectory:Array.from({length:101},(_,i)=>row('ai',i,1-i*.0005850598268459439,0)),
  qe:{steps:0,trajectory:[row('qe',0,-3100,0)]}});
const actualAI=equilibrium.phaseList[0],actualQE=equilibrium.phaseList[1];
assert.equal(equilibrium.modern,true);assert.equal(equilibrium.converged,true);
assert.equal(actualAI.steps,100);assert.equal(actualAI.points.length,101);
assert.equal(actualQE.steps,0);assert.equal(actualQE.points.length,1);
assert.equal(actualQE.points[0].step,1);assert.equal(actualQE.points[0].deltaEnergy,0);
assert.equal(actualQE.energyChange,0);assert.equal(actualQE.targetForce,.05);
assert(actualAI.points[0].energy>0&&actualQE.points[0].energy<-3000);
assert(Math.abs(actualAI.energyChange-(-.05850598268459439))<1e-14);
console.log('PASS phase-isolated data, exact thresholds, missing values, historical identity and synthetic equilibrium step counts.');
