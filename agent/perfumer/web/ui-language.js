/* Interface controls use the UI locale; assistant text keeps its own reply locale. */
(() => {
  const pick=(zh,en)=>uiLanguage==='zh'?chineseText(zh):en;
  const labels={
    materialsProject:['Materials Project','Materials Project'],materialsProjectEnabled:['启用 Materials Project API','Enable Materials Project API'],materialsProjectKey:['Materials Project API 密钥','Materials Project API key'],materialsProjectClear:['删除已保存的 Materials Project API 密钥','Remove saved Materials Project API key'],materialsProjectTest:['测试 Materials Project','Test Materials Project'],
    materialsProjectHelp:['按化学式或 mp-ID 查询公开晶体结构。测试使用当前输入或已保存的密钥读取 mp-149，不发送对话与文件。保存不会测试 API。启用后可按要求进行在线查询。','Queries public structures by formula or mp-ID. Test reads mp-149 using the entered or saved key; no conversation or files are sent. Saving does not test the API. Enable this service for requested online lookups.'],
    webTools:['可选网络研究','Optional web research'],webToolsHelp:['按需启用任一服务。两项均可跳过，稍后再配置。','Enable either service when useful. You can skip both and configure them later.'],
    webSearch:['Google Search（使用 Google API）','Google Search (using the Google API)'],googleKey:['Google API 密钥','Google API key'],googleClear:['删除已保存的 Google API 密钥','Remove saved Google API key'],googleAdvanced:['Google Search 模型','Google Search model'],googleModel:['Gemini 模型 ID','Gemini model ID'],webFetch:['读取公开网页','Read public web pages'],
    webPermission:['启用后，助手可在对话研究中调用对应服务。Google Search 使用单独的 API 密钥，可能产生费用。保存不会发起网络测试；当前请求明确要求离线时不联网。','Enabling a service permits research during chats. Google Search uses its own API key and may incur charges. Saving does not send a network test; an explicit offline request stays offline.'],
    newChat:['新对话','New chat'],memory:['记忆与文件','Memory and files'],import:['导入会话','Import conversation'],
    settings:['设置','Settings'],dependencies:['依赖与模型','Dependencies & models'],
    workspace:['材料计算工作台','MATERIALS WORKSPACE'],provenance:['模型与结构来源','Model and geometry provenance'],
    llmSettings:['模型接入','LLM connection'],conversationSettings:['上下文与会话记忆','Context and conversation memory'],
    calculationSettings:['计算协议','Calculation settings'],languageSettings:['语言','Language'],plotDisplay:['曲线显示','Plot display'],
    materialLibrary:['材料输入库','Material input library'],
    artifacts:['计算结果','Results'],send:['发送','Send'],bandTab:['能带','Band structure'],structureTab:['晶体结构','Crystal structure'],
    relaxTab:['弛豫','Relaxation'],dataTab:['原始数据','Raw data'],
    bandHelp:['Perfumer-band model 预测能带，单位 eV。双自旋结果可切换通道，路径断点不连接。','Bands predicted by Perfumer-band model, in eV. Select a channel for two-spin results; path discontinuities remain separate.'],
    bandSpin:['自旋通道','Spin channel'],
    structureHelp:['拖动旋转，滚轮缩放。原子颜色遵循 CPK 约定。','Drag to rotate and scroll to zoom. Atom colours follow the CPK convention.'],
    relaxHelp:['能量变化分别来自 Perfumer-relax model 和 Quantum ESPRESSO。各阶段以自身起始能量为零点，两个模型的绝对能量不可直接比较。','Energy changes from Perfumer-relax model and Quantum ESPRESSO. Each phase uses its own starting energy as zero; their absolute energy references are not comparable.'],
    settingsHelp:['接入你的 OpenAI 兼容接口，或本机运行的模型服务。','Connect your own OpenAI-compatible endpoint or a model service running on this computer.'],
    builtin:['本机模型','Local model'],baseURL:['接口地址','Base URL'],apiKey:['接口密钥','API key'],model:['模型名称','Model name'],
    provider:['服务商','Provider'],customProvider:['自定义 / OpenAI 兼容','Custom / OpenAI-compatible'],
    about:['关于 Perfumer','About Perfumer'],firstSetup:['首次配置','First-time setup'],testConnection:['测试连接','Test connection'],
    personalDataFolder:['个人数据文件夹','Personal data folder'],openFolder:['打开文件夹','Open folder'],changeFolder:['更改文件夹','Change folder'],
    existingLocalService:['已有本机服务','Existing local service'],
    existingLocalHelp:['连接正在运行的 Ollama 或其他 OpenAI 兼容服务，在下方填写已有模型 ID。','Connect Ollama or another running OpenAI-compatible service. Enter its existing model ID below.'],
    testConnectionHelp:['使用当前设置发送一条简短测试消息，可能产生少量 API 费用。不会发送对话或文件。','Sends one short test message using these settings. It may incur a small API charge. No conversation or files are sent.'],
    tokenField:['输出上限参数','Output limit parameter'],
    usage:['请求流式用量统计','Request streaming usage'],
    uiLanguage:['界面语言','Interface language'],english:['英文','English'],chinese:['中文','Chinese'],
    smoothing:['平滑曲线连接','Smooth curve connections'],smoothingHelp:['仅平滑显示，原始数值和下载数据不变。','Smooths the display; original values and downloads stay unchanged.'],
    context:['上下文长度（词元）','Context length (tokens)'],default128:['128K · 131,072（默认）','128K · 131,072 (default)'],
    taskBudgetHelp:['每个 AI 任务默认最多 256 次模型请求、累计 8 亿预算 token。缺失用量按保守估计预留；下一次请求无法纳入额度时停止。结果保留，继续必须主动增加额度。','Each AI task allows up to 256 model requests and 800 million cumulative budget tokens. Missing usage is conservatively reserved; a request that cannot fit is stopped. Results remain saved, and continuing requires an explicit new allowance.'],
    contextMode:['上下文模式','Context mode'],contextAuto:['自动 — 检测模型容量','Automatic — detect model capacity'],contextManual:['手动容量','Manual capacity'],
    contextHelp:['此处是单次请求的输入与输出容量，预留 4,096 词元空间；不是任务累计消耗上限。任务另有请求次数与累计 token 预算。自动检测失败时回退到 128K，需自行核实。下一次请求生效。','This is the input and output capacity of one request, with a 4,096-token reserve; it is not a cumulative spending limit. Tasks have separate request and token budgets. Auto falls back to 128K when capacity is unavailable. Applies to the next request.'],
    output:['单次回答上限','Response limit'],
    defaultOutput:['8,192（默认）','8,192 (default)'],largeOutput:['更大输出需要足够上下文','Larger output requires sufficient context'],
    compact:['自动整理较早对话','Automatically condense earlier turns'],
    persistentMemory:['使用会话记忆','Use conversation memory'],
    steps:['Perfumer-relax model 步数（1–500）','Perfumer-relax model steps (1–500)'],
    mode:['执行方式','Execution mode'],fixed:['固定步数（完成全部步数）','Fixed steps (complete all steps)'],
    budget:['最多步数（收敛即停止）','Step limit (stop at convergence)'],
    relaxSettingsHelp:['Perfumer-relax model 收敛后运行真实 Quantum ESPRESSO 弛豫，计算结束后输出最终结果。设置从下一次计算生效。','After Perfumer-relax model converges, real Quantum ESPRESSO relaxation runs and the final result is returned. Settings apply to the next calculation.'],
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
      ['#sbCollapse','title','收起侧栏','Hide sidebar'],['#sbToggle','title','显示或隐藏侧栏（Ctrl+B）','Show or hide the sidebar (Ctrl+B)'],['#hdrNew','title','新对话（Ctrl+N）','New chat (Ctrl+N)'],
      ['#panelReopen','title','显示计算结果（Ctrl+.）','Show results (Ctrl+.)'],['#panelClose','title','隐藏计算结果（Ctrl+.）','Hide results (Ctrl+.)'],
      ['#btnAttach','title','上传结构文件（CIF、POSCAR、XYZ、XSF、QE 输入/输出、JSON），也可拖入聊天区','Upload a structure file (CIF, POSCAR, XYZ, XSF, QE input or output, JSON), or drop it into the chat'],
      ['#cf_model','placeholder','输入服务商提供的模型 ID','Enter your provider’s model ID'],
      ['#inp','placeholder','描述计算需求，或上传晶体结构…','Describe a calculation or upload a structure…'],
    ]){const node=document.querySelector(selector);node?.setAttribute(attribute,pick(zh,en));if(attribute==='title')node?.setAttribute('aria-label',pick(zh,en));}
    document.querySelectorAll('.dialog-close').forEach(node=>{node.title=pick('关闭','Close');node.setAttribute('aria-label',node.title);});
    document.querySelector('#bandSpin')?.setAttribute('aria-label',pick('自旋通道','Spin channel'));
    window.PerfumerWorkspace?.refreshLabels();
    window.PerfumerSettingsTabs?.refresh();
    if(typeof refreshResultPicker==='function')refreshResultPicker();
    if(typeof refreshGoogleKeyStatus==='function')refreshGoogleKeyStatus();
    if(typeof refreshMaterialsProjectKeyStatus==='function')refreshMaterialsProjectKeyStatus();
  }
  function brandText(value,language=uiLanguage){
    const branded=String(value).replace(/(?<![\w./\\-])pooled_point[\w.-]*(?![\w./\\-])/gi,'Perfumer-band model').replace(/(?<![\w./\\-])(?:AI[- /]?MACE|MACE)(?:\s*\/\s*FIRE)?(?:\s+(?:model|模型))?(?![\w./\\-])/gi,'Perfumer-relax model')
      .replace(/(?<![\w./\\-])(?:AI relax model|AI relax 模型|AI 弛豫模型|机器学习弛豫模型)(?![\w./\\-])/gi,'Perfumer-relax model')
      .replace(/(?<![\w./\\-])(?:Perfumer[- ]relax model|Perfumer 弛豫模型)(?:\s+v\d+(?:\.\d+)*)?(?![\w./\\-])/gi,'Perfumer-relax model')
      .replace(/(?<![\w./\\-])Perfumer[- ]band model(?:\s+v\d+(?:\.\d+)*)?(?![\w./\\-])/gi,'Perfumer-band model')
      .replace(/(?<![\w./\\-])(?:ML band model|ML pointwise[ -]model|pointwise band model|pointwise[ -]model|机器学习能带模型|ML 能带模型|ML\s*逐点模型)(?![\w./\\-])/gi,'Perfumer-band model');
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
    if((match=original.match(/(?:MACE\/FIRE|Perfumer[- ]relax model(?: v[0-9.]+)?)(?:：已完成 |:\s*)(\d+)\/(\d+).*?(?:max force|最大力)\s*([\d.eE+-]+)/)))
      return pick(`Perfumer-relax model：${match[1]}/${match[2]} 步，最大力 ${match[3]} eV/Å。`,`Perfumer-relax model: ${match[1]}/${match[2]} steps, maximum force ${match[3]} eV/Å.`);
    if((match=original.match(/QE (?:ionic evaluation |第 )(\d+).*?(?:total energy\s*=|总能量)\s*([\d.eE+-]+)/)))
      return pick(`Quantum ESPRESSO：第 ${match[1]} 次能量评估，${match[2]} Ry。`,`Quantum ESPRESSO: energy evaluation ${match[1]}, ${match[2]} Ry.`);
    if((match=original.match(/(?:Monolayer prepared|单层制备完成)[:：]\s*(\d+)\s*(?:->|→)\s*(\d+)/)))
      return pick(`单层制备完成：${match[1]} → ${match[2]} 个原子。`,`Monolayer prepared: ${match[1]} → ${match[2]} atoms.`);
    if(/pre-relaxation started|预弛豫已开始/.test(original))return pick('Perfumer-relax model 已开始。','Perfumer-relax model started.');
    if(/Preparing real QE|正在准备真实 QE/.test(original))return pick('Perfumer-relax model 已收敛，正在准备 Quantum ESPRESSO。','Perfumer-relax model converged; preparing Quantum ESPRESSO.');
    if(/Waiting for local QE|等待本地 QE/.test(original))return pick('正在等待本地 Quantum ESPRESSO 计算资源。','Waiting for local Quantum ESPRESSO resources.');
    if(/pw\.x started|pw\.x 已启动/.test(original))return pick('Quantum ESPRESSO 已启动，正在执行真实弛豫。','Quantum ESPRESSO started; running real relaxation.');
    if(/retry|重试|retrying/i.test(original))return pick('连接暂时不可用，正在重试。','The connection is temporarily unavailable; retrying.');
    return pick('任务正在执行。','Task in progress.');
  }
  /* ---------- a step that did not succeed: its cause in plain words and what to do next ---------- */
  const SETTINGS=['“设置 > 依赖与模型”','Settings > Dependencies & models'];
  const typeset=formula=>window.PerfumerResultsView?.prettyFormula(formula,{reduce:false})||formula;
  // [pattern, match => [[cause zh, cause en], [next zh, next en]]], in order; the first match explains the error.
  const FAILURES=[
    [/BAND_CELL_TOO_SMALL(?:: this (\S+) cell has ([\d.]+) valence electrons)?/,m=>[
      m[1]?[`${typeset(m[1])} 晶胞只有 ${m[2]} 个价电子，Perfumer-band model 需要至少 12 个（6 条占据带）。`,`The ${typeset(m[1])} cell has ${m[2]} valence electrons; Perfumer-band model needs at least 12 (six occupied bands).`]
        :['这个晶胞的价电子少于 12 个，Perfumer-band model 需要至少 6 条占据带。','This cell has fewer than 12 valence electrons; Perfumer-band model needs at least six occupied bands.'],
      ['换用原子更多的晶胞，例如 2×2×2 超胞。','Use a cell with more atoms, for example a 2×2×2 supercell.']]],
    [/QE_NOT_INSTALLED/,()=>[['这台电脑尚未安装 Quantum ESPRESSO，结构弛豫无法进行。','Quantum ESPRESSO is not installed on this computer, so structure relaxation cannot run.'],
      [`在${SETTINGS[0]}中安装 Quantum ESPRESSO；不弛豫也可以直接预测能带。`,`Install Quantum ESPRESSO in ${SETTINGS[1]}; bands can be predicted without relaxation.`]]],
    [/QE_LAUNCH_FAILED/,()=>[['Quantum ESPRESSO 没有启动成功，没有得到弛豫结果。','Quantum ESPRESSO did not start, so there is no relaxation result.'],
      [`在${SETTINGS[0]}中检查 Quantum ESPRESSO 的安装，然后重新弛豫。`,`Check the Quantum ESPRESSO installation in ${SETTINGS[1]}, then relax again.`]]],
    [/No configured QE pseudopotential for: ([A-Za-z, ]+)/,m=>[[`Quantum ESPRESSO 缺少 ${m[1].trim()} 的赝势。`,`Quantum ESPRESSO has no pseudopotential for ${m[1].trim()}.`],
      [`在${SETTINGS[0]}中重新安装 Quantum ESPRESSO 的赝势库。`,`Reinstall the Quantum ESPRESSO pseudopotential library in ${SETTINGS[1]}.`]]],
    [/"([^"]+)" is a formula or material ID, not a structure file/,m=>[[`“${m[1]}”是化学式或材料编号，不是结构文件。`,`"${m[1]}" is a formula or material ID, not a structure file.`],
      ['上传结构文件，或让助手在材料库中检索这个材料。','Upload the structure file, or ask the assistant to search the material library.']]],
    [/STRUCTURE_NOT_FOUND(?:: (.+?) is not a file in this conversation)?/,m=>[[m[1]?`没有找到结构文件 ${m[1]}。`:'没有找到这个结构文件。',m[1]?`The structure file ${m[1]} was not found.`:'The structure file was not found.'],
      ['上传结构文件，或让助手在材料库中检索这个材料。','Upload the structure file, or ask the assistant to search the material library.']]],
    [/PARTIAL_OCCUPANCY/,()=>[['结构中有部分占位（无序）的位点。','The structure has partially occupied (disordered) sites.'],
      ['提供每个位点只有一个完整原子的有序结构或超胞。','Provide an ordered structure or supercell with one whole atom on each site.']]],
    [/ATOMS_OVERLAP(?:: atoms \d+ \((\w+)\) and \d+ \((\w+)\) are ([\d.]+) A)?/,m=>[
      m[1]?[`结构中有原子位置重叠：${m[1]} 与 ${m[2]} 相距 ${m[3]} Å。`,`Atoms overlap in the structure: ${m[1]} and ${m[2]} are ${m[3]} Å apart.`]:['结构中有原子位置重叠。','Atoms overlap in the structure.'],
      ['检查坐标是否为分数坐标，以及晶格矢量的单位是否为 Å。','Check that the coordinates are fractional and that the lattice vectors are in Å.']]],
    [/XYZ_NO_LATTICE/,()=>[['XYZ 文件没有晶格信息。','The XYZ file has no lattice.'],['使用带 Lattice= 的扩展 XYZ，或提供 CIF / POSCAR。','Use extended XYZ with Lattice=, or provide CIF / POSCAR.']]],
    [/STRUCTURE_FILE|STRUCTURE_JSON|QE_INPUT|Supported structure files are/,()=>[['结构文件无法读取。','The structure file could not be read.'],
      ['可读取 CIF、POSCAR/CONTCAR、带晶格的扩展 XYZ、XSF、Quantum ESPRESSO 输入或输出，以及 JSON。','Readable formats: CIF, POSCAR/CONTCAR, extended XYZ with a lattice, XSF, Quantum ESPRESSO input or output, and JSON.']]],
    [/HETERO_LATTICE/,()=>[['各层的面内晶格在允许的应变范围内无法匹配，未能堆叠。','The in-plane lattices of the layers do not match within the allowed strain, so they were not stacked.'],
      ['调大允许的应变，或换用晶格更接近的层。','Allow more strain, or use layers with closer lattices.']]],
    [/HETERO_LAYER/,()=>[['所给结构不是二维层或层状晶体，无法用于堆叠。','A given structure is neither a 2D layer nor a layered crystal, so it cannot be stacked.'],
      ['提供单层结构或层状晶体。','Provide monolayers or layered crystals.']]],
    [/HETERO_/,()=>[['异质结堆叠参数有误。','The heterostructure settings are invalid.'],['','']]],
    [/KPATH/,()=>[['k 点路径无法识别。','The k path could not be read.'],
      ['可以写成 Γ-M-K-Γ、带分数坐标的点，或 Quantum ESPRESSO 的 K_POINTS crystal_b 块。','Write it as Γ-M-K-Γ, as points with fractional coordinates, or as a Quantum ESPRESSO K_POINTS crystal_b block.']]],
    [/SUPERCELL/,()=>[['超胞参数有误。','The supercell setting is invalid.'],['repeat 需要三个 1–8 的整数，例如 [2, 2, 1]。','repeat takes three integers from 1 to 8, for example [2, 2, 1].']]],
    [/Insufficient available memory(?:: this calculation needs ([\d.]+) GB free and ([\d.]+) GB is free now)?/,m=>[
      m[1]?[`可用内存不足，计算没有启动：需要 ${m[1]} GB 空闲内存，现在空闲 ${m[2]} GB。`,`Not enough free memory, so the calculation did not start: it needs ${m[1]} GB free and ${m[2]} GB is free now.`]
        :['可用内存不足，计算没有启动。','Not enough free memory, so the calculation did not start.'],
      ['关闭其他占用内存的程序后重试；这与结构大小无关。','Close other memory-heavy programs and try again; this is unrelated to the size of the structure.']]],
    [/needs about ([\d.]+) GB of memory; ([\d.]+) GB is available to the calculation/,m=>[
      [`这个晶胞的计算约需 ${m[1]} GB 内存，现在可用于计算的是 ${m[2]} GB。`,`This cell needs about ${m[1]} GB of memory, and ${m[2]} GB is available to the calculation.`],
      ['关闭其他占用内存的程序，或改用更小的晶胞。','Close other memory-heavy programs, or use a smaller cell.']]],
    [/Scientific resource wait|Scientific queue is full/,()=>[['另一项计算仍在运行，这一步等待超时。','Another calculation is still running, and this step timed out waiting for it.'],['等它结束后再试。','Try again after it finishes.']]],
    [/No verified QE-relaxed structure|Run relax_structure first|QE has not converged|QE relaxation has not converged/,()=>[['这个结构还没有通过 QE 弛豫，无法按弛豫后的结构预测。','This structure has no verified QE relaxation, so bands of the relaxed geometry cannot be predicted.'],
      ['可以直接预测输入结构；需要弛豫后的能带时先完成弛豫。','Predict the input structure directly, or complete a relaxation first.']]],
    [/Cannot identify separate 2D bonded layers/,()=>[['这个结构不是层状结构，无法提取单层。','The structure is not layered, so no monolayer can be extracted.'],['按体相结构直接计算。','Calculate it as a bulk crystal.']]],
  ];
  const readable=value=>String(value??'').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f�]+/g,'').trim();
  /* {cause, next, raw} for a tool result that did not succeed, otherwise null. `raw` is the worker's own message. */
  function toolFailure(event){
    const result=event?.result||{};
    // Saved by earlier versions: the Quantum ESPRESSO stage was started and returned no step at all.
    if(['relax_structure','continue_relax'].includes(event?.name)&&!event.isError&&result.refinement_run===true&&!result.qe?.trajectory?.length
      &&!result.qe?.runner?.cancelled&&!result.qe?.runner?.timed_out){
      const [cause,next]=FAILURES.find(([pattern])=>pattern.test('QE_LAUNCH_FAILED'))[1]([]);
      return {cause:pick(...cause),next:pick(...next),raw:readable(result.qe?.error||result.advice)};
    }
    if(!event?.isError)return null;
    const raw=readable(event.raw_summary||result.error||'');
    for(const [pattern,build] of FAILURES){
      const match=raw.match(pattern);if(!match)continue;
      const [cause,next]=build(match);return {cause:pick(...cause),next:pick(...next),raw};
    }
    // An unknown cause is shown as the worker reported it.
    const line=(raw.split(/\r?\n/).map(text=>text.trim()).filter(Boolean).at(-1)||'').replace(/^worker exit \d+:\s*/,'').replace(/^(?:[\w.]+\.)?\w*(?:Error|Exception):\s*/,'');
    const message=line.length>240?line.slice(0,240)+'…':line;
    return {cause:message?pick('未成功：','Did not succeed: ')+message:pick('这一步没有成功。','This step did not succeed.'),next:'',raw:raw===message?'':raw};
  }
  function toolSummary(event){
    if(event.status==='cancelled')return pick('已取消。','Cancelled.');
    if(event.status==='interrupted')return pick('已中断；未获得完整结果。','Interrupted; no complete result.');
    if(event.isError)return toolFailure(event).cause;
    const r=event.result||{},number=value=>Number.isFinite(value)?Number(value.toPrecision(6)):pick('未获得','unavailable');
    if(event.name==='generate_material_candidates')return pick(`已生成 ${r.candidate_count??r.candidates?.length??r.count??0} 个候选结构。`,`Generated ${r.candidate_count??r.candidates?.length??r.count??0} candidate structures.`);
    if(event.name==='screen_material_candidates')return pick('候选能带比较已完成，结果见记录。','Candidate band comparison completed; see the results.');
    if(event.name==='search_material_library')return pick(`找到 ${r.total??0} 条候选输入。`,`Found ${r.total??0} candidate inputs.`);
    if(event.name==='load_material_library_structure')return pick('结构已载入当前会话。','Structure loaded into this conversation.');
    if(event.name==='search_materials_project')return pick(`Materials Project：找到 ${(r.details||r).results?.length??0} 个结构。`,`Materials Project: found ${(r.details||r).results?.length??0} structures.`);
    if(event.name==='import_materials_project_structure')return pick(`Materials Project 结构 ${(r.details||r).material_id||''} 已载入当前会话。`,`Materials Project structure ${(r.details||r).material_id||''} imported into this conversation.`);
    if(event.name==='web_search')return pick(`找到 ${(r.details||r).results?.length??0} 条网页来源。`,`Found ${(r.details||r).results?.length??0} web sources.`);
    if(event.name==='fetch_web_page')return pick('已读取网页，来源见详情。','Web page read; source is in the details.');
    const relaxLabel=brandText(r.model?.model_version||r.phases?.[0]?.name||'Perfumer-relax model');
    if(event.name==='build_heterostructure'){const h=r.heterostructure||{},first=h.interfaces?.[0]||{};
      return pick(`已堆叠 ${h.label||''}（${h.stacking||''} 堆叠）：${h.n_atoms??'?'} 个原子，层间距 ${number(first.interlayer_distance_A)} Å。`,
        `Stacked ${h.label||''} (${h.stacking||''} stacking): ${h.n_atoms??'?'} atoms, interlayer distance ${number(first.interlayer_distance_A)} Å.`);}
    if(event.name==='make_supercell')return pick(`已建立 ${(r.preparation?.repeat||[]).join('×')} 超胞：${r.n_atoms??'?'} 个原子。`,`Built a ${(r.preparation?.repeat||[]).join('×')} supercell: ${r.n_atoms??'?'} atoms.`);
    // Quantum ESPRESSO starts only after the model phase reaches its force target.
    if(['relax_structure','continue_relax'].includes(event.name)&&r.refinement_run===false)return pick(
      `${relaxLabel}：${r.phases?.[0]?.steps??0} 步，尚未达到受力目标；Quantum ESPRESSO 尚未运行。`,
      `${relaxLabel}: ${r.phases?.[0]?.steps??0} steps without reaching its force target; Quantum ESPRESSO has not run.`);
    // Quantum ESPRESSO was started and returned nothing (saved by earlier versions): say that, not "not converged".
    if(['relax_structure','continue_relax'].includes(event.name)&&toolFailure(event))return toolFailure(event).cause;
    if(['relax_structure','continue_relax'].includes(event.name))return pick(
      `${relaxLabel}：${r.phases?.[0]?.steps??0} 步；Quantum ESPRESSO ${r.qe&&r.converged?'已收敛':'未收敛'}；最大力 ${number(r.fmax_final_ev_per_A)} eV/Å。`,
      `${relaxLabel}: ${r.phases?.[0]?.steps??0} steps; Quantum ESPRESSO ${r.qe&&r.converged?'converged':'not converged'}; maximum force ${number(r.fmax_final_ev_per_A)} eV/Å.`);
    if(event.name==='predict_band_structure'){
      // The step's title names the model; the summary is the result itself.
      const core=window.PerfumerBandAnalysis;
      if(!core)return pick('能带预测已完成。','Band prediction complete.');
      return core.summary(core.fromResult(r),uiLanguage==='zh'?'zh':'en');
    }
    if(event.name==='inspect_structure'){const formula=r.reduced_formula||r.formula||'';
      return r.layer_count==null?pick(`${formula}：晶胞内 ${r.n_atoms??'?'} 个原子；三维晶体（非层状）。`,`${formula}: ${r.n_atoms??'?'} atoms in the cell; three-dimensional crystal (not layered).`)
        :pick(`${formula}：晶胞内 ${r.n_atoms??'?'} 个原子；${r.layer_count} 个二维层。`,`${formula}: ${r.n_atoms??'?'} atoms in the cell; ${r.layer_count} two-dimensional layer${r.layer_count===1?'':'s'}.`);}
    if(event.name==='prepare_structure')return pick(`单层制备：${r.preparation?.source_atoms??'?'} → ${r.preparation?.result_atoms??'?'} 个原子。`,`Monolayer prepared: ${r.preparation?.source_atoms??'?'} → ${r.preparation?.result_atoms??'?'} atoms.`);
    return pick('已完成；展开查看记录。','Completed; expand to view the record.');
  }
  window.PerfumerUI={apply,brandText,brandAssistant,progress,toolSummary,toolFailure};
  apply();
})();
