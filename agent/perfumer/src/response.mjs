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
/** Complete normalized titles; display recovery never rewrites old session files. */
export function titleFrom(message) {
  return String(message ?? '').replace(/\s+/g,' ').trim() || 'New conversation';
}

export function sessionDisplayTitle(session) {
  const stored=typeof session.title==='string'?session.title:'';
  if(!stored)return 'Untitled';
  if(stored.length!==60||session.title_source==='custom')return stored;
  // A first upload creates a filename title, before any generated upload notice.
  // Otherwise the original first user request is the only auto-title source.
  const first=(session.events||[]).find(event=>event.type==='upload'||event.type==='user');
  let source=first?.type==='upload'?first.filename:first?.text;
  if(!first){
    const message=(session.messages||[]).find(item=>item.role==='user');
    source=typeof message?.content==='string'?message.content:(message?.content||[]).filter(block=>block.type==='text').map(block=>block.text).join('\n');
  }
  const complete=titleFrom(source);
  return complete.length>60&&complete.slice(0,60)===stored?complete:stored;
}
