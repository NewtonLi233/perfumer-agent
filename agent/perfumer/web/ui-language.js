/* Interface controls use the UI locale; assistant text keeps its own reply locale. */
(() => {
  const pick=(zh,en)=>uiLanguage==='zh'?chineseText(zh):en;
  const labels={
    newChat:['新对话','New chat'],memory:['记忆与文件','Memory and files'],import:['导入会话','Import conversation'],
    showcase:['历史示例 — GeSi','Historical example — GeSi'],demo:['运行演示','Run live demo'],settings:['设置','Settings'],
    workspace:['材料计算工作台','MATERIALS WORKSPACE'],provenance:['模型与结构来源','Model and geometry provenance'],
    llmSettings:['模型接入','LLM connection'],conversationSettings:['上下文与会话记忆','Context and conversation memory'],
    calculationSettings:['计算协议','Calculation settings'],appearanceSettings:['语言与绘图','Language and plots'],
    materialLibrary:['材料输入库','Material input library'],
    artifacts:['计算结果','Results'],send:['发送','Send'],bandTab:['能带','Band structure'],structureTab:['晶体结构','Crystal structure'],
    relaxTab:['弛豫','Relaxation'],dataTab:['原始数据','Raw data'],
    bandHelp:['Perfumer lr1e4 预测能带，单位 eV。双自旋结果可切换通道；不含显式 SOC，路径断点不连接。','Bands predicted by Perfumer lr1e4, in eV. Select a channel for two-spin results; no explicit SOC and no connections across path discontinuities.'],
    bandSpin:['自旋通道','Spin channel'],
    structureHelp:['拖动旋转，滚轮缩放。原子颜色遵循 CPK 约定。','Drag to rotate and scroll to zoom. Atom colours follow the CPK convention.'],
    relaxHelp:['能量变化分别来自 Perfumer relax model 和 Quantum ESPRESSO。各阶段以自身起始能量为零点，两个模型的绝对能量不可直接比较。','Energy changes from Perfumer relax model and Quantum ESPRESSO. Each phase uses its own starting energy as zero; their absolute energy references are not comparable.'],
    settingsHelp:['使用本地 27B Q4 模型，或接入你的 OpenAI 兼容接口。','Use the local 27B Q4 model or connect your own OpenAI-compatible endpoint.'],
    builtin:['本机模型','Local model'],baseURL:['接口地址','Base URL'],apiKey:['接口密钥','API key'],model:['模型名称','Model name'],
    tokenField:['输出上限参数','Output limit parameter'],
    usage:['请求流式用量统计','Request streaming usage'],
    uiLanguage:['界面语言','Interface language'],english:['英文','English'],chinese:['中文','Chinese'],
    replyLanguageHelp:['仅更改界面，回答跟随提问语言。','Interface only; replies follow your question’s language.'],
    smoothing:['平滑曲线连接','Smooth curve connections'],smoothingHelp:['仅平滑显示，原始数值和下载数据不变。','Smooths the display; original values and downloads stay unchanged.'],
    context:['上下文长度（词元）','Context length (tokens)'],default16:['16K · 16,384（默认）','16K · 16,384 (default)'],
    contextHelp:['输入与输出共用此预算，下一轮生效。','Input and output share this budget. Applies from the next turn.'],
    output:['单次回答上限','Response limit'],
    defaultOutput:['2,048（默认）','2,048 (default)'],largeOutput:['8,192（需更大上下文）','8,192 (requires a larger context)'],
    compact:['自动整理较早对话','Automatically condense earlier turns'],
    persistentMemory:['使用会话记忆','Use conversation memory'],
    steps:['Perfumer relax model 步数（1–500）','Perfumer relax model steps (1–500)'],
    mode:['执行方式','Execution mode'],fixed:['固定步数（完成全部步数）','Fixed steps (complete all steps)'],
    budget:['最多步数（收敛即停止）','Step limit (stop at convergence)'],
    relaxSettingsHelp:['Perfumer relax model 收敛后运行真实 Quantum ESPRESSO 弛豫，计算结束后输出最终结果。设置从下一次计算生效。','After Perfumer relax model converges, real Quantum ESPRESSO relaxation runs and the final result is returned. Settings apply to the next calculation.'],
    cancel:['取消','Cancel'],save:['保存','Save'],
    deleteTitle:['永久删除此会话？','Permanently delete conversation?'],permanentDelete:['永久删除','Permanently delete'],
    deleteWarning:['这会永久删除该会话及其记忆、上传文件和计算结果，无法恢复。','This permanently deletes the conversation, its memory, uploaded files and calculation results. This cannot be undone.'],
  };
  function apply(){
    if(document.documentElement)document.documentElement.lang=uiLanguage;
    document.querySelectorAll('[data-ui]').forEach(node=>{
      const value=labels[node.getAttribute('data-ui')];if(value)node.textContent=pick(...value);
    });
    for(const [selector,attribute,zh,en] of [
      ['#sbCollapse','title','收起侧栏','Hide sidebar'],['#sbToggle','title','会话列表','Conversations'],
      ['#panelReopen','title','显示计算结果','Show results'],['#panelClose','title','隐藏计算结果','Hide results'],
      ['#btnAttach','title','上传结构文件（JSON、CIF、POSCAR、XYZ），也可拖入聊天区','Upload a structure file (JSON, CIF, POSCAR, XYZ), or drop it into the chat'],
      ['#inp','placeholder','描述计算需求，或上传晶体结构…','Describe a calculation or upload a structure…'],
    ])document.querySelector(selector)?.setAttribute(attribute,pick(zh,en));
  }
  function brandText(value,language=uiLanguage){
    const branded=String(value).replace(/(?<![\w./\\-])(?:AI[- /]?MACE|MACE)(?:\s*\/\s*FIRE)?(?:\s+(?:model|模型))?(?![\w./\\-])/gi,'Perfumer relax model')
      .replace(/(?<![\w./\\-])(?:AI relax model|AI relax 模型|AI 弛豫模型|机器学习弛豫模型)(?![\w./\\-])/gi,'Perfumer relax model')
      .replace(/(?<![\w./\\-])(?:ML band model|ML pointwise[ -]model|pointwise band model|pointwise[ -]model|机器学习能带模型|ML 能带模型|ML\s*逐点模型)(?![\w./\\-])/gi,'Perfumer band model');
    return language==='zh'?chineseText(branded):branded;
  }
  function brandAssistant(root,language='en'){
    if(!root||!document.createTreeWalker)return;
    const walker=document.createTreeWalker(root,4);let node;
    while((node=walker.nextNode())){
      if(node.parentElement?.closest('pre,code,a,script,style'))continue;
      node.nodeValue=brandText(node.nodeValue,language);
    }
  }
  function progress(value){
    const original=String(value||'');let match;
    if((match=original.match(/(?:MACE\/FIRE|Perfumer relax model)(?:：已完成 |:\s*)(\d+)\/(\d+).*?(?:max force|最大力)\s*([\d.eE+-]+)/)))
      return pick(`Perfumer relax model：${match[1]}/${match[2]} 步，最大力 ${match[3]} eV/Å。`,`Perfumer relax model: ${match[1]}/${match[2]} steps, maximum force ${match[3]} eV/Å.`);
    if((match=original.match(/QE (?:ionic evaluation |第 )(\d+).*?(?:total energy\s*=|总能量)\s*([\d.eE+-]+)/)))
      return pick(`Quantum ESPRESSO：第 ${match[1]} 次能量评估，${match[2]} Ry。`,`Quantum ESPRESSO: energy evaluation ${match[1]}, ${match[2]} Ry.`);
    if(/pre-relaxation started|预弛豫已开始/.test(original))return pick('Perfumer relax model 已开始。','Perfumer relax model started.');
    if(/Preparing real QE|正在准备真实 QE/.test(original))return pick('Perfumer relax model 已收敛，正在准备 Quantum ESPRESSO。','Perfumer relax model converged; preparing Quantum ESPRESSO.');
    if(/Waiting for local QE|等待本地 QE/.test(original))return pick('正在等待本地 Quantum ESPRESSO 计算资源。','Waiting for local Quantum ESPRESSO resources.');
    if(/pw\.x started|pw\.x 已启动/.test(original))return pick('Quantum ESPRESSO 已启动，正在执行真实弛豫。','Quantum ESPRESSO started; running real relaxation.');
    if(/^[\s\S]*[\u4e00-\u9fff]/.test(original))return uiLanguage==='zh'?brandText(original):'Calculation in progress.';
    return uiLanguage==='en'?brandText(original):'计算正在进行。';
  }
  function toolSummary(event){
    if(event.isError)return pick('执行失败；展开查看记录。','Failed; expand to view the record.');
    const r=event.result||{},number=value=>Number.isFinite(value)?Number(value.toPrecision(6)):pick('未获得','unavailable');
    if(event.name==='search_material_library')return pick(`找到 ${r.total??0} 条候选输入。`,`Found ${r.total??0} candidate inputs.`);
    if(event.name==='load_material_library_structure')return pick('结构已载入当前会话。','Structure loaded into this conversation.');
    if(event.name==='web_search')return pick(`找到 ${r.results?.length??0} 条网页来源。`,`Found ${r.results?.length??0} web sources.`);
    if(event.name==='fetch_web_page')return pick('已读取网页，来源见详情。','Web page read; source is in the details.');
    if(['relax_structure','continue_relax'].includes(event.name))return pick(
      `Perfumer relax model：${r.phases?.[0]?.steps??0} 步；Quantum ESPRESSO ${r.qe&&r.converged?'已收敛':'尚未通过收敛验证'}；最大力 ${number(r.fmax_final_ev_per_A)} eV/Å。`,
      `Perfumer relax model: ${r.phases?.[0]?.steps??0} steps; Quantum ESPRESSO ${r.qe&&r.converged?'converged':'convergence unverified'}; maximum force ${number(r.fmax_final_ev_per_A)} eV/Å.`);
    if(event.name==='predict_band_structure')return r.convention==='fermi'?
      pick(`Perfumer band model：${number(r.analysis?.n_bands_crossing_fermi)} 条能带穿过费米能级。`,`Perfumer band model: ${number(r.analysis?.n_bands_crossing_fermi)} bands cross the Fermi level.`):
      pick(`Perfumer band model：预测带隙 ${number(r.analysis?.band_gap_ev)} eV。`,`Perfumer band model: predicted gap ${number(r.analysis?.band_gap_ev)} eV.`);
    if(event.name==='inspect_structure')return pick(`${r.formula||''}：${r.n_atoms??'?'} 个原子；${r.layer_count??'?'} 层。`,`${r.formula||''}: ${r.n_atoms??'?'} atoms; ${r.layer_count??'?'} layers.`);
    if(event.name==='prepare_structure')return pick(`单层制备：${r.preparation?.source_atoms??'?'} → ${r.preparation?.result_atoms??'?'} 个原子。`,`Monolayer prepared: ${r.preparation?.source_atoms??'?'} → ${r.preparation?.result_atoms??'?'} atoms.`);
    return pick('已完成；展开查看记录。','Completed; expand to view the record.');
  }
  window.PerfumerUI={apply,brandText,brandAssistant,progress,toolSummary};
  apply();
})();
