/** Interface language only. Never use this preference to select model replies. */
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
  // Saved events can carry the old space-separated name and a release suffix.
  // Normalize display names only; the original event/provenance stays unchanged.
  const branded=String(text).replace(/Perfumer[ -]relax model(?: v[0-9]+(?:\.[0-9]+)*)?/g,RELAX_MODEL_LABEL).replace(/\bMACE\/FIRE\b/g,RELAX_MODEL_LABEL)
    .replace(/^AI converged\./,'Perfumer-relax model converged.');
  if (language !== 'zh') return /\p{Script=Han}/u.test(branded) ? 'The calculation is running.' : branded;
  const known = {
    'Perfumer-relax model pre-relaxation started.': 'Perfumer-relax model 预弛豫已开始。',
    'Perfumer-relax model converged. Preparing real QE DFT relaxation.': 'Perfumer-relax model 已收敛，正在准备真实 QE 弛豫计算。',
    'Waiting for local QE calculation slot…': '正在等待本地 QE 计算资源。',
    'Quantum ESPRESSO pw.x started: actual DFT relax calculation.': 'Quantum ESPRESSO pw.x 已启动，正在执行真实 DFT 弛豫。',
  };
  if (known[branded]) return known[branded];
  let m = branded.match(/^Perfumer-relax model: (\d+)\/(\d+) steps \((fixed|budget)\), max force ([\d.eE+-]+) eV\/A\.$/);
  if (m) return `Perfumer-relax model：已完成 ${m[1]}/${m[2]} 步（${m[3] === 'fixed' ? '固定步数' : '最多步数'}），最大力 ${m[4]} eV/Å。`;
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
  if(name==='generate_material_candidates')return zh?`已生成 ${result.candidate_count??0} 个候选结构，已完成 ${result.screening?.filter(item=>item.screen_status==='predicted').length??0} 项能带预测。`:`Generated ${result.candidate_count??0} candidate structures with ${result.screening?.filter(item=>item.screen_status==='predicted').length??0} band predictions.`;
  if(name==='web_search')return zh?`找到 ${result.results?.length??0} 条网页来源。`:`Found ${result.results?.length??0} web sources.`;
  if(name==='fetch_web_page')return zh?'已读取网页，来源见详情。':'Web page read; source is in the details.';
  if (name === 'inspect_structure') {
    const formula = result.reduced_formula || result.formula;
    if (result.layer_count == null) return zh ? `${formula}：晶胞内 ${result.n_atoms} 个原子；三维晶体（非层状结构）。`
      : `${formula}: ${result.n_atoms} atoms in the cell; a three-dimensional crystal (not layered).`;
    return zh ? `${formula}：晶胞内 ${result.n_atoms} 个原子；${result.layer_count} 个二维层。`
      : `${formula}: ${result.n_atoms} atoms in the cell; ${result.layer_count} two-dimensional layer${result.layer_count === 1 ? '' : 's'}.`;
  }
  if (name === 'build_heterostructure') {
    const h = result.heterostructure || {}, first = h.interfaces?.[0] || {};
    return zh ? `已堆叠 ${h.label || ''}（${h.stacking || ''} 堆叠）：${h.n_atoms ?? '?'} 个原子，层间距 ${n(first.interlayer_distance_A)} Å，真空 ${n(h.vacuum_A)} Å。`
      : `Stacked ${h.label || ''} (${h.stacking || ''} stacking): ${h.n_atoms ?? '?'} atoms, interlayer distance ${n(first.interlayer_distance_A)} Å, vacuum ${n(h.vacuum_A)} Å.`;
  }
  if (name === 'make_supercell') {
    const repeat = (result.preparation?.repeat || []).join('×');
    return zh ? `已建立 ${repeat} 超胞：${result.formula || ''}，${result.n_atoms ?? '?'} 个原子。`
      : `Built a ${repeat} supercell: ${result.formula || ''}, ${result.n_atoms ?? '?'} atoms.`;
  }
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
    // Quantum ESPRESSO starts only after the model phase reaches its force target.
    if (result.refinement_run === false) return (zh ? `Perfumer-relax model 已运行 ${steps} 步，尚未达到受力目标；QE 尚未运行。`
      : `Perfumer-relax model completed ${steps} steps without reaching its force target; QE has not run.`)+movement;
    return (zh ? `Perfumer-relax model 已运行 ${steps} 步；QE ${result.converged ? '已收敛' : '未收敛'}；最终最大力 ${n(result.fmax_final_ev_per_A)} eV/Å。`
      : `Perfumer-relax model completed ${steps} steps; QE ${result.converged ? 'converged' : 'not converged'}; final maximum force ${n(result.fmax_final_ev_per_A)} eV/Å.`)+movement;
  }
  if (name === 'predict_band_structure') {
    return recordedBandLabel(result.model_version)+(zh?'：':': ')+bandAnalysisSummary(result,language);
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
  // Named causes first: these codes come from the calculation tools and from the model service.
  for (const [pattern, text] of CODED_ERRORS) if (pattern.test(message)) return text;
  if (/cancel|取消/i.test(message)) return '计算已取消。';
  if (/checkpoint|SHA256/i.test(message)) return '模型文件缺失或校验失败，请查看原始错误记录。';
  if (/verification evidence|final force|structure.*(?:differs|changed)|saved.*geometry/i.test(message)) return '结构或 QE 收敛证据未通过校验，已停止使用该结果。';
  if (/QE.*(?:not.*converg|convergence.*not)/i.test(message)) return 'QE 尚未通过收敛验证，后续能带预测已停止。';
  if (/pseudopotential/i.test(message)) return 'QE 赝势配置或校验失败，请查看原始错误记录。';
  // The bundled local model (portable installs) has its own restart advice; any other service is the user's endpoint.
  if (/Cannot reach (?:the )?local (?:Ollama|model)|Ollama.*(?:fetch failed|ECONN)/i.test(message)) return '无法连接本地 LLM 服务（127.0.0.1:8262）。请重新运行桌面的启动快捷方式以恢复服务，再发送任务。';
  if (/LLM_CONNECTION_ERROR/.test(message)) return '无法连接模型服务。请在“模型接入”中检查接口地址和服务是否在运行，然后重新发送。';
  if (/SHELL_NETWORK_BLOCKED|本轮用户没有明确要求联网|请使用本轮已授权的 web_search|current user request did not explicitly authorize online access|Do not bypass them with bash/i.test(message)) return '联网操作已停止。只有本轮明确要求联网时才启用网页查询，请通过专用联网工具读取公开网页。';
  if (/repeated.*(?:tool|result)|tool.*(?:repeated|loop)|no.progress|连续得到.*相同结果|未取得进展/i.test(message)) return '工具连续返回相同结果，已停止重复尝试。请检查运行记录中的地址或输入条件。';
  if (/timed? out|timeout/i.test(message)) return '请求或计算超时。请查看原始数据中的执行阶段和错误详情后重试。';
  if (/ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|fetch failed|not responding|connection (?:refused|reset|error|failed)|network error|socket hang up/i.test(message)) return '无法连接模型服务，请检查接口地址、网络和服务状态后重试。';
  if (/上下文|当前请求|请先在设置/.test(message) && !/[a-z]{4,}\s+[a-z]{4,}/i.test(message)) return message;
  // An unknown cause is shown as it was reported instead of being hidden behind a general sentence.
  const original = message.replace(/\s+/g, ' ').trim().slice(0, 240);
  return '请求执行失败' + (original ? '：' + original : '，原始错误已保存在结果数据中。');
}

