/** Public numbers preserve null/uncertain analysis rather than inventing metallicity. */
export function bandAnalysisSummary(analysis={},language='en'){
  const zh=language==='zh',number=value=>typeof value==='number'&&Number.isFinite(value),format=value=>Number(value.toPrecision(6));
  if(analysis.rank_order?.observed_consistent===false)return zh?'输出秩顺序存在冲突，暂不能可靠判定带隙。':'The output rank order is inconsistent; a reliable gap is unavailable.';
  if(number(analysis.band_gap_ev))return zh?`预测名义带组间隔 ${format(analysis.band_gap_ev)} eV。`:`Predicted nominal band-group gap: ${format(analysis.band_gap_ev)} eV.`;
  if(number(analysis.nominal_indirect_gap_ev))return zh?`名义带组间隔 ${format(analysis.nominal_indirect_gap_ev)} eV，金属性未确定。`:`Signed nominal band-group gap: ${format(analysis.nominal_indirect_gap_ev)} eV; metallicity is undetermined.`;
  if(number(analysis.n_channels_crossing_model_zero))return zh?`${analysis.n_channels_crossing_model_zero} 个自旋/秩通道穿过模型参考零点。`:`${analysis.n_channels_crossing_model_zero} spin/rank channels cross the model reference zero.`;
  return zh?'能带预测已完成，带隙与金属性尚未确定。':'Band prediction complete; the gap and metallicity are undetermined.';
}
