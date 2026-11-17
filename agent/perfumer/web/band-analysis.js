/* Band-gap analysis shared by the workspace and the local service.
 * Mirrors python/band_analysis.py: the vb window holds six occupied and six
 * empty bands (energy zero at the valence band maximum); a fermi window is split
 * at the Fermi level. Band numbers are the window's global band indices, and
 * locations are named on the sampled path. Loaded as a browser script
 * (window.PerfumerBandAnalysis); the local service evaluates this same file with
 * node:vm (src/band-summary.mjs), because the package is an ES module.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PerfumerBandAnalysis = api;
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const SCHEMA = 'perfumer-band-analysis-v4';
  const ZERO_EV = 1e-6, DIRECT_EV = 1e-3, TIE_EV = 1e-4, HC_EV_NM = 1239.84198;
  const finite = value => typeof value === 'number' && Number.isFinite(value);
  const round = (value, digits) => { const f = 10 ** digits; return Math.round(value * f) / f; };

  function gapClass(gap) {
    if (!finite(gap)) return null;
    if (gap <= ZERO_EV) return 'semimetal_or_metal';
    if (gap < .5) return 'narrow_gap_semiconductor';
    if (gap < 3) return 'semiconductor';
    if (gap < 5) return 'wide_gap_semiconductor';
    return 'insulator';
  }
  const pointName = name => ['G', 'Gamma', 'GAMMA', '\\Gamma'].includes(String(name)) ? 'Γ' : String(name);

  function pathInfo(count, kpath = {}) {
    const labels = new Map();
    for (const [name, indices] of Object.entries(kpath.labels || {}))
      for (const i of Array.isArray(indices) ? indices : [indices])
        if (Number.isInteger(i) && i >= 0 && i < count && !labels.has(i)) labels.set(i, pointName(name));
    const x = Array.isArray(kpath.x) && kpath.x.length === count && kpath.x.every(Number.isFinite)
      ? kpath.x.map(Number) : Array.from({length: count}, (_, i) => i);
    const starts = [...new Set([0, ...(Array.isArray(kpath.breaks) ? kpath.breaks : [])
      .filter(b => Number.isInteger(b) && b > 0 && b < count)])].sort((a, b) => a - b);
    const q = Array.isArray(kpath.kpoints) && kpath.kpoints.length === count
      && kpath.kpoints.every(row => Array.isArray(row) && row.length === 3 && row.every(Number.isFinite)) ? kpath.kpoints : null;
    function where(i) {
      const out = {k_index: i};
      if (q) out.k_fractional = q[i].map(value => round(Number(value), 6));
      if (labels.has(i)) { out.point = labels.get(i); return out; }
      const start = Math.max(...starts.filter(s => s <= i)), later = starts.filter(s => s > i);
      const end = later.length ? later[0] - 1 : count - 1;
      const before = [...labels.keys()].filter(j => j >= start && j < i), after = [...labels.keys()].filter(j => j > i && j <= end);
      if (before.length && after.length) {
        const a = Math.max(...before), b = Math.min(...after), span = x[b] - x[a];
        out.between = [labels.get(a), labels.get(b)];
        out.fraction = span > 0 ? round((x[i] - x[a]) / span, 3) : null;
      }
      return out;
    }
    function points(indices) {
      const names = [];
      for (const i of indices) { const name = labels.get(i); if (name && !names.includes(name)) names.push(name); }
      return names;
    }
    return {where, points};
  }

  const bandNumber = (ranks, spin, column) => ranks ? ranks[spin][column] : column + 1;

  /* `splits` is one number, or one per spin channel when the channels hold different numbers of occupied
     bands: the gap is then the lowest empty level of either channel minus the highest occupied level of either. */
  function gapped(p, splits, ranks, path) {
    splits = Array.isArray(splits) ? splits : p.map(() => splits);
    let vbm = -Infinity, cbm = Infinity, sv = 0, kv = 0, cv = 0, sc = 0, kc = 0, cc = 0;
    p.forEach((rows, s) => rows.forEach((row, k) => {
      for (let c = 0; c < splits[s]; c++) if (row[c] > vbm) { vbm = row[c]; sv = s; kv = k; cv = c; }
      for (let c = splits[s]; c < 12; c++) if (row[c] < cbm) { cbm = row[c]; sc = s; kc = k; cc = c; }
    }));
    const topOf = s => row => Math.max(...row.slice(0, splits[s])), bottomOf = s => row => Math.min(...row.slice(splits[s]));
    const ties = (rows, test) => rows.map((row, k) => test(row) ? k : -1).filter(k => k >= 0);
    const edge = (spin, column, k, value, tied) => ({energy_ev: value, band: bandNumber(ranks, spin, column), spin,
      ...path.where(k), ...(tied.length > 1 ? {also_at: tied} : {})});
    const gap = cbm - vbm;
    const out = {vbm_ev: vbm, cbm_ev: cbm, band_edge_separation_ev: gap, occupied_bands: bandNumber(ranks, sv, splits[sv] - 1),
      vbm: edge(sv, cv, kv, vbm, path.points(ties(p[sv], row => topOf(sv)(row) >= vbm - TIE_EV))),
      cbm: edge(sc, cc, kc, cbm, path.points(ties(p[sc], row => bottomOf(sc)(row) <= cbm + TIE_EV)))};
    if (new Set(splits).size > 1) out.occupied_bands_by_spin = splits.map((n, s) => bandNumber(ranks, s, n - 1));
    if (gap > ZERO_EV) Object.assign(out, {band_gap_ev: gap, band_overlap_ev: null, is_metallic_by_prediction: false, absorption_edge_nm: HC_EV_NM / gap});
    else Object.assign(out, {band_gap_ev: 0, band_overlap_ev: Math.max(0, -gap), is_metallic_by_prediction: true, absorption_edge_nm: null});
    out.electronic_character = gapClass(gap);
    let direct = Infinity, sd = 0, kd = 0;
    p.forEach((rows, s) => rows.forEach((row, k) => { const value = bottomOf(s)(row) - topOf(s)(row); if (value < direct) { direct = value; sd = s; kd = k; } }));
    const row = p[sd][kd], split = splits[sd];
    let vc = 0, ec = split;
    for (let c = 1; c < split; c++) if (row[c] > row[vc]) vc = c;
    for (let c = split + 1; c < 12; c++) if (row[c] < row[ec]) ec = c;
    out.direct_gap_ev = direct;
    out.direct_gap_at = {...path.where(kd), spin: sd, valence_band: bandNumber(ranks, sd, vc), conduction_band: bandNumber(ranks, sd, ec)};
    out.direct_absorption_edge_nm = direct > ZERO_EV ? HC_EV_NM / direct : null;
    out.gap_type = gap <= ZERO_EV ? null : direct - gap <= DIRECT_EV ? 'direct' : 'indirect';
    return out;
  }

  /** p: [spin][k][12] energies; ranks: [spin][12] global band numbers or null. */
  function analyse(p, convention, ranks = null, kpath = {}) {
    const width = p[0][0].length, dispersion = p.map(rows => Array.from({length: width},
      (_, c) => Math.max(...rows.map(row => row[c])) - Math.min(...rows.map(row => row[c]))));
    let ms = 0, mc = 0;
    dispersion.forEach((spans, s) => spans.forEach((span, c) => { if (span > dispersion[ms][mc]) { ms = s; mc = c; } }));
    const path = pathInfo(p[0].length, kpath);
    const out = {schema_version: SCHEMA, convention, energy_reference: convention === 'vb' ? 'valence_band_maximum' : 'fermi_level',
      n_spin: p.length, band_numbers: ranks ? ranks[0].slice() : Array.from({length: 12}, (_, i) => i + 1),
      band_gap_ev: null, band_overlap_ev: null, gap_type: null, is_metallic_by_prediction: null, electronic_character: null,
      most_dispersive_band: bandNumber(ranks, ms, mc), most_dispersive_spin: ms, most_dispersive_width_ev: dispersion[ms][mc],
      band_dispersion_ev: dispersion[ms]};
    if (convention === 'vb') Object.assign(out, gapped(p, 6, ranks, path));
    else {
      const crossing = [...new Set(p.flatMap((rows, s) => Array.from({length: 12}, (_, b) => b)
        .filter(b => Math.min(...rows.map(row => row[b])) <= 0 && Math.max(...rows.map(row => row[b])) >= 0)
        .map(b => bandNumber(ranks, s, b))))].sort((a, b) => a - b);
      out.bands_crossing_fermi = crossing;
      if (crossing.length) Object.assign(out, {band_gap_ev: 0, is_metallic_by_prediction: true, electronic_character: 'metal'});
      else {
        const below = p.map(rows => Array.from({length: 12}, (_, b) => b).filter(b => Math.max(...rows.map(row => row[b])) < 0).length);
        if (below.every(count => count > 0 && count < 12)) Object.assign(out, gapped(p, below, ranks, path));
      }
    }
    out.eligible_for_gap_target = finite(out.band_gap_ev);
    out.eligible_for_metallicity_target = typeof out.is_metallic_by_prediction === 'boolean';
    if (p.length > 1) out.spin_channels = p.map((rows, s) => analyse([rows], convention, ranks ? [ranks[s]] : null, kpath));
    return out;
  }

  const validChannels = channels => Array.isArray(channels) && [1, 2].includes(channels.length)
    && channels.every(rows => Array.isArray(rows) && rows.length > 0 && rows.length === channels[0].length
      && rows.every(row => Array.isArray(row) && row.length === 12 && row.every(finite)));

  /** Analysis saved before this schema, when no sampled energies are available. */
  function fromSaved(saved = {}, convention) {
    if (saved.schema_version === SCHEMA) return {...saved};
    const out = {schema_version: SCHEMA, convention, band_gap_ev: null, band_overlap_ev: null, gap_type: null,
      is_metallic_by_prediction: null, electronic_character: null};
    const separation = finite(saved.nominal_indirect_gap_ev) ? saved.nominal_indirect_gap_ev : finite(saved.band_gap_ev) ? saved.band_gap_ev : null;
    if (convention !== 'fermi' && separation !== null)
      Object.assign(out, {band_gap_ev: Math.max(0, separation), band_overlap_ev: separation < 0 ? -separation : null,
        is_metallic_by_prediction: separation <= ZERO_EV, electronic_character: gapClass(separation),
        vbm_ev: finite(saved.nominal_vbm_ev) ? saved.nominal_vbm_ev : undefined, cbm_ev: finite(saved.nominal_cbm_ev) ? saved.nominal_cbm_ev : undefined});
    if ((convention === 'fermi' || (convention === undefined && separation === null)) && finite(saved.n_channels_crossing_model_zero) && saved.n_channels_crossing_model_zero > 0)
      Object.assign(out, {band_gap_ev: 0, is_metallic_by_prediction: true, electronic_character: 'metal',
        bands_crossing_fermi: Array.isArray(saved.bands_crossing_model_zero) ? saved.bands_crossing_model_zero : undefined});
    out.eligible_for_gap_target = finite(out.band_gap_ev);
    out.eligible_for_metallicity_target = typeof out.is_metallic_by_prediction === 'boolean';
    return out;
  }

  /** Analysis for a saved or new band result, recomputed from its sampled energies. */
  function fromResult(result = {}) {
    const convention = result.convention === 'vbm' ? 'vb' : result.convention;
    const raw = validChannels(result.raw_eigenvalues_ev) ? result.raw_eigenvalues_ev : null;
    const source = raw || result.eigenvalues_ev;
    if ((result.smoothed === true && !raw) || source === undefined)
      return {...fromSaved(result.analysis || {}, convention), analysis_source: 'saved_analysis'};
    if (!validChannels(source) || !['vb', 'fermi'].includes(convention)) return {analysis_source: 'unavailable'};
    const ranks = Array.isArray(result.requested_band_indices) && result.requested_band_indices.length === source.length
      && result.requested_band_indices.every(row => Array.isArray(row) && row.length === 12 && row.every(Number.isSafeInteger))
      ? result.requested_band_indices : null;
    return {...analyse(source, convention, ranks, {labels: result.highsym_labels, x: result.kpath_x,
      breaks: result.segment_breaks, kpoints: result.kpoints_frac}), analysis_source: 'model_samples'};
  }

  const CHARACTER = {
    semimetal_or_metal: ['半金属或金属', 'semimetal or metal'], metal: ['金属', 'metal'],
    narrow_gap_semiconductor: ['窄带隙半导体', 'narrow-gap semiconductor'], semiconductor: ['半导体', 'semiconductor'],
    wide_gap_semiconductor: ['宽带隙半导体', 'wide-gap semiconductor'], insulator: ['绝缘体', 'insulator']};
  const character = (key, zh) => CHARACTER[key] ? CHARACTER[key][zh ? 0 : 1] : null;
  const ev = value => `${value.toFixed(3)} eV`;

  function describeLocation(at, zh) {
    if (!at) return null;
    if (at.point) return zh ? `${at.point} 点` : at.point;
    if (Array.isArray(at.between) && finite(at.fraction)) {
      const [a, b] = at.between, percent = Math.round(at.fraction * 100);
      return zh ? `${a}–${b} 之间（自 ${a} 起 ${percent}%）` : `between ${a} and ${b} (${percent}% of the way from ${a})`;
    }
    if (Array.isArray(at.k_fractional)) return `k = (${at.k_fractional.map(v => +v.toFixed(3)).join(', ')})`;
    return null;
  }
  function spinNote(edge, analysis, zh) {
    if (analysis.n_spin !== 2 || !edge || !Number.isInteger(edge.spin)) return '';
    return zh ? (edge.spin === 0 ? '，自旋向上' : '，自旋向下') : (edge.spin === 0 ? ', spin up' : ', spin down');
  }
  function bandEdge(edge, analysis, zh) {
    if (!edge) return null;
    const place = describeLocation(edge, zh);
    return zh ? `第 ${edge.band} 条带${place ? '，' + place : ''}${spinNote(edge, analysis, zh)}`
      : `band ${edge.band}${place ? ', ' + place : ''}${spinNote(edge, analysis, zh)}`;
  }

  /** One or two sentences: gap, type, band edges and the smallest direct gap. */
  function summary(analysis = {}, language = 'en') {
    const zh = language === 'zh';
    if (analysis.electronic_character === 'metal') {
      const bands = analysis.bands_crossing_fermi;
      return zh ? `金属${Array.isArray(bands) && bands.length ? `：第 ${bands.join('、')} 条带穿过费米能级` : ''}。`
        : `Metal${Array.isArray(bands) && bands.length ? `: band${bands.length > 1 ? 's' : ''} ${bands.join(', ')} cross${bands.length > 1 ? '' : 'es'} the Fermi level` : ''}.`;
    }
    if (finite(analysis.band_overlap_ev) && analysis.band_overlap_ev > 0 || analysis.electronic_character === 'semimetal_or_metal')
      return zh ? `价带与导带${finite(analysis.band_overlap_ev) && analysis.band_overlap_ev > 0 ? `重叠 ${ev(analysis.band_overlap_ev)}` : '相接'}，无带隙（半金属或金属）。`
        : `Valence and conduction bands ${finite(analysis.band_overlap_ev) && analysis.band_overlap_ev > 0 ? `overlap by ${ev(analysis.band_overlap_ev)}` : 'touch'}: no band gap (semimetal or metal).`;
    if (!finite(analysis.band_gap_ev)) return zh ? '能带预测已完成。' : 'Band prediction complete.';
    const type = analysis.gap_type === 'direct' ? (zh ? '直接带隙' : 'direct') : analysis.gap_type === 'indirect' ? (zh ? '间接带隙' : 'indirect') : null;
    const kind = character(analysis.electronic_character, zh);
    let text = zh ? `带隙 ${ev(analysis.band_gap_ev)}${type ? '，' + type : ''}${kind ? `（${kind}）` : ''}。`
      : `Band gap ${ev(analysis.band_gap_ev)}${type ? `, ${type}` : ''}${kind ? ` (${kind})` : ''}.`;
    const vbm = bandEdge(analysis.vbm, analysis, zh), cbm = bandEdge(analysis.cbm, analysis, zh);
    if (vbm && cbm) text += zh ? `价带顶：${vbm}；导带底：${cbm}。` : ` Valence band maximum: ${vbm}; conduction band minimum: ${cbm}.`;
    const at = analysis.direct_gap_at;
    if (analysis.gap_type === 'indirect' && finite(analysis.direct_gap_ev) && at) {
      const place = describeLocation(at, zh);
      text += zh ? `最小直接带隙 ${ev(analysis.direct_gap_ev)}${place ? '，位于 ' + place : ''}（第 ${at.valence_band}→${at.conduction_band} 条带）。`
        : ` Smallest direct gap ${ev(analysis.direct_gap_ev)}${place ? ' at ' + place : ''} (bands ${at.valence_band}→${at.conduction_band}).`;
    }
    return text;
  }

  /** The headline of a result: its main figure and the words that classify it, e.g.
   *  {value: '1.447 eV', tags: ['直接带隙', '半导体']}. Null when the analysis states neither a gap nor a metal. */
  function headline(analysis = {}, language = 'en') {
    const zh = language === 'zh';
    if (analysis.electronic_character === 'metal') {
      const bands = analysis.bands_crossing_fermi, some = Array.isArray(bands) && bands.length > 0;
      return {value: zh ? '金属' : 'Metal', tags: some ? [zh ? `第 ${bands.join('、')} 条带穿过费米能级`
        : `band${bands.length > 1 ? 's' : ''} ${bands.join(', ')} cross${bands.length > 1 ? '' : 'es'} the Fermi level`] : []};
    }
    if ((finite(analysis.band_overlap_ev) && analysis.band_overlap_ev > 0) || analysis.electronic_character === 'semimetal_or_metal')
      return {value: zh ? '无带隙' : 'No band gap', tags: [character('semimetal_or_metal', zh),
        finite(analysis.band_overlap_ev) && analysis.band_overlap_ev > 0 ? (zh ? '能带重叠 ' : 'bands overlap by ') + ev(analysis.band_overlap_ev) : null].filter(Boolean)};
    if (!finite(analysis.band_gap_ev)) return null;
    const type = analysis.gap_type === 'direct' ? (zh ? '直接带隙' : 'direct gap') : analysis.gap_type === 'indirect' ? (zh ? '间接带隙' : 'indirect gap') : null;
    return {value: ev(analysis.band_gap_ev), tags: [type, character(analysis.electronic_character, zh)].filter(Boolean)};
  }

  /** Label/value pairs for the Results key figures. With `beyondHeadline`, only those the headline does not state. */
  function facts(analysis = {}, language = 'en', {beyondHeadline = false} = {}) {
    const zh = language === 'zh', out = [];
    if (beyondHeadline && headline(analysis, language)) {
      if (analysis.electronic_character === 'metal' || !finite(analysis.band_gap_ev) || !(analysis.band_gap_ev > 0)) return out;
      const vbm = bandEdge(analysis.vbm, analysis, zh), cbm = bandEdge(analysis.cbm, analysis, zh);
      if (vbm) out.push([zh ? '价带顶' : 'VBM', vbm]);
      if (cbm) out.push([zh ? '导带底' : 'CBM', cbm]);
      if (analysis.gap_type === 'indirect' && finite(analysis.direct_gap_ev))
        out.push([zh ? '最小直接带隙' : 'Smallest direct gap', `${ev(analysis.direct_gap_ev)}${analysis.direct_gap_at ? ' · ' + describeLocation(analysis.direct_gap_at, zh) : ''}`]);
      if (finite(analysis.absorption_edge_nm)) out.push([zh ? '对应波长' : 'Gap wavelength', `${Math.round(analysis.absorption_edge_nm)} nm`]);
      return out;
    }
    if (analysis.electronic_character === 'metal') out.push([zh ? '电子性质' : 'Character', zh ? '金属' : 'Metal']);
    else if (finite(analysis.band_overlap_ev) && analysis.band_overlap_ev > 0)
      out.push([zh ? '能带重叠' : 'Band overlap', ev(analysis.band_overlap_ev)], [zh ? '电子性质' : 'Character', character('semimetal_or_metal', zh)]);
    else if (finite(analysis.band_gap_ev)) {
      out.push([zh ? '带隙' : 'Band gap', ev(analysis.band_gap_ev)]);
      if (analysis.gap_type) out.push([zh ? '类型' : 'Type', analysis.gap_type === 'direct' ? (zh ? '直接' : 'Direct') : (zh ? '间接' : 'Indirect')]);
      const vbm = bandEdge(analysis.vbm, analysis, zh), cbm = bandEdge(analysis.cbm, analysis, zh);
      if (vbm) out.push([zh ? '价带顶' : 'VBM', vbm]);
      if (cbm) out.push([zh ? '导带底' : 'CBM', cbm]);
      if (analysis.gap_type === 'indirect' && finite(analysis.direct_gap_ev))
        out.push([zh ? '最小直接带隙' : 'Smallest direct gap', `${ev(analysis.direct_gap_ev)}${analysis.direct_gap_at ? ' · ' + describeLocation(analysis.direct_gap_at, zh) : ''}`]);
      if (finite(analysis.absorption_edge_nm)) out.push([zh ? '对应波长' : 'Gap wavelength', `${Math.round(analysis.absorption_edge_nm)} nm`]);
      const kind = character(analysis.electronic_character, zh);
      if (kind) out.push([zh ? '电子性质' : 'Character', kind]);
    }
    return out;
  }

  return Object.freeze({SCHEMA, analyse, fromResult, fromSaved, summary, headline, facts, describeLocation, gapClass});
});
