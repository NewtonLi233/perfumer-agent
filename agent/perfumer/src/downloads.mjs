import fs from 'node:fs';
import {localizeDownload} from './language.mjs';
import {artifactDownloadUrl,openResultFile,resultArchiveUrl,validateRecordedDownload} from './result-zip.mjs';

export function attachDownloadUrls(session, workspace, result) {
  result.downloads = (result.downloads || []).flatMap(file => {
    try {
      const opened=openResultFile(workspace,file.path);
      fs.closeSync(opened.fd);
      return [{...file,bytes:opened.stat.size,url:artifactDownloadUrl(session,file.path)}];
    } catch {return [];}
  });
  return result;
}

/** The calculation a file belongs to: material, and for bands the sampling, spin and geometry. */
function downloadContext(event) {
  const result = event.result || {}, structure = result.input_structure || result.structure || result.relaxed_structure || {};
  const context = {material: result.heterostructure?.label || structure.heterostructure?.label || structure.reduced_formula || structure.formula || ''};
  if (event.name === 'predict_band_structure') {
    if (Array.isArray(result.kpath_x)) context.kpoints = result.kpath_x.length;
    context.spin = result.n_spin === 2;
    context.customPath = /given by the user|explicit/i.test(String(result.calculation_parameters?.kpath_source || ''));
    context.relaxed = /^qe-relaxed/i.test(String(result.geometry_source || ''));
  }
  return context;
}

export function collectDownloads(events) {
  const files = new Map();
  for (const event of events) if (event.type === 'tool_result' && !event.isError) {
    const context = downloadContext(event);
    const known = context.material || event.name === 'predict_band_structure';
    for (const file of event.result?.downloads || []) if (file.url) files.set(file.url, known ? {...file, context} : file);
  }
  return [...files.values()];
}

export function downloadsMarkdown(files, existingReply = '', language = 'zh', session) {
  if (!files.length) return '';
  // Normal server calls pass the session explicitly. Compatibility callers may
  // derive it only from a canonical local artifact URL matching its saved path.
  if(!session) {
    const match=String(files[0]?.url||'').match(/^\/artifacts\/([a-zA-Z0-9_-]{1,120})\//);
    if(!match)return '';
    session=match[1];
  }
  files=files.filter(file=>{try{validateRecordedDownload(session,file);return true;}catch{return false;}});
  if(!files.length)return '';
  const zipUrl=resultArchiveUrl(session);
  if(existingReply.includes(']('+zipUrl+')'))return '';
  const safe = text => String(text).replace(/[\\\[\]`<>\r\n]/g, '');
  const zh = language === 'zh';
  // Two calculations in one turn export files with the same names: say which calculation each belongs to.
  const repeated = new Set(files.map(file => file.filename).filter((name, index, names) => names.indexOf(name) !== index));
  const origin = file => {
    const context = file.context;
    if (!context || !repeated.has(file.filename)) return '';
    // The same words and order as the result picker (web/results-view.js qualifier()).
    const parts = [context.material, context.spin ? (zh ? '双自旋' : 'two spin channels') : '', context.relaxed ? (zh ? 'QE 弛豫结构' : 'QE-relaxed') : '',
      context.customPath ? (zh ? '自定义路径' : 'custom path') : '', context.kpoints ? context.kpoints + ' k' : ''].filter(Boolean);
    return parts.length ? (zh ? '（' + parts.join('，') + '）' : ' (' + parts.join(', ') + ')') : '';
  };
  return '\n\n'+
    `[${zh?'下载本会话全部结果（ZIP）':'Download all conversation results (ZIP)'}](${zipUrl})\n\n`+
    `<details>\n<summary>${zh?'单独下载文件':'Download individual files'} (${files.length})</summary>\n\n`+files.map(original => {
    const file = localizeDownload(original, language);
    const size = file.bytes < 1024 ? file.bytes+' B' : file.bytes < 1024*1024 ? (file.bytes/1024).toFixed(1)+' KB' : (file.bytes/1024/1024).toFixed(1)+' MB';
    return `- [${safe(file.label)}${safe(origin(original))} · ${safe(file.filename)}](${file.url})${zh ? '（' : ' ('}${size}${zh ? '）' : ')'} — ${safe(file.description)}`;
  }).join('\n')+'\n\n</details>';
}

export function latestDownloads(events) {
  let turn = [];
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === 'user') {
      const files = collectDownloads(turn.reverse());
      if (files.length) return files;
      turn = [];
    } else turn.push(events[i]);
  }
  return collectDownloads(turn.reverse());
}

export function appendAssistantText(messages, text) {
  if (!text) return messages;
  const index = messages.findLastIndex(m => m.role === 'assistant');
  if (index < 0) return messages;
  const out = messages.slice();
  out[index] = {...out[index], content: [...(out[index].content || []), {type:'text', text}]};
  return out;
}