const CODED_ERRORS = [
  [/QE_NOT_INSTALLED/, '这台电脑尚未安装 Quantum ESPRESSO，无法进行结构弛豫。请在“设置 > 依赖与模型”中安装；不弛豫也可以直接预测能带。'],
  [/QE_LAUNCH_FAILED/, 'Quantum ESPRESSO 没有启动，或在第一步之前停止。请在“设置 > 依赖与模型”中检查安装。'],
  [/BAND_CELL_TOO_SMALL/, '这个晶胞的价电子少于 12 个（占据带不足 6 条），能带模型无法预测；可以改用更大的晶胞（超胞）。'],
  [/PARTIAL_OCCUPANCY/, '结构中有部分占位（无序）的位点。请提供每个位点只有一个完整原子的有序结构或超胞。'],
  [/ATOMS_OVERLAP/, '结构中有原子位置重叠。请检查坐标是否为分数坐标，以及晶格矢量的单位是否为 Å。'],
  [/XYZ_NO_LATTICE/, 'XYZ 文件没有晶格信息。请使用带 Lattice= 的扩展 XYZ，或提供 CIF / POSCAR。'],
  [/STRUCTURE_NOT_FOUND/, '没有找到这个结构文件。请上传结构文件，或通过材料库检索。'],
  [/STRUCTURE_FILE|STRUCTURE_JSON|QE_INPUT/, '结构文件无法读取。支持 CIF、POSCAR/CONTCAR、带晶格的扩展 XYZ、XSF、Quantum ESPRESSO 输入或输出，以及 JSON。'],
  [/HETERO_LATTICE/, '各层的面内晶格在允许的应变范围内无法匹配，未能堆叠。'],
  [/HETERO_LAYER/, '所给结构不是二维层或层状晶体，无法用于堆叠。'],
  [/HETERO_/, '异质结堆叠参数有误，详情见运行过程中的错误记录。'],
  [/KPATH/, 'k 点路径无法识别。可以写成 Γ-M-K-Γ、带分数坐标的点，或 Quantum ESPRESSO 的 K_POINTS crystal_b 块。'],
  [/SUPERCELL/, '超胞参数有误：repeat 需要三个 1–8 的整数，例如 [2, 2, 1]。'],
  [/Insufficient available memory/, '可用内存不足，计算没有启动。请关闭其他占用内存的程序后重试；这与结构大小无关。'],
  [/needs about [\d.]+ GB of memory; [\d.]+ GB is available to the calculation/, '这个晶胞的计算需要的内存超过了现在可用于计算的内存。请关闭其他占用内存的程序，或改用更小的晶胞。'],
  [/Scientific resource wait|Scientific queue is full/, '另一项计算仍在运行，本次计算等待超时。请等它结束后再试。'],
  [/LLM_CONTEXT_TOO_SMALL|context length .*(?:too small|below)/i, '上下文长度设置过小，请在“模型接入”中调大后重试。'],
  [/\b401\b|invalid.{0,12}api.?key|incorrect api key|unauthorized|authentication (?:failed|error)/i, '模型服务拒绝了请求（401）：请检查 API 密钥。'],
  [/\b403\b|\bforbidden\b/i, '模型服务拒绝了请求（403）：当前密钥没有访问该模型的权限。'],
  [/\b404\b|model.{0,24}(?:not found|does not exist)|no such model/i, '模型服务返回 404：请检查模型名称和接口地址。'],
  [/\b429\b|rate.?limit|quota|insufficient.{0,10}(?:balance|credit|quota)/i, '模型服务返回 429：请求过于频繁或额度不足，请稍后重试或检查账户额度。'],
  [/\b(?:500|502|503|504|529)\b|overloaded|service unavailable|bad gateway/i, '模型服务暂时不可用，请稍后重试。'],
];

