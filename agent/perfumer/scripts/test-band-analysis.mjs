/** Band-group analysis and historical summaries; no inference or network calls. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {test} from 'node:test';
import {bandAnalysisForResult, bandAnalysisSummary} from '../src/band-summary.mjs';

const context = vm.createContext({window: {}});
vm.runInContext(fs.readFileSync(new URL('../web/band-display.js', import.meta.url), 'utf8'), context);
const assess = result => JSON.parse(JSON.stringify(context.window.PerfumerBandDisplay.assess(result)));
const result = () => ({convention: 'vb', eigenvalues_ev: [[
  [-5, -4, -3, -2, 0, -1, 1, 3, 2, 4, 5, 6],
  [-4, -3, -2, -1, 0, -.5, 2, 4, 3, 5, 6, 7]
]]});
const compare = source => {
  const a = bandAnalysisForResult(source), view = assess(source);
  assert.equal(a.nominal_indirect_gap_ev, view.nominalGap);
  assert.equal(a.band_gap_ev, view.bandGap ?? null);
  assert.equal(a.band_overlap_ev, view.bandOverlap ?? null);
  assert.equal(a.n_channels_crossing_model_zero, view.crossings);
  assert.equal(a.rank_order.adjacent_violation_count, view.violations);
  return a;
};

test('inverted columns retain a positive all-six gap and candidate eligibility', () => {
  const source = result(), before = JSON.stringify(source), a = compare(source);
  assert.equal(a.rank_order.adjacent_violation_count, 4);
  assert.equal(a.validity.status, 'predicted');
  assert.equal(a.band_gap_ev, 1); assert.equal(a.eligible_for_gap_target, true);
  assert.equal(a.rank_order.affects_band_group_analysis, false);
  assert.equal(a.is_metallic_by_prediction, null);
  assert.equal(bandAnalysisSummary(source, 'zh'), '预测带隙 1 eV。');
  assert.equal(JSON.stringify(source), before);
});

test('group overlap replaces an old fixed-column gap without modifying history', () => {
  const source = result(); source.eigenvalues_ev[0][1][4] = 1.25;
  source.analysis = {band_gap_ev: 1.5, is_metallic_by_prediction: false};
  const before = JSON.stringify(source), a = compare(source);
  assert.equal(a.nominal_indirect_gap_ev, -.25);
  assert.equal(a.band_gap_ev, null); assert.equal(a.band_overlap_ev, .25);
  assert.equal(a.eligible_for_gap_target, false); assert.equal(a.is_metallic_by_prediction, null);
  assert.equal(bandAnalysisSummary(source), 'Predicted band-group overlap: 0.25 eV.');
  assert.equal(JSON.stringify(source), before);
});

test('old v2 rank-inconsistent analysis is normalized with or without arrays', () => {
  const analysis = {schema_version: 'perfumer-band-analysis-v2', band_gap_ev: null,
    nominal_indirect_gap_ev: 1, validity: {status: 'rank_inconsistent'}, rank_order: {observed_consistent: false}};
  for (const source of [{analysis}, {...result(), analysis}]) {
    const before = JSON.stringify(source), a = bandAnalysisForResult(source);
    assert.equal(a.band_gap_ev, 1); assert.equal(a.eligible_for_gap_target, true);
    assert.equal(bandAnalysisSummary(source), 'Predicted band gap: 1 eV.');
    assert.equal(JSON.stringify(source), before);
  }
});

test('all supplied spins determine aggregate extrema while retaining per-spin gaps', () => {
  const source = result(); source.eigenvalues_ev.push(source.eigenvalues_ev[0].map(row => row.map(value => value + 2)));
  const a = compare(source);
  assert.equal(a.nominal_indirect_gap_ev, -1);
  assert.deepEqual(a.spin_channels.map(channel => channel.band_gap_ev), [1, 1]);
});

test('fermi convention reports crossings even with rank inversions and never a VB gap', () => {
  const source = result(); source.convention = 'fermi';
  source.eigenvalues_ev[0][1][5] = .5;
  source.analysis = {band_gap_ev: 99, is_metallic_by_prediction: true};
  const a = compare(source);
  assert.equal(a.band_gap_ev, null); assert.equal(a.is_metallic_by_prediction, null);
  assert.equal(a.n_channels_crossing_model_zero, 2);
  assert.match(bandAnalysisSummary(source), /^2 predicted channels cross the model reference zero\.$/);
});

test('vbm historical alias is compatible and near-zero separation keeps its sign', () => {
  for (const gap of [-5e-7, 0, 5e-7]) {
    const source = result(); source.convention = 'vbm'; source.eigenvalues_ev[0][0][6] = gap;
    const a = compare(source);
    assert.equal(a.nominal_indirect_gap_ev, gap); assert.equal(a.band_gap_ev, null);
    assert.equal(a.classification, 'predicted_near_zero');
    assert(bandAnalysisSummary(source).includes(String(gap)));
  }
});

test('raw samples take priority and legacy smoothing without raw uses saved analysis', () => {
  const source = result(); source.smoothed = true;
  source.analysis = {band_gap_ev: .125};
  assert.equal(bandAnalysisForResult(source).analysis_source, 'saved_analysis');
  assert.equal(assess(source).bandGap, .125);
  assert.equal(bandAnalysisSummary(source), 'Saved result: Predicted band gap: 0.125 eV.');
  source.raw_eigenvalues_ev = structuredClone(source.eigenvalues_ev);
  source.eigenvalues_ev[0][0][6] = 999;
  const before = JSON.stringify(source);
  assert.equal(compare(source).band_gap_ev, 1);
  assert.equal(JSON.stringify(source), before);
});

test('saved Fermi results never inherit historical gap-zero or metallicity assertions', () => {
  const analysis = {band_gap_ev: 0, nominal_indirect_gap_ev: .2, is_metallic_by_prediction: true,
    n_channels_crossing_model_zero: 2};
  for (const source of [{convention: 'fermi', analysis}, {...result(), convention: 'fermi', smoothed: true, analysis}]) {
    const before = JSON.stringify(source), a = bandAnalysisForResult(source), view = assess(source);
    assert.equal(a.band_gap_ev, null); assert.equal(a.is_metallic_by_prediction, null);
    assert.equal(a.nominal_indirect_gap_ev, undefined); assert.equal(view.bandGap, undefined);
    assert.equal(a.n_channels_crossing_model_zero, 2); assert.equal(view.crossings, 2);
    assert.match(bandAnalysisSummary(source), /2 predicted channels cross the model reference zero/);
    assert(!bandAnalysisSummary(source).includes('gap'));
    assert.equal(JSON.stringify(source), before);
  }
  const unknown = {convention: 'unknown', analysis};
  assert.equal(bandAnalysisForResult(unknown).validity.status, 'unavailable');
  assert.equal(assess(unknown).status, 'unavailable');
});

test('malformed samples and unknown conventions do not revive stale gap numbers', () => {
  for (const source of [
    {convention: 'vb', eigenvalues_ev: [[]], analysis: {band_gap_ev: 99}},
    {convention: 'vb', eigenvalues_ev: [[[NaN]]], analysis: {band_gap_ev: 99}},
    {...result(), convention: 'unknown'},
    {...result(), eigenvalues_ev: [...result().eigenvalues_ev, []]},
  ]) {
    assert.equal(bandAnalysisForResult(source).validity.status, 'unavailable');
    assert.equal(assess(source).status, 'unavailable');
    assert.equal(bandAnalysisSummary(source), 'Band prediction complete.');
  }
});

test('agent delegates routine v2 selection while saved v1 summaries retain their semantics', () => {
  const prompt = fs.readFileSync(new URL('../src/agent.mjs', import.meta.url), 'utf8');
  assert(!prompt.includes('inconsistent ordering makes the gap indeterminate'));
  assert.match(prompt,/ordinary material-to-band-plot request, omit requested_band_indices and convention/);
  assert.match(prompt,/Automatic selection is not independent occupation evidence/);
  assert.match(prompt,/distinguish recorded training inputs from estimates/);
  assert.doesNotMatch(prompt,/Ask for the missing window\/reference|Require a window\/reference for screening|Require explicit convention and fixed ranks/);
  assert(prompt.includes('Hermitian eigenvalues are ordered by construction'));
  assert(prompt.includes('A normal successful answer states what Perfumer-band model produced'));
  assert(prompt.includes('Keep protocol assumptions, validity and provenance in expandable details'));
  assert.doesNotMatch(prompt,/Distinguish QE-relaxed geometry from ML-predicted bands; the bands are not QE\/DFT bands/);
  for (const language of ['en', 'zh']) for (const source of [result(), {analysis: {nominal_indirect_gap_ev: -.4}}])
    assert(!/inconsistent|indeterminate|unverified|冲突|无法确定|未验证/.test(bandAnalysisSummary(source, language)));
});

test('fixed-rank windows never become occupied-band gaps during summaries or per-spin recomputation', () => {
  const source={...result(),band_axis_semantics:'fixed_global_energy_rank',energy_reference:'shared_vbm_zero',
    requested_band_indices:[Array.from({length:12},(_,i)=>i+7)]};
  const analysis=bandAnalysisForResult(source);
  assert.equal(analysis.band_gap_ev,null);
  assert.equal(analysis.eligible_for_gap_target,false);
  assert.equal(analysis.classification,'requested_group_separation');
  assert.equal(analysis.rank_order.architecturally_enforced,true);
  assert.match(bandAnalysisSummary(source),/Model band separation/);
  assert.match(bandAnalysisSummary(analysis),/Model band separation/);
  assert.match(bandAnalysisSummary(source,'zh'),/模型能带间隔/);
  assert.doesNotMatch(bandAnalysisSummary(source),/not verified|unverified|physical gap|SOC|DFT/);
  const both=bandAnalysisForResult({...source,eigenvalues_ev:[source.eigenvalues_ev[0],source.eigenvalues_ev[0]],
    requested_band_indices:[source.requested_band_indices[0],source.requested_band_indices[0]]});
  assert(both.spin_channels.every(channel=>channel.band_gap_ev===null&&!channel.eligible_for_gap_target));
});
