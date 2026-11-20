/** Band-gap analysis, summaries and the assistant-facing band text; no inference or network calls. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {test} from 'node:test';
import {bandAnalysisForResult, bandAnalysisSummary, bandToolText, bandPathText} from '../src/band-summary.mjs';

// The workspace loads the same file as a classic script.
const context = vm.createContext({window: {}});
vm.runInContext(fs.readFileSync(new URL('../web/band-analysis.js', import.meta.url), 'utf8'), context);
const browser = context.window.PerfumerBandAnalysis;

/** Five k points G-X-L; VBM at G (band 12), CBM halfway between X and L (band 13). */
function pathBands() {
  return [[[0, 2.0], [-.4, 1.6], [-.5, 1.3], [-.6, 1.0], [-.3, 1.4]].map(([top, bottom]) =>
    [top - 5, top - 4, top - 3, top - 2, top - 1, top, bottom, bottom + 1, bottom + 2, bottom + 3, bottom + 4, bottom + 5])];
}
const result = (extra = {}) => ({convention: 'vb', eigenvalues_ev: pathBands(), requested_band_indices: [Array.from({length: 12}, (_, i) => i + 7)],
  highsym_labels: {G: [0], X: [2], L: [4]}, kpath_x: [0, .5, 1, 1.5, 2], segment_breaks: [],
  kpoints_frac: [[0, 0, 0], [.25, 0, .25], [.5, 0, .5], [.5, .25, .5], [.5, .5, .5]], ...extra});

test('an indirect gap names its bands, k points and the smallest direct gap', () => {
  const source = result(), before = JSON.stringify(source), a = bandAnalysisForResult(source);
  assert.equal(a.schema_version, 'perfumer-band-analysis-v4');
  assert(Math.abs(a.band_gap_ev - 1) < 1e-12); assert.equal(a.gap_type, 'indirect');
  assert.equal(a.vbm.band, 12); assert.equal(a.vbm.point, 'Γ');
  assert.equal(a.cbm.band, 13); assert.deepEqual(a.cbm.between, ['X', 'L']); assert.equal(a.cbm.fraction, .5);
  assert(Math.abs(a.direct_gap_ev - 1.6) < 1e-12); assert.equal(a.direct_gap_at.k_index, 3);
  assert.equal(a.electronic_character, 'semiconductor'); assert.equal(a.eligible_for_gap_target, true);
  assert.equal(bandAnalysisSummary(source, 'zh'), '带隙 1.000 eV，间接带隙（半导体）。价带顶：第 12 条带，Γ 点；导带底：第 13 条带，X–L 之间（自 X 起 50%）。最小直接带隙 1.600 eV，位于 X–L 之间（自 X 起 50%）（第 12→13 条带）。');
  assert.match(bandAnalysisSummary(source), /^Band gap 1\.000 eV, indirect \(semiconductor\)\. Valence band maximum: band 12, Γ; conduction band minimum: band 13, between X and L \(50% of the way from X\)\./);
  assert.equal(JSON.stringify(source), before);
});

test('browser and service share one implementation', () => {
  assert(browser, 'web/band-analysis.js defines PerfumerBandAnalysis as a classic script');
  const source = result();
  assert.deepEqual(JSON.parse(JSON.stringify(browser.fromResult(source))), JSON.parse(JSON.stringify(bandAnalysisForResult(source))));
  assert.equal(browser.summary(browser.fromResult(source), 'en'), bandAnalysisSummary(source));
});

test('direct gaps, overlap and spin channels', () => {
  const direct = result(); direct.eigenvalues_ev[0][0][6] = .5;
  const d = bandAnalysisForResult(direct);
  assert.equal(d.gap_type, 'direct'); assert.equal(d.cbm.point, 'Γ'); assert.equal(d.electronic_character, 'semiconductor');
  const overlap = result(); overlap.eigenvalues_ev[0][3][6] = -.2;
  const o = bandAnalysisForResult(overlap);
  assert.equal(o.band_gap_ev, 0); assert(Math.abs(o.band_overlap_ev - .2) < 1e-12);
  assert.equal(o.is_metallic_by_prediction, true); assert.equal(o.gap_type, null);
  assert.match(bandAnalysisSummary(overlap), /overlap by 0\.200 eV: no band gap \(semimetal or metal\)/);
  const spins = result({eigenvalues_ev: [pathBands()[0], pathBands()[0].map(row => row.map(value => value + .5))],
    requested_band_indices: [Array.from({length: 12}, (_, i) => i + 7), Array.from({length: 12}, (_, i) => i + 7)]});
  const s = bandAnalysisForResult(spins);
  assert(Math.abs(s.band_gap_ev - .5) < 1e-12); assert.deepEqual([s.vbm.spin, s.cbm.spin], [1, 0]);
  assert.deepEqual(s.spin_channels.map(channel => Number(channel.band_gap_ev.toFixed(6))), [1, 1]);
  assert.match(bandAnalysisSummary(spins, 'zh'), /自旋向下/);
});