const fileText = {
  'prepared_monolayer.cif': ['Prepared monolayer CIF (before relaxation)', 'Crystal structure for VESTA, ASE and other crystallographic tools'],
  'prepared_monolayer.vasp': ['Prepared monolayer POSCAR (before relaxation)', 'VASP 5 POSCAR format with fractional coordinates; rename to POSCAR for VASP'],
  'prepared_monolayer.json': ['Prepared monolayer JSON (before relaxation)', 'Cell, coordinates and periodicity flags for importing into the agent'],
  'heterostructure.cif': ['Stacked heterostructure CIF (before relaxation)', 'Crystal structure for VESTA, ASE and other crystallographic tools'],
  'heterostructure.vasp': ['Stacked heterostructure POSCAR (before relaxation)', 'VASP 5 POSCAR format with fractional coordinates; rename to POSCAR for VASP'],
  'heterostructure.json': ['Stacked heterostructure JSON (before relaxation)', 'Cell, coordinates, layers and stacking for importing into the agent'],
  'supercell.cif': ['Supercell CIF', 'Crystal structure for VESTA, ASE and other crystallographic tools'],
  'supercell.vasp': ['Supercell POSCAR', 'VASP 5 POSCAR format with fractional coordinates; rename to POSCAR for VASP'],
  'supercell.json': ['Supercell JSON', 'Cell, coordinates and periodicity flags for importing into the agent'],
  'qe_relaxed_structure.cif': ['Final QE-relaxed structure CIF', 'Crystal structure for VESTA, ASE and other crystallographic tools'],
  'qe_relaxed_structure.vasp': ['Final QE-relaxed structure POSCAR', 'VASP 5 POSCAR format with fractional coordinates; rename to POSCAR for VASP'],
  'qe_relaxed_structure.json': ['Final QE-relaxed structure JSON', 'Cell, coordinates and periodicity flags for importing into the agent'],
  'unverified_candidate_structure.cif': ['Relaxed structure CIF (QE not converged)', 'Last recorded crystal geometry'],
  'unverified_candidate_structure.vasp': ['Relaxed structure POSCAR (QE not converged)', 'Last recorded geometry in VASP 5 POSCAR format'],
  'unverified_candidate_structure.json': ['Relaxed structure JSON (QE not converged)', 'Cell, coordinates and periodicity flags'],
  'relaxation_trajectory.csv': ['Relaxation trajectory CSV', 'Recorded energies and maximum atomic forces for each phase'],
  'relaxation_result.json': ['Complete relaxation result JSON', 'Convergence, settings, trajectories and structures'],
  'atomic_displacements.csv': ['Atomic displacement vectors CSV', 'Per-atom endpoint positions, minimum-image Cartesian displacement, distance and unit direction for each recorded phase'],
  'atomic_displacements.json': ['Atomic displacement analysis JSON', 'Endpoint vectors, phase summaries and recorded optimization trends'],
  'atomic_motion_trajectory.csv': ['Recorded atom positions CSV', 'Saved optimization frames by phase, step and atom index'],
  'atomic_motion_trajectory.json': ['Recorded atom positions JSON', 'Saved optimization frames and their coordinate convention'],
  'qe.in': ['QE input', 'Actual pw.x relaxation input'],
  'qe.out': ['QE output log', 'Recorded energies, forces and convergence information'],
  'run-settings.json': ['QE settings JSON', 'Pseudopotentials, cutoffs, k-point grid and runtime settings'],
  'ml_bands.csv': ['Perfumer-band model data CSV', 'Original prediction samples; path-distance units and calculation details are in the JSON'],
  'ml_bands.json': ['Complete Perfumer-band model result JSON', 'k-path, energies, analysis, input geometry and model target conditions'],
  'reused_model_input.json': ['Reused material-library input JSON', 'Original structure, full k path and recorded MP/VASP input conditions'],
};

