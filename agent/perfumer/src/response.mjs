/* Work around a local Qwen parser artifact only when no content is ambiguous. */
export function cleanDuplicateReply(text, preserveLiteralTags = false) {
  if (preserveLiteralTags || typeof text !== 'string' || /`|~{3}|^\s*>|^(?: {4}|\t)/m.test(text)) return text;
  const markers = [...text.matchAll(/^<\/think>[ \t]*\r?$/gm)];
  if (markers.length !== 1) return text;
  const marker = markers[0];
  const before = text.slice(0, marker.index).trim();
  const after = text.slice(marker.index + marker[0].length).trim();
  return before && before === after ? after : text;
}

export function cleanAssistantReply(message, preserveLiteralTags = false) {
  if (message?.role !== 'assistant') return message;
  const text = (message.content || []).filter(block => block.type === 'text');
  if (text.length !== 1) return message;
  const cleaned = cleanDuplicateReply(text[0].text, preserveLiteralTags);
  if (cleaned === text[0].text) return message;
  return {...message, content:message.content.map(block => block === text[0] ? {...block,text:cleaned} : block)};
}

/** Only public answer text crosses the UI boundary; native reasoning blocks stay private. */
export function publicAssistantMessage(message, preserveLiteralTags=false) {
  if(message?.role!=='assistant')return message;
  const {reasoning,reasoning_content,thinking,...publicMessage}=message;
  return {...publicMessage,content:Array.isArray(message.content)?message.content.filter(block=>['text','toolCall'].includes(block.type)).map(block=>{
    const {thoughtSignature,thinkingSignature,signature,...publicBlock}=block;
    return block.type==='text'?{...publicBlock,text:createPublicTextStream(preserveLiteralTags).write(block.text,true)}:publicBlock;
  }):typeof message.content==='string'?createPublicTextStream(preserveLiteralTags).write(message.content,true):message.content};
}

/** Some compatible endpoints incorrectly put <think> in text; hide across chunk boundaries. */
export function createPublicTextStream(preserveLiteralTags=false){
  let pending='',hidden=false;
  return {write(value,final=false){
    if(preserveLiteralTags)return String(value||'');
    pending+=String(value||'');let output='';
    while(pending){
      const tag=hidden?'</think>':'<think>',lower=pending.toLowerCase(),index=lower.indexOf(tag);
      if(index>=0){if(!hidden)output+=pending.slice(0,index);pending=pending.slice(index+tag.length);hidden=!hidden;continue;}
      if(final){if(!hidden)output+=pending;pending='';break;}
      let held=0;
      for(let n=1;n<tag.length&&n<=pending.length;n++)if(lower.endsWith(tag.slice(0,n)))held=n;
      if(!hidden)output+=pending.slice(0,pending.length-held);
      pending=held?pending.slice(-held):'';break;
    }
    return output;
  }};
}
const normalized = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const elementSymbols = new Set(('H He Li Be B C N O F Ne Na Mg Al Si P S Cl Ar K Ca Sc Ti V Cr Mn Fe Co Ni Cu Zn Ga Ge As Se Br Kr Rb Sr Y Zr Nb Mo Tc Ru Rh Pd Ag Cd In Sn Sb Te I Xe Cs Ba La Ce Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb Lu Hf Ta W Re Os Ir Pt Au Hg Tl Pb Bi Po At Rn Fr Ra Ac Th Pa U Np Pu Am Cm Bk Cf Es Fm Md No Lr Rf Db Sg Bh Hs Mt Ds Rg Cn Nh Fl Mc Lv Ts Og').split(' '));
const nonMaterialTokens = new Set(['I', 'In', 'As', 'At', 'He', 'Be', 'Am', 'No', 'CIF', 'SOC', 'CSV', 'ON', 'OFF', 'NO', 'Ne', 'K']);
const materialNames = [
  [/\b(?:silicon[- ]germanium|germanium[- ]silicon|sige)\b|锗硅|硅锗/ig, 'GeSi'],
  [/\b(?:tungsten diselenide)\b|二硒化钨/ig, 'WSe2'],
  [/\b(?:molybdenum disulfide)\b|二硫化钼/ig, 'MoS2'],
  [/\b(?:gallium arsenide)\b|砷化镓/ig, 'GaAs'],
  [/\b(?:silicon carbide)\b|碳化硅/ig, 'SiC'],
  [/\b(?:silicon dioxide|silica)\b|二氧化硅/ig, 'SiO2'],
  [/\b(?:sodium chloride)\b|氯化钠/ig, 'NaCl'],
  [/\b(?:alumin(?:i)?um)\b|铝/ig, 'Al'],
  [/\bsilicon\b|硅/ig, 'Si'],
  [/\bgermanium\b|锗/ig, 'Ge'],
];

function titleInputs(message) {
  let text = String(message ?? '').replace(/```[\s\S]*?```/g, ' ');
  const files = [];
  text = text.replace(/["'`](?:[^"'`\r\n]*[\\/])?POSCAR["'`]|(?:[A-Za-z]:[\\/]|\/)[^"'`\r\n]*?[\\/]POSCAR\b/gi, () => {
    files.push('POSCAR'); return ' ';
  });
  // Keep only basenames for material identification. A folder named "relax"
  // is a location, not a requested relaxation operation.
  text = text.replace(/(?:["'`](?:[^"'`\r\n]*?)\.(?:cif|vasp|json|xyz|poscar)["'`]|(?:[A-Za-z]:[\\/]|\/?(?:[^\s/\\]+[\\/])+)[^\r\n"'`]*?\.(?:cif|vasp|json|xyz|poscar)\b|[^\s"'`<>/\\]+\.(?:cif|vasp|json|xyz|poscar)\b)/gi, value => {
    files.push(value.replace(/^["'`]|["'`]$/g, '').split(/[\\/]/).at(-1));
    return ' ';
  });
  text = text.replace(/https?:\/\/\S+|`[^`]*`/gi, ' ');
  return {text, files};
}

function materialLabel(text, files, language) {
  let source = text + ' ' + files.map(file => file.replace(/\.(?:cif|vasp|json|xyz|poscar)$/i, '').replace(/[_-]/g, ' ')).join(' ');
  let carbonAllotrope = false;
  source = source.replace(/\b(?:graphene|graphite|diamond)\b|石墨烯|石墨|金刚石/ig, () => {
    carbonAllotrope = true; return ' ';
  });
  const materials = [];
  const add = formula => { if (!materials.includes(formula)) materials.push(formula); };
  // Compound names are consumed before element names, so silicon carbide is
  // SiC, not two unrelated material requests.
  for (const [pattern, formula] of materialNames) source = source.replace(pattern, () => { add(formula); return ' '; });
  for (const match of source.matchAll(/(?<![A-Za-z0-9])(?:[A-Z][a-z]?(?:\d+(?:\.\d+)?)?|\((?:[A-Z][a-z]?(?:\d+(?:\.\d+)?)?)+\)\d*)+(?![A-Za-z0-9])/g)) {
    const formula = match[0];
    if (nonMaterialTokens.has(formula)) continue;
    const elements = formula.match(/[A-Z][a-z]?/g) || [];
    if (elements.length && elements.every(element => elementSymbols.has(element))) add(formula);
  }
  // Diamond/graphene can describe another element's structure type. Do not
  // invent carbon when the user says "Si diamond structure".
  if (!materials.length && carbonAllotrope) add('C');
  if (materials.length > 2) return language === 'zh' ? '多材料' : 'Materials';
  return materials.join(' / ');
}

/** Concise task summaries: no model call, raw-prompt truncation or formula truncation. */
export function titleFrom(message, language = 'en', {uploaded = false} = {}) {
  const zh = language === 'zh';
  if (!normalized(message) || /^(?:New conversation|Untitled|新会话|未命名)$/i.test(normalized(message)))
    return zh ? '新会话' : 'New conversation';
  const {text, files} = titleInputs(message);
  const material = materialLabel(text, files, language);
  const operations = text
    .replace(/(?:不要|不需要|无需|不做|不必|不进行|跳过|勿|别)(?:进行|计算|运行|做|预测)?(?:弛豫|松弛|优化|能带|带隙)(?:\s*(?:或|和|及|与|以及|、)\s*(?:进行|计算|运行|做|预测)?(?:弛豫|松弛|优化|能带|带隙))*/g, ' ')
    .replace(/\b(?:do not|don't|without|skip|no|avoid)(?:\s+(?:run|perform|performing|predict|calculate|compute|any|a|the|structure|geometry|extra|further|QE|MACE))*\s+(?:relax(?:ation|ing)?|optimi[sz](?:e|ation)|bands?|bandgap)(?:\s+prediction)?(?:\s+(?:or|and)\s+(?:predict\s+|calculate\s+|compute\s+)?(?:relax(?:ation|ing)?|optimi[sz](?:e|ation)|bands?|bandgap)(?:\s+prediction)?)*/gi, ' ')
    .replace(/(?:不要|不需要|无需|不做|不必|不进行|跳过|勿|别)[^，。；\n]{0,12}?(?:弛豫|松弛|优化)/g, ' ')
    .replace(/\b(?:do not|don't|without|skip|no|avoid)(?:\s+(?:run|perform|performing|any|a|the|structure|geometry|pre|extra|further|QE|MACE))*[-\s]+(?:relax(?:ation|ing)?|optimi[sz](?:e|ation))\b/gi, ' ')
    .replace(/(?:不要|不需要|无需|不做|不必|不进行|跳过|勿|别)(?:进行|预测|计算|做)?(?:能带|带隙)/g, ' ')
    .replace(/\b(?:do not|don't|without|skip|no|avoid)(?:\s+(?:predict|calculate|compute|the|any))*\s+(?:bands?|bandgap|band[- ]structure)(?:\s+prediction)?\b/gi, ' ');
  const onlyInspect = /\b(?:only|just)\s+(?:inspect|check|parse|read)|\b(?:inspection|check) only\b|(?:只|仅)(?:需要|要|做|进行)?(?:检查|查看|解析|读取)/i.test(text);
  const relax = !onlyInspect && /\b(?:relax(?:ation|ing)?|optimi[sz](?:e|ing|ation))\b|(?:弛豫|松弛|优化)/i.test(operations);
  const bands = !onlyInspect && /\b(?:bands?|bandgap|band[- ]structure)\b|能带|带隙/i.test(operations);
  const layer = /\bmonolayer\b|单层/i.test(text);
  const inspect = /\b(?:inspect|inspect_structure|check|parse|read)\b|检查|查看|解析|读取/i.test(text);
  const prepare = /\b(?:prepare|extract|convert)\b|制备|提取|转换/i.test(text);
  const compare = /\bcompar(?:e|ison)\b|比较|对比/i.test(text);
  let task;
  if (relax && bands) task = zh ? '弛豫与能带' : 'Relaxation and bands';
  else if (bands) task = compare ? (zh ? '能带比较' : 'Band comparison') : (zh ? '能带预测' : 'Band prediction');
  else if (relax) task = zh ? '结构弛豫' : 'Structure relaxation';
  else if (layer && prepare) task = zh ? '单层制备' : 'Monolayer preparation';
  else if (inspect) task = zh ? '结构检查' : 'Structure inspection';
  else if (/下载|导出|\b(?:download|export)\b/i.test(text)) task = zh ? '结果导出' : 'Result export';
  else if (/错误|失败|报错|\b(?:error|fail(?:ed|ure)?|debug|troubleshoot)\b/i.test(text)) task = zh ? '计算问题排查' : 'Calculation troubleshooting';
  else if (/设置|接口|配置|\b(?:settings?|configur\w*|endpoint)\b/i.test(text)) task = zh ? '模型设置' : 'Model settings';
  else if (uploaded || files.length) task = zh ? '上传结构' : 'Uploaded structure';
  else if (material || /结构|晶体|\b(?:structure|crystal)\b/i.test(text)) task = zh ? '结构分析' : 'Structure analysis';
  else if (/解释|说明|分析|\b(?:explain|analy[sz]e|analysis)\b/i.test(text)) task = zh ? '结果分析' : 'Result analysis';
  else task = zh ? '材料讨论' : 'Materials discussion';
  if (layer && (bands || relax)) task = (zh ? '单层' : 'Monolayer ') + task;
  return material ? `${material} ${task}` : task;
}

function automaticTitleSource(session) {
  const events = session.events || [];
  const isUploadNotice = event => event.source === 'upload' || /^I uploaded the structure file /i.test(event.text || '');
  const user = events.find(event => event.type === 'user' && !isUploadNotice(event) && normalized(event.text));
  if (user) return {text: user.text, uploaded: false};
  // Attaching a file does not name the conversation. Keep filenames as attachment
  // metadata and wait for an actual human request before generating its title.
  if(events.some(event=>event.type==='upload'||isUploadNotice(event)))return {text:'',uploaded:false};
  const message = (session.messages || []).find(item => item.role === 'user');
  if (message) return {text: typeof message.content === 'string' ? message.content
    : (message.content || []).filter(block => block.type === 'text').map(block => block.text).join('\n'), uploaded: false};
  return {text: session.title || '', uploaded: false};
}

export function sessionDisplayTitle(session, language = session.language || 'en') {
  const stored = typeof session.title === 'string' ? session.title : '';
  if (session.title_source === 'custom') return stored;
  const source = automaticTitleSource(session);
  const first = (session.events || []).find(event => event.type === 'upload' || event.type === 'user');
  const original = normalized(first?.type === 'upload' ? first.filename : first?.text || source.text);
  const generic = /^(?:New conversation|Untitled|demo|新会话|未命名|Imported conversation)$/i.test(stored);
  const wasAutomatic = session.title_source === 'auto' || !stored || generic
    || stored === original || (stored.length === 60 && original.startsWith(stored));
  // Legacy manually assigned titles without title_source remain untouched unless
  // there is evidence they came directly from the first prompt or upload name.
  return wasAutomatic ? titleFrom(source.text, language, {uploaded: source.uploaded}) : stored;
}
