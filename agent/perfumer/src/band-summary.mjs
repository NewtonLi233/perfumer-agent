/** Numerical summaries of the original model columns, including saved histories. */
const finite = value => typeof value === 'number' && Number.isFinite(value);
const tolerance = 1e-6;
const validChannels = channels => Array.isArray(channels) && [1, 2].includes(channels.length)
  && channels.every(rows => Array.isArray(rows) && rows.length > 0 && rows.length === channels[0].length
    && rows.every(row => Array.isArray(row) && row.length === 12 && row.every(finite)));

function groupMetrics(vbm, cbm) {
  const gap = cbm - vbm;
  return {nominal_vbm_ev: vbm, nominal_cbm_ev: cbm, nominal_indirect_gap_ev: gap,
    band_gap_ev: gap > tolerance ? gap : null, band_overlap_ev: gap < -tolerance ? -gap : null,
    classification: gap > tolerance ? 'predicted_positive_gap' : gap < -tolerance ? 'predicted_band_overlap' : 'predicted_near_zero',
    eligible_for_gap_target: gap > tolerance};
}

function normalizeSaved(saved = {}, convention) {
  if (convention !== undefined && !['vb', 'vbm', 'fermi'].includes(convention))
    return {validity: {status: 'unavailable', reasons: []}};
  const analysis = {...saved, is_metallic_by_prediction: null, eligible_for_metallicity_target: false};
  if (saved.rank_order?.intended === 'fixed_global_energy_rank' || saved.classification === 'requested_group_separation')
    return {...analysis, band_gap_ev:null, band_overlap_ev:null, eligible_for_gap_target:false,
      occupation_evidence:'caller_requested_window_only'};
  if (saved.rank_order) analysis.rank_order = {...saved.rank_order, role: 'diagnostic', affects_band_group_analysis: false};
  if (saved.validity?.status === 'rank_inconsistent') analysis.validity = {status: 'predicted', reasons: []};
  if (convention === 'fermi') {
    // Older Fermi results could store gap=0 and metallic=true alongside crossing
    // counts. Preserve the counts under their model-zero meaning, not a VB gap.
    for (const key of ['nominal_vbm_ev', 'nominal_cbm_ev', 'nominal_indirect_gap_ev', 'nominal_min_direct_gap_ev',
      'nominal_band_groups', 'vbm_ev', 'cbm_ev', 'diagnostics']) delete analysis[key];
    return {...analysis, band_gap_ev: null, band_overlap_ev: null, eligible_for_gap_target: false,
      classification: 'reference_zero_crossings'};
  }
  // v2 used all-six extrema but could suppress a positive gap solely because
  // one pair of independently regressed columns was inverted.
  if (finite(saved.nominal_indirect_gap_ev)) {
    Object.assign(analysis, groupMetrics(0, saved.nominal_indirect_gap_ev));
    analysis.nominal_vbm_ev = saved.nominal_vbm_ev;
    analysis.nominal_cbm_ev = saved.nominal_cbm_ev;
    analysis.validity = {status: 'predicted', reasons: []};
  }
  return analysis;
}

/** Return derived analysis without changing saved JSON or any sampled energy.
 * Already-smoothed historical arrays without raw values retain saved analysis.
 * Absent arrays permit saved-analysis fallback; malformed supplied arrays do not.
 */