const fileTextZh = {
  'prepared_monolayer.cif': ['制备后的单层结构 CIF（弛豫前）', '可用于 VESTA、ASE 等工具的晶体结构'],
  'prepared_monolayer.vasp': ['制备后的单层结构 POSCAR（弛豫前）', 'VASP 5 分数坐标格式；用于 VASP 时请将文件名改为 POSCAR'],
  'prepared_monolayer.json': ['制备后的单层结构 JSON（弛豫前）', '晶胞、坐标和周期性设置，可重新导入'],
  'heterostructure.cif': ['堆叠后的异质结 CIF（弛豫前）', '可用于 VESTA、ASE 等工具的晶体结构'],
  'heterostructure.vasp': ['堆叠后的异质结 POSCAR（弛豫前）', 'VASP 5 分数坐标格式；用于 VASP 时请将文件名改为 POSCAR'],
  'heterostructure.json': ['堆叠后的异质结 JSON（弛豫前）', '晶胞、坐标、各层与堆叠方式，可重新导入'],
  'supercell.cif': ['超胞 CIF', '可用于 VESTA、ASE 等工具的晶体结构'],
  'supercell.vasp': ['超胞 POSCAR', 'VASP 5 分数坐标格式；用于 VASP 时请将文件名改为 POSCAR'],
  'supercell.json': ['超胞 JSON', '晶胞、坐标和周期性设置，可重新导入'],
  'qe_relaxed_structure.cif': ['QE 弛豫后的最终结构 CIF', '可用于 VESTA、ASE 等工具的晶体结构'],
  'qe_relaxed_structure.vasp': ['QE 弛豫后的最终结构 POSCAR', 'VASP 5 分数坐标格式；用于 VASP 时请将文件名改为 POSCAR'],
  'qe_relaxed_structure.json': ['QE 弛豫后的最终结构 JSON', '晶胞、坐标和周期性设置，可重新导入'],
  'unverified_candidate_structure.cif': ['弛豫结构 CIF（QE 未收敛）', '最后记录的晶体结构'],
  'unverified_candidate_structure.vasp': ['弛豫结构 POSCAR（QE 未收敛）', '以 VASP 5 格式记录的最后结构'],
  'unverified_candidate_structure.json': ['弛豫结构 JSON（QE 未收敛）', '晶胞、坐标和周期性设置'],
  'relaxation_trajectory.csv': ['弛豫轨迹 CSV', '各计算阶段逐步记录的能量与最大原子力'],
  'relaxation_result.json': ['完整弛豫结果 JSON', '收敛状态、计算设置、轨迹和结构'],
  'atomic_displacements.csv': ['原子位移向量 CSV', '各阶段每个原子的端点位置、最小镜像笛卡尔位移、距离和单位方向'],
  'atomic_displacements.json': ['原子位移分析 JSON', '端点向量、阶段摘要及实际优化趋势'],
  'atomic_motion_trajectory.csv': ['已记录的原子坐标 CSV', '按阶段、优化步和原子序号保存的坐标'],
  'atomic_motion_trajectory.json': ['已记录的原子坐标 JSON', '保存的优化帧和坐标约定'],
  'qe.in': ['QE 输入文件', '实际使用的 pw.x 弛豫输入'],
  'qe.out': ['QE 输出日志', '实际记录的能量、受力和收敛信息'],
  'run-settings.json': ['QE 计算设置 JSON', '赝势、截断能、k 点网格及运行设置'],
  'ml_bands.csv': ['Perfumer-band model 能带数据 CSV', '原始预测采样点；路径距离单位与计算详情见 JSON'],
  'ml_bands.json': ['Perfumer-band model 完整结果 JSON', 'k 路径、能量、分析、输入结构与模型目标条件'],
  'reused_model_input.json': ['复用的材料库输入 JSON', '原始结构、完整 k 路径与记录的 MP/VASP 输入条件'],
};

