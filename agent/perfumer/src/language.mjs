/** Interface language only. Never use this preference to select model replies. */
import {bandModelIdentity} from './material-config.mjs';
import {bandAnalysisSummary} from './band-summary.mjs';
export function selectedLanguage(config = {}) {
  return config.ui_language === 'zh' ? 'zh' : 'en';
}

const technicalWords = /^(?:QE|AI|DFT|PBE|SOC|CIF|POSCAR|JSON|CSV|MACE|ASE|CPU|GPU|VB|FERMI|PERFUMER|QWEN|PW|EV|RY|ANGSTROM|KPOINTS|TRUE|FALSE|NULL)$/i;
const formula = /^(?:[A-Z][a-z]?(?:\d+(?:\.\d+)?)?)+$/;

function naturalProse(message) {
  let text = String(message || '').trim();
  if (/^(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|\/)[^\r\n]*$/.test(text)) return '';
  // A structure object or k-point array is data, including any name fields.
  if (/^[\[{]/.test(text)) {
    try { if (typeof JSON.parse(text) === 'object') return ''; } catch {}
  }
  if (/^(?:import\s|from\s+\S+\s+import\s|(?:const|let|var|def|class|function)\s|[A-Za-z_]\w*\()/.test(text)) return '';
  return text
    .replace(/```[\s\S]*?```|`[^`]*`/g, ' ')
    .replace(/["'](?:[A-Za-z]:[\\/]|\.{0,2}[\\/])[^"']+["']/g, ' ')
    .replace(/["'][^"'\r\n]*\.(?:cif|json|csv|vasp|poscar|xyz|in|out|txt)["']/gi, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/(?:[^\s"'<>\\/]+[\\/])+[^\s"'<>\\/]+/g, ' ')
    .replace(/(?:[A-Za-z]:[\\/]|(?:\.{0,2}[\\/]))[^\r\n"']*?\.(?:cif|json|csv|vasp|poscar|xyz|in|out|txt)\b/gi, ' ')
    .replace(/(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|\/)[^\s"'<>]+/g, ' ')
    .replace(/[^\s"'<>]+\.(?:cif|json|csv|vasp|poscar|xyz|in|out|txt)\b/gi, filename =>
      filename.match(/^(?:(?:请|帮我|帮忙)(?:检查|读取|分析|预测|计算|解释|查看)?|检查|读取|分析|预测|计算|解释|查看)(?=[A-Za-z0-9_])/)?.[0] || ' ')
    .replace(/\b(?:inspect_structure|prepare_structure|relax_structure|predict_band_structure)\b/g, ' ');
}

/** Detect human prose; pass null as fallback to distinguish language-free data. */
export function detectLanguage(message, fallback = 'zh') {
  let prose = naturalProse(message);
  // A quoted label does not turn its surrounding question into another language.
  // Preserve a fully quoted question when there is no surrounding human prose.
  const unquoted = prose.replace(/"[^"]*"|“[^”]*”|'[^']*'|‘[^’]*’/g, ' ');
  if (/[\p{Script=Han}]|[A-Za-z]{2}/u.test(unquoted)) prose = unquoted;
  const han = (prose.match(/\p{Script=Han}/gu) || []).length;
  const words = (prose.match(/[A-Za-z][A-Za-z0-9.]*(?:'[A-Za-z]+)?/g) || [])
    .map(word => word.replace(/\.+$/, ''))
    .filter(word => !technicalWords.test(word) && !formula.test(word));
  if (han) {
    // Chinese instructions win in mixed scientific sentences. An English
    // question containing only a short Chinese term can still be English.
    const englishQuestion = /^\s*(?:(?:please\s+)?(?:explain|describe|translate|define)\b|(?:can|could|would)\s+you\s+(?:explain|describe|translate|define)\b|what\s+(?:does|is|are)\b)/i.test(prose);
    if (englishQuestion && words.length >= 2 && words.length >= han) return 'en';
    if (/请|帮|把|给我|让我|解释|计算|需要|不要|检查|预测|显示|输出|生成|准备|修改|为什么|怎么|如何|是否/.test(prose)) return 'zh';
    if (/^\s*(please|can|could|would|what|how|why|is|are|does|do|tell|explain)\b/i.test(prose)
        && words.length >= 2 && words.length >= han) return 'en';
    return 'zh';
  }
  if (words.length) return 'en';
  return fallback;
}

export function isUploadNotice(message, source) {
  return source === 'upload' || /^I uploaded the structure file ".*" to the workspace\. Read it,/s.test(message || '')
    || /^我已上传结构文件\s*["“].*["”]。请读取并说明文件内容/s.test(message || '');
}

export function conversationLanguage(session = {}, fallback = 'zh') {
  const uploadTexts = new Set((session.events || []).filter(event => event.type === 'user'
    && isUploadNotice(event.text, event.source)).map(event => event.text));
  for (const event of [...(session.events || [])].reverse()) {
    if (event.type !== 'user' || isUploadNotice(event.text, event.source)) continue;
    const language = detectLanguage(event.text, null);
    if (language) return language;
  }
  for (const message of [...(session.messages || [])].reverse()) {
    if (message.role !== 'user') continue;
    const text = typeof message.content === 'string' ? message.content
      : (message.content || []).filter(block => block.type === 'text').map(block => block.text).join('\n');
    if (isUploadNotice(text) || uploadTexts.has(text)) continue;
    const language = detectLanguage(text, null);
    if (language) return language;
  }
  return fallback;
}

export function replyLanguage(message, session = {}, {source, fallback = 'zh'} = {}) {
  const detected = isUploadNotice(message, source) ? null : detectLanguage(message, null);
  return detected || conversationLanguage(session, fallback);
}

export function languageInstruction(language) {
  return language === 'zh'
    ? '本轮回答语言：简体中文。语言根据本次用户自然语言提问确定；若本次只有文件、代码或化学式，则沿用最近一次用户自然语言的语言。界面中英设置只控制界面，不控制回答。本轮回答、工具调用前的说明、标题、表格文字、科学解释和下载说明必须完整使用简体中文，不夹杂英文句子或英文小标题。不要被历史助手回答、工具日志或上传文件的语言改变本轮回答语言。保留真实文件名、路径、化学式、品牌和软件名称、通用科学缩写及单位。'
    : 'RESPONSE LANGUAGE FOR THIS TURN: English only. This language follows the current human question; a turn containing only files, code or chemical formulas inherits the most recent human-prose language. The interface language setting controls the UI only and must not determine the reply. Write every response, pre-tool explanation, heading, table label, scientific explanation and download description entirely in English. Do not switch based on earlier assistant replies, tool logs or uploaded data. Preserve actual filenames, paths, chemical formulas, brands, software names, scientific acronyms and units.';
}

export function localizeProgress(text, language) {
  const branded=String(text).replace(/Perfumer relax model(?! v[0-9])/g,RELAX_MODEL_LABEL).replace(/\bMACE\/FIRE\b/g,RELAX_MODEL_LABEL)
    .replace(/^AI converged\./,'Perfumer relax model v1.0 converged.');
  if (language !== 'zh') return /\p{Script=Han}/u.test(branded) ? 'The calculation is running.' : branded;
  const known = {
    'Perfumer relax model v1.0 pre-relaxation started.': 'Perfumer relax model v1.0 预弛豫已开始。',
    'Perfumer relax model v1.0 converged. Preparing real QE DFT relaxation.': 'Perfumer relax model v1.0 已收敛，正在准备真实 QE 弛豫计算。',
    'Waiting for local QE calculation slot…': '正在等待本地 QE 计算资源。',
    'Quantum ESPRESSO pw.x started: actual DFT relax calculation.': 'Quantum ESPRESSO pw.x 已启动，正在执行真实 DFT 弛豫。',
  };
  if (known[branded]) return known[branded];
  let m = branded.match(/^Perfumer relax model v1.0: (\d+)\/(\d+) steps \((fixed|budget)\), max force ([\d.eE+-]+) eV\/A\.$/);
  if (m) return `Perfumer relax model v1.0：已完成 ${m[1]}/${m[2]} 步（${m[3] === 'fixed' ? '固定步数' : '最多步数'}），最大力 ${m[4]} eV/Å。`;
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
  if(name==='search_material_library')return zh?`找到 ${result.total??0} 条候选输入。`:`Found ${result.total??0} candidate inputs.`;
  if(name==='load_material_library_structure')return zh?'结构已载入当前会话。':'Structure loaded into this conversation.';
  if(name==='search_materials_project')return zh?`Materials Project：找到 ${result.results?.length??0} 个结构。`:`Materials Project: found ${result.results?.length??0} structures.`;
  if(name==='import_materials_project_structure')return zh?`Materials Project 结构 ${result.material_id||''} 已载入当前会话。`:`Materials Project structure ${result.material_id||''} imported into this conversation.`;
  if(name==='generate_material_candidates')return zh?`已生成 ${result.candidate_count??0} 个虚拟结构，已完成 ${result.screening?.filter(item=>item.screen_status==='predicted').length??0} 项能带预测；稳定性尚未验证。`:`Generated ${result.candidate_count??0} virtual structures with ${result.screening?.filter(item=>item.screen_status==='predicted').length??0} band predictions; stability is unverified.`;
  if(name==='web_search')return zh?`找到 ${result.results?.length??0} 条网页来源。`:`Found ${result.results?.length??0} web sources.`;
  if(name==='fetch_web_page')return zh?'已读取网页，来源见详情。':'Web page read; source is in the details.';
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
    return (zh ? `Perfumer relax model v1.0 已运行 ${steps} 步；QE ${result.converged ? '已收敛' : '尚未通过收敛验证'}；最终最大力 ${n(result.fmax_final_ev_per_A)} eV/Å。`
      : `Perfumer relax model v1.0 completed ${steps} steps; QE ${result.converged ? 'converged' : 'convergence not verified'}; final maximum force ${n(result.fmax_final_ev_per_A)} eV/Å.`)+movement;
  }
  if (name === 'predict_band_structure') {
    return recordedBandLabel(result.model_version)+(zh?'：':': ')+bandAnalysisSummary(result.analysis,language);
  }
  return language === 'zh' ? '工具执行完成，详细数据见结果。' : 'The tool completed; see the result for details.';
}

export function localizedError(message, language) {
  message = String(message || '');
  if (language !== 'zh') return /\p{Script=Han}/u.test(message)
    ? 'The request failed. Details are preserved in the original error record.' : message;
  if(/GOOGLE_SEARCH_NOT_CONFIGURED/.test(message))return '请在设置中配置 Google Search，或启用 Web fetch 读取已有公开链接，也可以上传结构文件。';
  if(/GOOGLE_SEARCH_HTTP_ERROR|SEARCH_UNAVAILABLE|SEARCH_UNGROUNDED/.test(message))return 'Google Search 未返回可验证的搜索结果，请检查搜索配置、网络或额度，也可以上传结构文件。';
  if(/INVALID_STRUCTURE_DOWNLOAD/.test(message))return '下载内容不是有效的晶体结构，请提供 CIF、JSON、POSCAR 或 xyz 文件。';
  const known = {
    'Settings must be an object.': '设置内容格式不正确。',
    'UI language must be en or zh.': '语言设置只能选择中文或英语。',
    'Band smoothing must be a boolean.': '能带曲线连接设置必须为开启或关闭。',
    'A message is required.': '请输入消息。',
    'Invalid session ID.': '会话标识无效。',
    'This session already has a running calculation.': '本会话已有计算正在进行。',
    'This session is computing. Upload after it finishes.': '本会话正在计算，请完成后再上传。',
    'Restore this archived conversation before continuing.': '请先恢复已归档的会话，再继续操作。',
    'Restore this archived conversation before uploading.': '请先恢复已归档的会话，再上传文件。',
    'empty upload': '上传文件为空。',
    'Title must be text.': '会话标题必须是文本。',
    'Invalid endpoint URL.': '模型接口地址无效。',
    'A valid HTTP endpoint and model name are required.': '请填写有效的 HTTP 接口地址和模型名称。',
    'not found': '未找到所请求的内容。',
    'The model request failed.': '模型请求失败。',
  };
  if (known[message]) return known[message];
  if (/cancel|取消/i.test(message)) return '计算已取消。';
  if (/checkpoint|SHA256/i.test(message)) return '模型文件缺失或校验失败，请查看原始错误记录。';
  if (/verification evidence|final force|structure.*(?:differs|changed)|saved.*geometry/i.test(message)) return '结构或 QE 收敛证据未通过校验，已停止使用该结果。';
  if (/QE.*(?:not.*converg|convergence.*not)/i.test(message)) return 'QE 尚未通过收敛验证，后续能带预测已停止。';
  if (/pseudopotential/i.test(message)) return 'QE 赝势配置或校验失败，请查看原始错误记录。';
  if (/Cannot reach (?:the )?local (?:Ollama|model)|LLM_CONNECTION_ERROR|Ollama.*(?:fetch failed|ECONN)/i.test(message)) return '无法连接本地 LLM 服务（127.0.0.1:8262）。请重新运行桌面的启动快捷方式以恢复服务，再发送任务。';
  if (/SHELL_NETWORK_BLOCKED|本轮用户没有明确要求联网|请使用本轮已授权的 web_search|current user request did not explicitly authorize online access|Do not bypass them with bash/i.test(message)) return '联网操作已停止。只有本轮明确要求联网时才启用网页查询，请通过专用联网工具读取公开网页。';
  if (/repeated.*(?:tool|result)|tool.*(?:repeated|loop)|no.progress|连续得到.*相同结果|未取得进展/i.test(message)) return '工具连续返回相同结果，已停止重复尝试。请检查运行记录中的地址或输入条件。';
  if (/timed? out|timeout/i.test(message)) return '请求或计算超时。请查看原始数据中的执行阶段和错误详情后重试。';
  if (/connect|ECONN|not responding|fetch failed/i.test(message)) return '无法连接计算服务，请检查本地服务状态后重试。';
  if (/上下文|当前请求|请先在设置/.test(message) && !/[a-z]{4,}\s+[a-z]{4,}/i.test(message)) return message;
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
  'relaxation_trajectory.csv': ['Relaxation trajectory CSV', 'Recorded energies and maximum atomic forces; Perfumer relax model v1.0 and QE use different energy references'],
  'relaxation_result.json': ['Complete relaxation result JSON', 'Convergence, settings, trajectories and structures'],
  'atomic_displacements.csv': ['Atomic displacement vectors CSV', 'Per-atom endpoint positions, minimum-image Cartesian displacement, distance and unit direction for each recorded phase'],
  'atomic_displacements.json': ['Atomic displacement analysis JSON', 'Endpoint vectors, phase summaries and recorded optimization trends; not a dynamics trajectory'],
  'atomic_motion_trajectory.csv': ['Recorded atom positions CSV', 'Actual saved optimization frames by phase, step and atom index; no interpolated motion'],
  'atomic_motion_trajectory.json': ['Recorded atom positions JSON', 'Actual saved optimization frames and their coordinate convention; not molecular dynamics'],
  'qe.in': ['QE input', 'Actual pw.x relaxation input'],
  'qe.out': ['QE output log', 'Recorded energies, forces and convergence information'],
  'run-settings.json': ['QE settings JSON', 'Pseudopotentials, cutoffs, k-point grid and runtime settings'],
  'ml_bands.csv': ['Perfumer-band model data CSV', 'Raw model predictions; smoothing affects display only, not analysis; path-distance units are in the JSON; no explicit SOC'],
  'ml_bands.json': ['Complete Perfumer-band model result JSON', 'k-path, energies, analysis and input geometry; not a QE band calculation'],
  'reused_model_input.json': ['Reused material-library input JSON', 'Original structure, full k path and known physical conditions from MP/VASP; no reference answers; not a QE input deck'],
};

const fileTextZh = {
  'prepared_monolayer.cif': ['制备后的单层结构 CIF（弛豫前）', '可用于 VESTA、ASE 等工具的晶体结构'],
  'prepared_monolayer.vasp': ['制备后的单层结构 POSCAR（弛豫前）', 'VASP 5 分数坐标格式；用于 VASP 时请将文件名改为 POSCAR'],
  'prepared_monolayer.json': ['制备后的单层结构 JSON（弛豫前）', '晶胞、坐标和周期性设置，可重新导入'],
  'qe_relaxed_structure.cif': ['QE 弛豫后的最终结构 CIF', '可用于 VESTA、ASE 等工具的晶体结构'],
  'qe_relaxed_structure.vasp': ['QE 弛豫后的最终结构 POSCAR', 'VASP 5 分数坐标格式；用于 VASP 时请将文件名改为 POSCAR'],
  'qe_relaxed_structure.json': ['QE 弛豫后的最终结构 JSON', '晶胞、坐标和周期性设置，可重新导入'],
  'unverified_candidate_structure.cif': ['候选结构 CIF（QE 收敛未验证）', '候选几何结构，不能视为已验证的 QE 弛豫结果'],
  'unverified_candidate_structure.vasp': ['候选结构 POSCAR（QE 收敛未验证）', 'VASP 5 格式，不能视为已验证的 QE 弛豫结果'],
  'unverified_candidate_structure.json': ['候选结构 JSON（QE 收敛未验证）', '晶胞、坐标和周期性设置，收敛尚未验证'],
  'relaxation_trajectory.csv': ['弛豫轨迹 CSV', '逐步能量与最大原子力；Perfumer relax model v1.0 和 QE 能量基准不同'],
  'relaxation_result.json': ['完整弛豫结果 JSON', '收敛状态、计算设置、轨迹和结构'],
  'atomic_displacements.csv': ['原子位移向量 CSV', '各阶段每个原子的端点位置、最小镜像笛卡尔位移、距离和单位方向'],
  'atomic_displacements.json': ['原子位移分析 JSON', '端点向量、阶段摘要及实际优化趋势，不是分子动力学轨迹'],
  'atomic_motion_trajectory.csv': ['已记录的原子坐标 CSV', '按阶段、优化步和原子序号保存的实际坐标，未插值生成运动'],
  'atomic_motion_trajectory.json': ['已记录的原子坐标 JSON', '实际保存的优化帧和坐标约定，不是分子动力学轨迹'],
  'qe.in': ['QE 输入文件', '实际使用的 pw.x 弛豫输入'],
  'qe.out': ['QE 输出日志', '实际记录的能量、受力和收敛信息'],
  'run-settings.json': ['QE 计算设置 JSON', '赝势、截断能、k 点网格及运行设置'],
  'ml_bands.csv': ['Perfumer-band model 能带数据 CSV', '原始模型预测；平滑仅影响显示，不改变分析；路径距离单位见 JSON，不含显式 SOC'],
  'ml_bands.json': ['Perfumer-band model 完整结果 JSON', 'k 路径、能量、分析和输入结构，不是 QE 能带计算'],
  'reused_model_input.json': ['复用的材料库输入 JSON', 'MP/VASP 原始结构、完整 k 路径和已知物理条件；不含参考答案，不是 QE 输入文件'],
};

function recordedBandLabel(value) {
  if(value==='pooled_point_lr1e4_final')return 'Perfumer-band model v1.0';
  return /^Perfumer-band model v[0-9.]+$/.test(value||'') ? value : value ? 'Perfumer-band model' : BAND_MODEL_LABEL;
}
export function localizeDownload(file, language) {
  if(file.filename==='ml_bands.csv'&&(file.data_source==='legacy_smoothed_unrecoverable'
    ||/历史平滑|原始预测不可恢复|legacy smoothed|raw predictions? (?:cannot|unavailable)/i.test((file.label||'')+' '+(file.description||''))))
    return {...file,...(language==='zh'?{label:'Perfumer-band model 历史平滑数据 CSV',description:'历史平滑数据；原始预测不可恢复，请勿视为原始模型输出'}
      :{label:'Perfumer-band model legacy smoothed CSV',description:'Historical smoothed values; raw predictions cannot be recovered. These are not raw model outputs'})};
  if(/^(?:parent\.(?:json|cif|vasp)|candidate-\d+(?:-bands)?\.(?:json|cif|vasp)|screening\.csv|request\.json|result\.json)$/.test(file.filename||'')&&String(file.path||'').startsWith('candidate-runs/')){
    const zh=language==='zh';
    const label=file.filename==='screening.csv'?(zh?'候选能带筛选表':'Candidate band screening table'):file.filename==='request.json'?(zh?'标准生成输入 JSON':'Standard generation input JSON'):file.filename==='result.json'?(zh?'完整候选输出 JSON':'Complete candidate output JSON'):file.filename.startsWith('parent.')?(zh?'母结构':'Parent structure'):file.filename.includes('-bands')?(zh?'候选能带完整输出':'Complete candidate band output'):(zh?'虚拟候选结构':'Virtual candidate structure');
    return {...file,label,description:zh?'虚拟候选与模型预测；未验证结构稳定性或可合成性，JSON 保留原子顺序及周期性。':'Virtual hypotheses and model predictions; stability and synthesis are unverified. JSON preserves site order and periodicity.'};
  }
  if (language === 'zh') {
    const [label, description] = fileTextZh[file.filename] || [file.filename, '已记录的计算文件'];
    return {...file, label:label.replace('Perfumer-band model',recordedBandLabel(file.model_version||'unknown')), description};
  }
  const [label, description] = fileText[file.filename] || [file.filename, 'Recorded calculation file'];
  return {...file, label:label.replace('Perfumer-band model',recordedBandLabel(file.model_version||'unknown')), description};
}
export const RELAX_MODEL_LABEL = 'Perfumer relax model v1.0';
export const BAND_MODEL_LABEL = bandModelIdentity().label;