test('fermi windows list the bands crossing the Fermi level', () => {
  const metal = result({convention: 'fermi'});
  metal.eigenvalues_ev = [metal.eigenvalues_ev[0].map(row => row.map((value, column) => value - .1 - (column === 6 ? 1.8 : 0)))];
  const m = bandAnalysisForResult(metal);
  assert.deepEqual(m.bands_crossing_fermi, [13]); assert.equal(m.electronic_character, 'metal');
  assert.equal(bandAnalysisSummary(metal), 'Metal: band 13 crosses the Fermi level.');
  assert.equal(bandAnalysisSummary(metal, 'zh'), '金属：第 13 条带穿过费米能级。');
});

test('saved analyses without sampled energies keep their numbers', () => {
  const legacy = {convention: 'vb', smoothed: true, eigenvalues_ev: pathBands(), analysis: {nominal_indirect_gap_ev: .7}};
  const a = bandAnalysisForResult(legacy);
  assert.equal(a.analysis_source, 'saved_analysis'); assert.equal(a.band_gap_ev, .7); assert.equal(a.electronic_character, 'semiconductor');
  assert.equal(bandAnalysisSummary({analysis: {nominal_indirect_gap_ev: -.4}, convention: 'vb'}), 'Valence and conduction bands overlap by 0.400 eV: no band gap (semimetal or metal).');
  const fermi = bandAnalysisForResult({convention: 'fermi', analysis: {n_channels_crossing_model_zero: 2}});
  assert.equal(fermi.electronic_character, 'metal');
});

test('malformed samples and unknown conventions do not invent numbers', () => {
  for (const source of [
    {convention: 'vb', eigenvalues_ev: [[]], analysis: {band_gap_ev: 99}},
    {convention: 'vb', eigenvalues_ev: [[[NaN]]], analysis: {band_gap_ev: 99}},
    result({convention: 'unknown'}),
  ]) {
    assert.equal(bandAnalysisForResult(source).analysis_source, 'unavailable');
    assert.equal(bandAnalysisSummary(source), 'Band prediction complete.');
  }
});

test('raw samples take priority over display values', () => {
  const source = result(); source.raw_eigenvalues_ev = structuredClone(source.eigenvalues_ev);
  source.eigenvalues_ev[0][0][6] = 999;
  assert(Math.abs(bandAnalysisForResult(source).band_gap_ev - 1) < 1e-12);
});

test('the assistant reads one summary with the key numbers and no caveats', () => {
  const text = bandToolText(result({input_structure: {formula: 'GaAs', sites: [{}, {}]}, geometry_source: 'unrelaxed input'}));
  assert.match(text, /^Perfumer-band model for GaAs, 2 atoms, unrelaxed input\. Band gap 1\.000 eV, indirect/);
  assert.match(text, /Path: Γ–X–L \(5 k points\)/);
  const key = JSON.parse(text.match(/Key values: (\{.*\})\. The band plot/)[1]);
  assert.equal(key.vbm.band, 12); assert.equal(key.cbm.band, 13); assert.equal(key.gap_type, 'indirect');
  assert.equal(key.gap_wavelength_nm, 1240);
  assert.doesNotMatch(text, /not verified|unverified|not independent|does not establish|physical gap|eligible/i);
  assert.equal(bandPathText({highsym_labels: {G: [0, 9], X: [3], U: [6], K: [5]}, segment_breaks: [6]}), 'Γ–X–K|U–Γ');
});

test('the system prompt asks for the gap, its type, the band edges and properties', () => {
  const source = fs.readFileSync(new URL('../src/agent.mjs', import.meta.url), 'utf8');
  const prompt = source.slice(source.indexOf('const SYSTEM_PROMPT'), source.indexOf('export function createPerfumerAgent'));
  for (const phrase of ['Band gap in eV and whether it is direct or indirect', 'Valence band maximum and conduction band minimum',
    'Possible properties', 'BAND_CELL_TOO_SMALL', 'call predict_band_structure with structure_spec only', 'Leave convention and n_spin unset',
    'pass their text unchanged as kpath', 'build_heterostructure', 'make_supercell'])
    assert(prompt.includes(phrase), phrase);
  assert.doesNotMatch(prompt, /not independent occupation evidence|model band separation|defensive paragraphs|does not verify/i);
  assert((prompt.match(/\b(not|never|no)\b/gi) || []).length <= 6);
});
