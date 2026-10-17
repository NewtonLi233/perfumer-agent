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

export function collectDownloads(events) {
  const files = new Map();
  for (const event of events) if (event.type === 'tool_result' && !event.isError)
    for (const file of event.result?.downloads || []) if (file.url) files.set(file.url, file);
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
  return '\n\n'+
    `[${zh?'下载本会话全部结果（ZIP）':'Download all conversation results (ZIP)'}](${zipUrl})\n\n`+
    `<details>\n<summary>${zh?'单独下载文件':'Download individual files'} (${files.length})</summary>\n\n`+files.map(original => {
    const file = localizeDownload(original, language);
    const size = file.bytes < 1024 ? file.bytes+' B' : file.bytes < 1024*1024 ? (file.bytes/1024).toFixed(1)+' KB' : (file.bytes/1024/1024).toFixed(1)+' MB';
    return `- [${safe(file.label)} · ${safe(file.filename)}](${file.url})${zh ? '（' : ' ('}${size}${zh ? '）' : ')'} — ${safe(file.description)}`;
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
