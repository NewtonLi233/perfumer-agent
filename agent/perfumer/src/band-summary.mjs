/** Band-gap analysis and its plain-language summary, shared with the workspace
 * through web/band-analysis.js (the same rules as python/band_analysis.py). */
import fs from 'node:fs';
import vm from 'node:vm';

// The workspace loads web/band-analysis.js as a classic script; this package is
// ESM, so evaluate the same file with a CommonJS-style module object.
const sandbox = {module: {exports: {}}};
vm.runInNewContext(fs.readFileSync(new URL('../web/band-analysis.js', import.meta.url), 'utf8'), sandbox,
  {filename: 'web/band-analysis.js'});
const shared = sandbox.module.exports;
const local = fn => (...args) => structuredClone(fn(...args));
const core = {...shared, analyse: local(shared.analyse), fromResult: local(shared.fromResult),
  fromSaved: local(shared.fromSaved), facts: local(shared.facts)};
export const analyseBands = core.analyse;

/** Analysis recomputed from a result's sampled energies, or its saved analysis. */
export function bandAnalysisForResult(result = {}) {
  return core.fromResult(result);
}

/** Gap, gap type, band-edge bands and positions in one or two sentences. */
export function bandAnalysisSummary(value = {}, language = 'en') {
  const isResult = ['analysis', 'eigenvalues_ev', 'raw_eigenvalues_ev', 'convention'].some(key => key in value);
  const analysis = isResult ? core.fromResult(value) : core.fromSaved(value, value.convention);
  return core.summary(analysis, language);
}

export const bandFacts = (analysis, language = 'en') => core.facts(analysis, language);

const rounded = value => typeof value === 'number' ? Number(value.toFixed(4)) : value;
const place = at => at && Object.fromEntries(Object.entries(at).filter(([key]) => !['k_index', 'energy_ev'].includes(key))
  .map(([key, value]) => [key, Array.isArray(value) ? value.map(rounded) : rounded(value)]));

/** High-symmetry path as written in band plots, e.g. Γ–X–W–K–Γ–L–U–W–L–K|U–X. */
export function bandPathText(result = {}) {
  const stops = Object.entries(result.highsym_labels || {}).flatMap(([name, indices]) =>
    (Array.isArray(indices) ? indices : [indices]).filter(Number.isInteger).map(index => ({index, name: name === 'G' || name === 'Gamma' ? 'Γ' : name})))
    .sort((a, b) => a.index - b.index);
  const breaks = new Set(Array.isArray(result.segment_breaks) ? result.segment_breaks : []);
  let text = '';
  stops.forEach((stop, i) => { if (i) text += breaks.has(stop.index) ? '|' : '–'; text += stop.name; });
  return text.replace(/(\S+)\|\1/g, '$1');
}

/** What the language model reads after a band prediction: the result in words plus its key numbers. */
export function bandToolText(result = {}, label = 'Perfumer-band model') {
  const analysis = core.fromResult(result), structure = result.input_structure || {};
  const atoms = Array.isArray(structure.sites) ? structure.sites.length : null;
  const path = bandPathText(result), points = Array.isArray(result.kpath_x) ? result.kpath_x.length : null;
  const key = {band_gap_ev: rounded(analysis.band_gap_ev), gap_type: analysis.gap_type, electronic_character: analysis.electronic_character,
    vbm: analysis.vbm ? {band: analysis.vbm.band, ...place(analysis.vbm)} : undefined,
    cbm: analysis.cbm ? {band: analysis.cbm.band, ...place(analysis.cbm)} : undefined,
    direct_gap_ev: rounded(analysis.direct_gap_ev), direct_gap_at: place(analysis.direct_gap_at),
    band_overlap_ev: analysis.band_overlap_ev ? rounded(analysis.band_overlap_ev) : undefined,
    bands_crossing_fermi: analysis.bands_crossing_fermi?.length ? analysis.bands_crossing_fermi : undefined,
    gap_wavelength_nm: analysis.absorption_edge_nm ? Math.round(analysis.absorption_edge_nm) : undefined,
    direct_gap_wavelength_nm: analysis.direct_absorption_edge_nm && analysis.gap_type === 'indirect' ? Math.round(analysis.direct_absorption_edge_nm) : undefined,
    occupied_bands: analysis.occupied_bands, spin_channels: analysis.n_spin,
    most_dispersive_band: analysis.most_dispersive_band, most_dispersive_width_ev: rounded(analysis.most_dispersive_width_ev)};
  const material = [structure.reduced_formula || structure.formula, atoms ? `${atoms} atoms` : null, result.geometry_source].filter(Boolean).join(', ');
  const userPath = result.calculation_parameters?.kpath_source === 'path given by the user';
  return `${label}${material ? ` for ${material}` : ''}. ${core.summary(analysis, 'en')} ` +
    `Energy zero: ${analysis.energy_reference === 'fermi_level' ? 'Fermi level' : 'valence band maximum'}. ` +
    (path ? `Path${userPath ? ' (as given by the user)' : ''}: ${path}${points ? ` (${points} k points)` : ''}. ` : '') +
    (result.geometry_note ? result.geometry_note + ' ' : '') +
    `Key values: ${JSON.stringify(key)}. The band plot is shown in Results.`;
}
export const describeBandLocation = (at, language = 'en') => core.describeLocation(at, language === 'zh');
