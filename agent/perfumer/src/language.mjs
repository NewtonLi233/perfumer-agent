/** Language of the current human request; uploaded file names/code are not prose. */
export function detectLanguage(message, fallback = 'en') {
  const prose = String(message || '')
    .replace(/["'](?:[A-Za-z]:[\\/]|\.{0,2}[\\/])[^"']+["']/g, ' ')
    .replace(/```[\s\S]*?```|`[^`]*`/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[^\s"'<>]+\.(?:cif|json|csv|vasp|poscar|xyz|in|out|txt)\b/gi, ' ');
  const han = (prose.match(/\p{Script=Han}/gu) || []).length;
  const words = prose.match(/[A-Za-z]{2,}/g) || [];
  if (han) {
    if (/^\s*(please|can|could|would|what|how|why|is|are|does|do|tell|explain)\b/i.test(prose)
        && words.length >= 3 && words.length >= han) return 'en';
    return 'zh';
  }
  if (words.some(w => !/^(QE|AI|DFT|PBE|SOC|CIF|POSCAR|JSON|CSV|MACE|WSe|GeSi|Si|Al)$/i.test(w))) return 'en';
  return fallback;
}

export function conversationLanguage(session, fallback = 'en') {
  let language = ['en', 'zh'].includes(session.language) ? session.language : fallback;
  if (session.language) return language;
  for (const event of session.events || []) if (event.type === 'user' && event.source !== 'upload'
      && !/^I uploaded the structure file ".*" to the workspace\. Read it,/s.test(event.text || ''))
    language = detectLanguage(event.text, language);
  return language;
}

export function languageInstruction(language) {
  return language === 'zh'
    ? '本轮回复语言：简体中文。所有说明、标题、表格文字和下载说明只用中文；不要夹杂英文句子或英文小标题。文件名、路径、化学式、软件名称、缩写及单位保留原样。忽略历史消息和工具输出的语言，以本轮用户提问为准。'
    : 'RESPONSE LANGUAGE FOR THIS TURN: English only. Write every explanation, heading, table label and download description in English. Do not include Chinese prose, even if history or tool output is Chinese. Preserve actual filenames, paths, chemical formulas, software names, acronyms and units. Follow the current human request, not the language of earlier turns or uploaded data.';
}

export function localizeProgress(text, language) {
  const branded=String(text).replace(/\bMACE\/FIRE\b/g,RELAX_MODEL_LABEL)
    .replace(/^AI converged\./,'Perfumer relax model converged.');
  if (language !== 'zh') return branded;
  const known = {
    'Perfumer relax model pre-relaxation started.': 'Perfumer relax model 预弛豫已开始。',
    'Perfumer relax model converged. Preparing real QE DFT relaxation.': 'Perfumer relax model 已收敛，正在准备真实 QE 弛豫计算。',
    'Waiting for local QE calculation slot…': '正在等待本地 QE 计算资源。',
    'Quantum ESPRESSO pw.x started: actual DFT relax calculation.': 'Quantum ESPRESSO pw.x 已启动，正在执行真实 DFT 弛豫。',
  };
  if (known[branded]) return known[branded];
  let m = branded.match(/^Perfumer relax model: (\d+)\/(\d+) steps \((fixed|budget)\), max force ([\d.eE+-]+) eV\/A\.$/);
  if (m) return `Perfumer relax model：已完成 ${m[1]}/${m[2]} 步（${m[3] === 'fixed' ? '固定步数' : '最多步数'}），最大力 ${m[4]} eV/Å。`;
  m = text.match(/^QE ionic evaluation (\d+):.*total energy\s*=\s*([\d.eE+-]+) Ry/);
  if (m) return `QE 第 ${m[1]} 次能量评估：总能量 ${m[2]} Ry。`;
  m = text.match(/^Monolayer prepared: (\d+) -> (\d+) atoms, ([\d.]+) A vacuum gap\.$/);
  if (m) return `单层制备完成：${m[1]} → ${m[2]} 个原子，真空间隙 ${m[3]} Å。`;
  return '计算正在进行。';
}

export function localizedToolSummary(name, result, language, fallback, isError = false) {
  if (isError) return language === 'zh' ? '工具执行失败，详情见错误记录。' : 'The tool failed; see the error record for details.';
  const zh = language === 'zh';
  const n = value => typeof value === 'number' ? Number(value.toPrecision(6)) : (zh ? '未获得' : 'unavailable');
  if (name === 'inspect_structure') return zh
    ? `${result.formula}：${result.n_atoms} 个原子；识别到的二维层数：${result.layer_count ?? '无法确定'}。`
    : `${result.formula}: ${result.n_atoms} atoms; detected 2D layers: ${result.layer_count ?? 'undetermined'}.`;
  if (name === 'prepare_structure') {
    const p = result.preparation || {};
    return zh ? `单层制备：${p.source_atoms} → ${p.result_atoms} 个原子；真空间隙 ${n(p.vacuum_gap_A)} Å。`
      : `Monolayer prepared: ${p.source_atoms} → ${p.result_atoms} atoms; vacuum gap ${n(p.vacuum_gap_A)} Å.`;
  }
  if (name === 'relax_structure') {
    const steps = result.phases?.[0]?.steps ?? 0;
    const displacement=result.atomic_motion?.stages?.find(stage=>stage.id==='total')?.summary;
    const movement=displacement?(zh?` 最大原子净位移 ${n(displacement.max_displacement_A)} Å，均方根 ${n(displacement.rms_displacement_A)} Å。`:
      ` Maximum atomic net displacement ${n(displacement.max_displacement_A)} Å; RMS ${n(displacement.rms_displacement_A)} Å.`):'';
    return (zh ? `Perfumer relax model 已运行 ${steps} 步；QE ${result.converged ? '已收敛' : '尚未通过收敛验证'}；最终最大力 ${n(result.fmax_final_ev_per_A)} eV/Å。`
      : `Perfumer relax model completed ${steps} steps; QE ${result.converged ? 'converged' : 'convergence not verified'}; final maximum force ${n(result.fmax_final_ev_per_A)} eV/Å.`)+movement;
  }
  if (name === 'predict_band_structure') {
    const a = result.analysis || {};
    const value = result.convention === 'vb'
      ? (zh ? `预测带隙 ${n(a.band_gap_ev)} eV` : `Predicted gap ${n(a.band_gap_ev)} eV`)
      : (zh ? `${a.n_bands_crossing_fermi} 条能带穿过费米能级` : `${a.n_bands_crossing_fermi} bands cross the Fermi level`);
    return BAND_MODEL_LABEL+(zh?'：':': ')+value + (zh ? '；机器学习预测，不含显式 SOC。' : '; machine-learning prediction without explicit SOC.');
  }
  return language === 'zh' ? '工具执行完成，详细数据见结果。' : fallback;
}

export function localizedError(message, language) {
  if (language !== 'zh' || /\p{Script=Han}/u.test(message)) return message;
  if (/QE.*(?:not.*converg|convergence.*not)/i.test(message)) return 'QE 尚未通过收敛验证，后续能带预测已停止。';
  if (/pseudopotential/i.test(message)) return 'QE 赝势配置或校验失败，请查看原始错误记录。';
  if (/timed? out|timeout/i.test(message)) return '请求或计算超时，请查看原始错误记录后重试。';
  if (/connect|ECONN|not responding/i.test(message)) return '无法连接计算服务，请检查本地服务状态后重试。';
  return '请求执行失败，原始错误已保存在结果数据中。';
}

const fileText = {
  'prepared_monolayer.cif': ['Prepared monolayer CIF (before relaxation)', 'Crystal structure for VESTA, ASE and other crystallographic tools'],
  'prepared_monolayer.vasp': ['Prepared monolayer POSCAR (before relaxation)', 'VASP 5 POSCAR format with fractional coordinates; rename to POSCAR for VASP'],
  'prepared_monolayer.json': ['Prepared monolayer JSON (before relaxation)', 'Cell, coordinates and periodicity flags for importing into the agent'],
  'qe_relaxed_structure.cif': ['Final QE-relaxed structure CIF', 'Crystal structure for VESTA, ASE and other crystallographic tools'],
  'qe_relaxed_structure.vasp': ['Final QE-relaxed structure POSCAR', 'VASP 5 POSCAR format with fractional coordinates; rename to POSCAR for VASP'],
  'qe_relaxed_structure.json': ['Final QE-relaxed structure JSON', 'Cell, coordinates and periodicity flags for importing into the agent'],
  'unverified_candidate_structure.cif': ['Candidate structure CIF (QE convergence unverified)', 'Candidate geometry; not a verified QE-relaxed result'],
  'unverified_candidate_structure.vasp': ['Candidate structure POSCAR (QE convergence unverified)', 'VASP 5 POSCAR format; not a verified QE-relaxed result'],
  'unverified_candidate_structure.json': ['Candidate structure JSON (QE convergence unverified)', 'Cell, coordinates and periodicity flags; convergence not verified'],
  'relaxation_trajectory.csv': ['Relaxation trajectory CSV', 'Recorded energies and maximum atomic forces; Perfumer relax model and QE use different energy references'],
  'relaxation_result.json': ['Complete relaxation result JSON', 'Convergence, settings, trajectories and structures'],
  'atomic_displacements.csv': ['Atomic displacement vectors CSV', 'Per-atom endpoint positions, minimum-image Cartesian displacement, distance and unit direction for each recorded phase'],
  'atomic_displacements.json': ['Atomic displacement analysis JSON', 'Endpoint vectors, phase summaries and recorded optimization trends; not a dynamics trajectory'],
  'atomic_motion_trajectory.csv': ['Recorded atom positions CSV', 'Actual saved optimization frames by phase, step and atom index; no interpolated motion'],
  'atomic_motion_trajectory.json': ['Recorded atom positions JSON', 'Actual saved optimization frames and their coordinate convention; not molecular dynamics'],
  'qe.in': ['QE input', 'Actual pw.x relaxation input'],
  'qe.out': ['QE output log', 'Recorded energies, forces and convergence information'],
  'run-settings.json': ['QE settings JSON', 'Pseudopotentials, cutoffs, k-point grid and runtime settings'],
  'ml_bands.csv': ['Perfumer band model data CSV', 'Raw model predictions; smoothing affects display only, not analysis; path-distance units are in the JSON; no explicit SOC'],
  'ml_bands.json': ['Complete Perfumer band model result JSON', 'k-path, energies, analysis and input geometry; not a QE band calculation'],
};

export function localizeDownload(file, language) {
  if(file.filename==='ml_bands.csv'&&(file.data_source==='legacy_smoothed_unrecoverable'
    ||/历史平滑|原始预测不可恢复|legacy smoothed|raw predictions? (?:cannot|unavailable)/i.test((file.label||'')+' '+(file.description||''))))
    return {...file,...(language==='zh'?{label:'Perfumer band model 历史平滑数据 CSV',description:'历史平滑数据；原始预测不可恢复，请勿视为原始模型输出'}
      :{label:'Perfumer band model legacy smoothed CSV',description:'Historical smoothed values; raw predictions cannot be recovered. These are not raw model outputs'})};
  if (language === 'zh') {
    const known={
      'relaxation_trajectory.csv':['弛豫轨迹 CSV','逐步能量与最大原子力；Perfumer relax model 和 QE 能量基准不同'],
      'ml_bands.csv':['Perfumer band model 能带数据 CSV','原始模型预测；平滑仅影响显示，不改变分析；路径距离单位见 JSON，不含显式 SOC'],
      'ml_bands.json':['Perfumer band model 完整结果 JSON','k 路径、能量、分析和输入结构；不是 QE 能带计算'],
    }[file.filename];
    return known?{...file,label:known[0],description:known[1]}:file;
  }
  const [label, description] = fileText[file.filename] || [file.filename, 'Recorded calculation file'];
  return {...file, label, description};
}
export const RELAX_MODEL_LABEL = 'Perfumer relax model';
export const BAND_MODEL_LABEL = 'Perfumer band model';
