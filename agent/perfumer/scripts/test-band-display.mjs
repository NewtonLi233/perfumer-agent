import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {fileURLToPath} from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const context = {window: {}};
vm.runInNewContext(fs.readFileSync(path.join(root, 'web/band-display.js'), 'utf8'), context);
const compute = (result, enabled, spinIndex) => JSON.parse(JSON.stringify(context.window.PerfumerBandDisplay.compute(result, enabled, spinIndex)));
const fixture = (n = 17, width = 3) => ({kpath_x: Array.from({length: n}, (_, i) => i / Math.max(1, n - 1)),
  eigenvalues_ev: [Array.from({length: n}, (_, i) => Array.from({length: width}, (_, band) =>
    3 * band + 0.7 * i / Math.max(1, n - 1) + 0.16 * (i % 2 ? 1 : -1)))],
  highsym_labels: {G: [0], X: [n - 1]}, segment_breaks: [], smoothed: false,
  analysis: {band_gap_ev: 1.515, source: 'raw'}});
function exactKnots(result, output, source = result.eigenvalues_ev[0]) {
  assert.deepEqual(output.values, source);
  assert.equal(output.curveKnotIndices.length, source.length);
  source.forEach((row, i) => {
    const curveIndex = output.curveKnotIndices[i];
    assert.equal(output.curveX[curveIndex], result.kpath_x[i]);
    assert.deepEqual(output.curveValues[curveIndex], row);
  });
}
let tests = 0;
function test(name, callback) {callback(); tests++; console.log('ok', name);}

test('v2 global ranks remain specific to each spin; legacy IDs remain available',()=>{
  const ids=(res,spin,width)=>Array.from(context.window.PerfumerBandDisplay.bandIds(res,spin,width));
  const result={requested_band_indices:[[13,14,15],[20,21,22]],band_ids:['legacy-a','legacy-b','legacy-c']};
  assert.deepEqual(ids(result,0,3),['13','14','15']);
  assert.deepEqual(ids(result,1,3),['20','21','22']);
  assert.deepEqual(ids({band_ids:result.band_ids},0,3),result.band_ids);
  assert.deepEqual(ids({requested_band_indices:[[13,14,15]]},1,3),['1','2','3']);
  assert.deepEqual(ids({requested_band_indices:[[-1,0,1]]},0,3),['1','2','3']);
});

test('fixed-rank windows report signed group separation without asserting occupations or a gap',()=>{
  const assess=result=>JSON.parse(JSON.stringify(context.window.PerfumerBandDisplay.assess(result)));
  const row=Array.from({length:12},(_,i)=>i),source={convention:'vb',band_axis_semantics:'fixed_global_energy_rank',eigenvalues_ev:[[row,row]]};
  const positive=assess(source);assert.equal(positive.nominalGap,1);assert.equal(positive.bandGap,null);
  assert.equal(positive.bandOverlap,null);assert.equal(positive.requestedGroupSeparation,true);
  const overlap=assess({...source,eigenvalues_ev:[[row,row.map(value=>value+3)]]});
  assert.equal(overlap.nominalGap,-2);assert.equal(overlap.bandGap,null);assert.equal(overlap.bandOverlap,null);
  const saved=assess({...source,eigenvalues_ev:undefined,analysis:{band_gap_ev:99}});assert.equal(saved.bandGap,undefined);
  const known=assess({...source,eigenvalues_ev:undefined,analysis:{nominal_indirect_gap_ev:2,band_gap_ev:99}});
  assert.equal(known.nominalGap,2);assert.equal(known.bandGap,null);
});