export function bandAnalysisForResult(result = {}) {
  const saved = result.analysis || {};
  const raw = validChannels(result.raw_eigenvalues_ev) ? result.raw_eigenvalues_ev : null;
  const source = raw || result.eigenvalues_ev;
  if (result.smoothed === true && !raw)
    return {...normalizeSaved(saved, result.convention), analysis_source: 'saved_analysis'};
  if (source === undefined) return {...normalizeSaved(saved, result.convention), analysis_source: 'saved_analysis'};
  if (!validChannels(source)) return {validity: {status: 'unavailable', reasons: []}, analysis_source: 'unavailable'};
  const convention = result.convention === 'vbm' ? 'vb' : result.convention;
  if (!['vb', 'fermi'].includes(convention)) return {validity: {status: 'unavailable', reasons: []}, analysis_source: 'unavailable'};
  let vbm = -Infinity, cbm = Infinity, direct = Infinity, fixedVb = -Infinity, fixedCb = Infinity;
  let violations = 0, inversion = 0, absolute = 0, mostDispersive = -Infinity, mostBand = 0, mostSpin = 0;
  const crossing = [], dispersion = [];
  source.forEach((rows, spin) => {
    const low = Array(12).fill(Infinity), high = Array(12).fill(-Infinity);
    for (const row of rows) {
      for (let band = 0; band < 12; band++) {
        low[band] = Math.min(low[band], row[band]); high[band] = Math.max(high[band], row[band]);
        absolute += Math.abs(row[band]);
        if (band < 11) {
          const delta = row[band + 1] - row[band];
          if (delta < -tolerance) violations++;
          inversion = Math.max(inversion, -delta);
        }
      }
      const vb = Math.max(...row.slice(0, 6)), cb = Math.min(...row.slice(6));
      vbm = Math.max(vbm, vb); cbm = Math.min(cbm, cb); direct = Math.min(direct, cb - vb);
      fixedVb = Math.max(fixedVb, row[5]); fixedCb = Math.min(fixedCb, row[6]);
    }
    dispersion[spin] = high.map((value, band) => {
      if (low[band] <= 0 && value >= 0) crossing.push({spin, rank: band});
      const span = value - low[band];
      if (span > mostDispersive) {mostDispersive = span; mostBand = band; mostSpin = spin;}
      return span;
    });
  });
  const analysis = {schema_version: 'perfumer-band-analysis-v3', validity: {status: 'predicted', reasons: []},
    rank_order: {intended: 'energy_rank_at_each_k', observed_consistent: violations === 0,
      adjacent_violation_count: violations, adjacent_pair_count: source.length * source[0].length * 11,
      max_inversion_ev: inversion, tolerance_ev: tolerance, role: 'diagnostic', architecturally_enforced: false,
      affects_band_group_analysis: false},
    energy_reference: 'model_reference_zero', fermi_energy_ev: null, fermi_level_independently_verified: false,
    occupation_evidence: 'unavailable', band_gap_ev: null, band_overlap_ev: null, is_metallic_by_prediction: null,
    eligible_for_gap_target: false, eligible_for_metallicity_target: false,
    band_dispersion_ev: dispersion[mostSpin], most_dispersive_band: mostBand, most_dispersive_spin: mostSpin,
    mean_abs_energy_ev: absolute / (source.length * source[0].length * 12),
    analysis_scope: 'all supplied spin channels and sampled k points; finite path and model output only',
    sample_values_modified: false, analysis_source: 'raw_model_samples'};
  if (convention === 'vb') Object.assign(analysis, groupMetrics(vbm, cbm), {
    nominal_min_direct_gap_ev: direct,
    nominal_band_groups: {valence_columns: [0, 1, 2, 3, 4, 5], conduction_columns: [6, 7, 8, 9, 10, 11]},
    diagnostics: {fixed_columns_indirect_gap_ev: fixedCb - fixedVb,
      fixed_columns_method: 'diagnostic only: minimum column 6 minus maximum column 5'}});
  else Object.assign(analysis, {classification: 'reference_zero_crossings', spin_rank_channels_crossing_model_zero: crossing,
    bands_crossing_model_zero: [...new Set(crossing.map(item => item.rank))].sort((a, b) => a - b),
    n_channels_crossing_model_zero: crossing.length});
  if (result.band_axis_semantics === 'fixed_global_energy_rank') {
    analysis.rank_order.intended = 'fixed_global_energy_rank';
    analysis.rank_order.architecturally_enforced = true;
    analysis.energy_reference = result.energy_reference || analysis.energy_reference;
    analysis.requested_band_indices = result.requested_band_indices;
    analysis.band_gap_ev = null;
    analysis.band_overlap_ev = null;
    analysis.eligible_for_gap_target = false;
    analysis.occupation_evidence = 'caller_requested_window_only';
    if (convention === 'vb') analysis.classification = 'requested_group_separation';
  }
  if (source.length > 1) analysis.spin_channels = source.map((rows, spin) => bandAnalysisForResult({convention,
    eigenvalues_ev: [rows], band_axis_semantics:result.band_axis_semantics, energy_reference:result.energy_reference,
    requested_band_indices:result.requested_band_indices?.[spin] ? [result.requested_band_indices[spin]] : undefined}));
  return analysis;
}

export function bandAnalysisSummary(value = {}, language = 'en') {
  const isResult = ['analysis', 'eigenvalues_ev', 'raw_eigenvalues_ev', 'convention'].some(key => key in value);
  const analysis = isResult ? bandAnalysisForResult(value) : normalizeSaved(value);
  const zh = language === 'zh', format = number => Number(number.toPrecision(6));
  const saved = analysis.analysis_source === 'saved_analysis' && isResult && value.smoothed === true;
  const prefix = saved ? (zh ? '已保存结果：' : 'Saved result: ') : '';
  if (finite(analysis.nominal_indirect_gap_ev)) {
    const gap = analysis.nominal_indirect_gap_ev;
    if (analysis.classification === 'requested_group_separation') return prefix + (zh ? `请求带组间隔 ${format(gap)} eV。` : `Requested-group separation: ${format(gap)} eV.`);
    if (gap < -tolerance) return prefix + (zh ? `预测带组重叠 ${format(-gap)} eV。` : `Predicted band-group overlap: ${format(-gap)} eV.`);
    if (gap > tolerance) return prefix + (zh ? `预测带隙 ${format(gap)} eV。` : `Predicted band gap: ${format(gap)} eV.`);
    return prefix + (zh ? `预测带组间隔 ${format(gap)} eV（近零）。` : `Predicted band-group separation: ${format(gap)} eV (near zero).`);
  }
  if (finite(analysis.band_gap_ev)) return prefix + (zh ? `预测带隙 ${format(analysis.band_gap_ev)} eV。` : `Predicted band gap: ${format(analysis.band_gap_ev)} eV.`);
  if (finite(analysis.n_channels_crossing_model_zero)) return prefix + (zh ? `${analysis.n_channels_crossing_model_zero} 条预测曲线穿过模型参考零点。` : `${analysis.n_channels_crossing_model_zero} predicted channels cross the model reference zero.`);
  return zh ? '能带预测已完成。' : 'Band prediction complete.';
}