function recordedBandLabel() {return BAND_MODEL_LABEL;}
export function localizeDownload(file, language) {
  if(file.filename==='ml_bands.csv'&&(file.data_source==='legacy_smoothed_unrecoverable'
    ||/历史平滑|原始预测不可恢复|legacy smoothed|raw predictions? (?:cannot|unavailable)/i.test((file.label||'')+' '+(file.description||''))))
    return {...file,...(language==='zh'?{label:'Perfumer-band model 历史平滑数据 CSV',description:'历史保存的平滑数据；缺少原始采样点'}
      :{label:'Perfumer-band model legacy smoothed CSV',description:'Historical saved smoothed values; original samples are unavailable'})};
  if(/^(?:parent\.(?:json|cif|vasp)|candidate-\d+(?:-bands)?\.(?:json|cif|vasp)|screening\.csv|request\.json|result\.json)$/.test(file.filename||'')&&String(file.path||'').startsWith('candidate-runs/')){
    const zh=language==='zh';
    const label=file.filename==='screening.csv'?(zh?'候选能带筛选表':'Candidate band screening table'):file.filename==='request.json'?(zh?'标准生成输入 JSON':'Standard generation input JSON'):file.filename==='result.json'?(zh?'完整候选输出 JSON':'Complete candidate output JSON'):file.filename.startsWith('parent.')?(zh?'母结构':'Parent structure'):file.filename.includes('-bands')?(zh?'候选能带完整输出':'Complete candidate band output'):(zh?'虚拟候选结构':'Virtual candidate structure');
    return {...file,label,description:zh?'候选结构与模型预测；JSON 保留原子顺序及周期性。':'Candidate structures and model predictions; JSON preserves site order and periodicity.'};
  }
  if (language === 'zh') {
    const [label, description] = fileTextZh[file.filename] || [file.filename, '已记录的计算文件'];
    return {...file, label:label.replace('Perfumer-band model',recordedBandLabel(file.model_version||'unknown')), description};
  }
  const [label, description] = fileText[file.filename] || [file.filename, 'Recorded calculation file'];
  return {...file, label:label.replace('Perfumer-band model',recordedBandLabel(file.model_version||'unknown')), description};
}
export const RELAX_MODEL_LABEL = 'Perfumer-relax model';
export const BAND_MODEL_LABEL = 'Perfumer-band model';
