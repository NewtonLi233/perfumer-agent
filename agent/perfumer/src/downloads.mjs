import fs from 'node:fs';
import path from 'node:path';
import {localizeDownload} from './language.mjs';

export function attachDownloadUrls(session, workspace, result) {
  result.downloads = (result.downloads || []).flatMap(file => {
    const resolved = path.resolve(workspace, file.path);
    const relative = path.relative(workspace, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative) || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return [];
    const url = '/artifacts/' + [session, ...relative.split(path.sep)].map(encodeURIComponent).join('/') + '?download=1';
    return [{...file, url}];
  });
  return result;
}

export function collectDownloads(events) {
  const files = new Map();
  for (const event of events) if (event.type === 'tool_result' && !event.isError)
    for (const file of event.result?.downloads || []) if (file.url) files.set(file.url, file);
  return [...files.values()];
}

export function downloadsMarkdown(files, existingReply = '', language = 'zh') {
  files = files.filter(file => !existingReply.includes('](' + file.url + ')'));
  if (!files.length) return '';
  const safe = text => String(text).replace(/[\\\[\]`<>\r\n]/g, '');
  const zh = language === 'zh';
  return '\n\n**' + (zh ? '计算文件下载' : 'Calculation downloads') + '**\n\n' + files.map(original => {
    const file = localizeDownload(original, language);
    const size = file.bytes < 1024 ? file.bytes+' B' : file.bytes < 1024*1024 ? (file.bytes/1024).toFixed(1)+' KB' : (file.bytes/1024/1024).toFixed(1)+' MB';
    return `- [${safe(file.label)} · ${safe(file.filename)}](${file.url})${zh ? '（' : ' ('}${size}${zh ? '）' : ')'} — ${safe(file.description)}`;
  }).join('\n');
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