test('curves pass through every exact noisy sample; no sample is denoised or adjusted', () => {
  const result = fixture(), before = JSON.stringify(result), output = compute(result, true);
  exactKnots(result, output);
  assert.equal(output.reason, 'display_interpolated');
  assert.equal(output.interpolated, true);
  assert.equal(output.method, 'segment-pchip-exact-knots-v1');
  assert.equal(output.changed_points, 0); assert.equal(output.changed_values, 0); assert.equal(output.max_change_ev, 0);
  assert.equal(output.sample_values_unchanged, true);
  assert.equal(output.curveX.length, 16 * (result.kpath_x.length - 1) + 1);
  assert.equal(JSON.stringify(result), before);
  assert.equal(result.analysis.band_gap_ev, 1.515);
});
test('disabled interpolation returns exact linear samples as independent copies', () => {
  const result = fixture(), output = compute(result, false);
  exactKnots(result, output);
  assert.equal(output.smoothed, false); assert.equal(output.interpolated, false); assert.equal(output.method, 'linear');
  assert.deepEqual(output.curveX, result.kpath_x);
  assert.deepEqual(output.curveValues, result.eigenvalues_ev[0]);
  output.values[0][0] = 123; output.curveValues[0][0] = 456;
  assert.notEqual(result.eigenvalues_ev[0][0][0], 123); assert.notEqual(result.eigenvalues_ev[0][0][0], 456);
});
test('nonuniform-k interpolation agrees with independent SciPy PCHIP reference values', () => {
  const result = {kpath_x: [0, 0.2, 0.9, 1.7, 2.6], eigenvalues_ev: [[[0], [0.9], [1.1], [0.4], [1.8]]]};
  const output = compute(result, true);
  exactKnots(result, output);
  // scipy.interpolate.PchipInterpolator on these five original samples.
  const expected = [[0.05, 0.2875079614078129], [0.1, 0.569862500262104], [0.55, 1.0561756935270805],
    [1.3, 0.75], [2.15, 0.7802389705882351]];
  for (const [x, value] of expected) {
    const i = output.curveX.findIndex(point => Math.abs(point - x) < 1e-12);
    assert.ok(i >= 0); assert.ok(Math.abs(output.curveValues[i][0] - value) < 1e-12);
  }
});
test('generated points do not overshoot either endpoint of any original interval', () => {
  const result = fixture(25, 3);
  result.kpath_x = result.kpath_x.map(x => x ** 1.7);
  result.eigenvalues_ev[0] = result.kpath_x.map((x, i) => [25 * Math.sin(8 * x), i % 2 ? 0.01 : 9, 100 - 80 * x * x]);
  const output = compute(result, true);
  exactKnots(result, output);
  for (let k = 0; k + 1 < result.kpath_x.length; k++) for (let i = output.curveKnotIndices[k]; i <= output.curveKnotIndices[k + 1]; i++) {
    for (let band = 0; band < 3; band++) {
      const ends = [result.eigenvalues_ev[0][k][band], result.eigenvalues_ev[0][k + 1][band]];
      assert.ok(output.curveValues[i][band] >= Math.min(...ends) - 1e-12);
      assert.ok(output.curveValues[i][band] <= Math.max(...ends) + 1e-12);
    }
  }
});
test('monotonic sample intervals remain monotonic and constant stretches stay exact', () => {
  const result = {kpath_x: [0, 0.1, 0.7, 1, 1.9], eigenvalues_ev: [[[0], [1], [1], [2], [3]]]};
  const output = compute(result, true);
  for (let i = 1; i < output.curveValues.length; i++) assert.ok(output.curveValues[i][0] >= output.curveValues[i - 1][0] - 1e-12);
  for (let i = output.curveKnotIndices[1]; i <= output.curveKnotIndices[2]; i++) assert.equal(output.curveValues[i][0], 1);
});
test('explicit path discontinuities never receive connecting intermediate points', () => {
  const result = fixture(20); result.segment_breaks = [10]; result.highsym_labels = {};
  const baseline = compute(result, true), boundary = baseline.curveKnotIndices[10];
  assert.deepEqual(baseline.curveBreaks, [boundary]);
  assert.equal(boundary, baseline.curveKnotIndices[9] + 1);
  for (let k = 10; k < 20; k++) result.eigenvalues_ev[0][k] = result.eigenvalues_ev[0][k].map(value => value + 1000);
  const changed = compute(result, true);
  assert.deepEqual(changed.curveValues.slice(0, boundary), baseline.curveValues.slice(0, boundary));
  exactKnots(result, changed);
});
test('labelled symmetry corners are exact and use independent derivatives on both sides', () => {
  const result = fixture(17); result.highsym_labels.M = [8];
  const baseline = compute(result, true), boundary = baseline.curveKnotIndices[8];
  assert.deepEqual(baseline.segments, [[0, 8], [8, 16]]);
  for (let k = 9; k < 17; k++) result.eigenvalues_ev[0][k] = result.eigenvalues_ev[0][k].map(value => value + 100);
  const changed = compute(result, true);
  assert.deepEqual(changed.curveValues.slice(0, boundary + 1), baseline.curveValues.slice(0, boundary + 1));
  exactKnots(result, changed);
});
test('unlabelled geometric corners are segmented and duplicate x values are disconnected', () => {
  const result = fixture(17); result.highsym_labels = {};
  result.kpoints_frac = result.kpath_x.map((x, i) => i <= 8 ? [x, 0, 0] : [0.5, x - 0.5, 0]);
  const corner = compute(result, true);
  assert.deepEqual(corner.segments, [[0, 8], [8, 16]]);
  exactKnots(result, corner);
  result.kpath_x[9] = result.kpath_x[8];
  const duplicated = compute(result, true);
  assert.ok(duplicated.curveBreaks.includes(duplicated.curveKnotIndices[9]));
  assert.equal(duplicated.curveKnotIndices[9], duplicated.curveKnotIndices[8] + 1);
  exactKnots(result, duplicated);
});
test('two-point segments are linear and isolated single knots remain visible', () => {
  const two = fixture(2, 1), output = compute(two, true);
  exactKnots(two, output);
  for (let i = 0; i < output.curveX.length; i++) {
    const t = output.curveX[i], expected = (1 - t) * two.eigenvalues_ev[0][0][0] + t * two.eigenvalues_ev[0][1][0];
    assert.ok(Math.abs(output.curveValues[i][0] - expected) < 1e-12);
  }
  const singleton = fixture(1, 1), isolated = compute(singleton, true);
  assert.equal(isolated.generated_samples, 0); exactKnots(singleton, isolated);
});
test('band columns and existing crossings are not sorted, reassigned or repaired', () => {
  const result = {kpath_x: [0, 0.2, 0.6, 1], eigenvalues_ev: [[[3, 0], [2, 1], [1, 2], [0, 3]]]};
  const output = compute(result, true);
  exactKnots(result, output);
  assert.equal(output.band_columns_unchanged, true);
  assert.equal(output.curveValues[0][0], 3); assert.equal(output.curveValues[0][1], 0);
  assert.ok(output.curveValues.every(row => Math.abs(row[0] + row[1] - 3) < 1e-12));
});
test('legacy saved denoising without raw never pretends to recover raw samples', () => {
  const result = fixture(); result.smoothed = true;
  for (const enabled of [true, false]) {
    const output = compute(result, enabled);
    assert.equal(output.reason, 'legacy_smoothed_raw_unavailable');
    assert.equal(output.rawAvailable, false); assert.equal(output.legacySmoothed, true);
    assert.equal(output.interpolated, false); exactKnots(result, output);
  }
});
test('an explicit raw copy is preferred to an earlier denoised display array', () => {
  const result = fixture(); result.raw_eigenvalues_ev = structuredClone(result.eigenvalues_ev);
  result.eigenvalues_ev[0] = result.eigenvalues_ev[0].map(row => row.map(value => value + 0.1));
  result.smoothed = true;
  for (const enabled of [true, false]) {
    const output = compute(result, enabled);
    exactKnots(result, output, result.raw_eigenvalues_ev[0]); assert.equal(output.rawAvailable, true);
  }
});
test('malformed matrices and invalid axes return explicit reasons without changing samples', () => {
  assert.equal(compute({}, true).reason, 'invalid_eigenvalues');
  const result = fixture(), original = structuredClone(result.eigenvalues_ev[0]); delete result.kpath_x;
  const output = compute(result, true);
  assert.equal(output.reason, 'invalid_kpath_axis'); assert.deepEqual(output.values, original);
});
test('two spin channels select independent exact samples and preserve both original arrays and analyses', () => {
  const result=fixture(9,2);
  result.eigenvalues_ev.push(result.eigenvalues_ev[0].map(row=>row.map(value=>value+4)));
  result.analysis_by_spin=[{band_gap_ev:1.5},{band_gap_ev:2.5}];
  const before=JSON.stringify(result);
  for(const enabled of [true,false])for(const spin of [0,1]){
    const output=compute(result,enabled,spin);
    exactKnots(result,output,result.eigenvalues_ev[spin]);
    assert.equal(output.spinIndex,spin);assert.equal(output.spinCount,2);
    output.values[0][0]=999;
  }
  assert.equal(JSON.stringify(result),before);
  assert.deepEqual(compute(result,false).values,result.eigenvalues_ev[0]);
  assert.notDeepEqual(compute(result,false,1).values,result.eigenvalues_ev[0]);
});
test('explicit raw spin-down data wins over saved display values without reading spin-up', () => {
  const result=fixture(9,2);
  result.eigenvalues_ev.push(result.eigenvalues_ev[0].map(row=>row.map(value=>value-7)));
  result.raw_eigenvalues_ev=structuredClone(result.eigenvalues_ev);result.smoothed=true;
  result.eigenvalues_ev[1]=result.eigenvalues_ev[1].map(row=>row.map(value=>value+0.1));
  const before=JSON.stringify(result),output=compute(result,true,1);
  exactKnots(result,output,result.raw_eigenvalues_ev[1]);
  assert.equal(output.rawAvailable,true);assert.equal(JSON.stringify(result),before);
});
test('invalid spin selections fail explicitly and never silently return the first channel', () => {
  const result=fixture();
  for(const spin of [-1,1,0.5,'0',null]){
    const output=compute(result,true,spin);
    assert.equal(output.reason,'invalid_spin_channel');assert.deepEqual(output.values,[]);
  }
});
test('default showcase remains byte-identical and every plotted original knot is exact', () => {
  const showcase = JSON.parse(fs.readFileSync(path.join(root, 'examples/GeSi.showcase.json'), 'utf8'));
  const result = showcase.events.find(event => event.result?.eigenvalues_ev).result;
  const before = JSON.stringify(result), output = compute(result, true);
  exactKnots(result, output); assert.equal(JSON.stringify(result), before); assert.ok(output.generated_samples > 0);
});
console.log(`${tests} exact-knot band interpolation tests passed.`);
