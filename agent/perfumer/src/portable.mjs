/** Versioned, provider-independent conversation bundles. Imported data is inert. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import {createRunBudget} from './run-budget.mjs';

export const BUNDLE_FORMAT = 'perfumer-session';
export const BUNDLE_VERSION = 1;
export const MAX_BUNDLE_BYTES = 100 * 1024 * 1024;
export const MAX_BUNDLE_FILES = 10000;

export class PortableError extends Error {
  constructor(message, code = 'INVALID_BUNDLE', status = 400) {
    super(message); this.name = 'PortableError'; this.code = code; this.status = status;
  }
}

const SESSION_FIELDS = ['id', 'title', 'title_source', 'created', 'updated', 'messages', 'events', 'language',
  'context', 'memory', 'run', 'imported_from'];
const SECRET_KEY = /^(?:api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|password|secret|client[_-]?secret)$/i;
const ACTIVE_STATUSES = new Set(['active', 'running', 'queued', 'pending', 'cancelling', 'canceling', 'starting']);
const STATE_FILES = new Set(['relaxation-state.json', 'ai-state.json']);
const SECRET_FILE = /^(?:\.env(?:\..*)?|config\.json|qe-config\.json|credentials(?:\..*)?|secrets?(?:\..*)?|id_rsa|id_ed25519)$/i;
const MODEL_FILE = /\.(?:gguf|safetensors|onnx|pt|pth|ckpt)$/i;
const RESERVED = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;

function fail(message, code, status) { throw new PortableError(message, code, status); }
function hash(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function isObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function validId(id) { return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,120}$/.test(id); }

function safeRelative(name) {
  if (typeof name !== 'string' || !name || name.length > 2048 || name.includes('\\'))
    fail('Bundle contains an invalid portable path.', 'INVALID_BUNDLE_PATH');
  const parts = name.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || /[<>:"|?*\x00-\x1f\x7f]/.test(part)
      || /[. ]$/.test(part) || RESERVED.test(part) || Buffer.byteLength(part) > 255)
      fail('Bundle contains an unsafe or non-portable path.', 'INVALID_BUNDLE_PATH');
  }
  return parts;
}

function under(root, relative) {
  const resolved = path.resolve(root, ...safeRelative(relative));
  const rel = path.relative(path.resolve(root), resolved);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))
    fail('Bundle path escapes its workspace.', 'INVALID_BUNDLE_PATH');
  return resolved;
}

/** Reject symlinks/junctions in every existing ancestor, including the root. */
function assertUnlinked(target) {
  const full = path.resolve(target);
  const parsed = path.parse(full);
  let current = parsed.root;
  for (const component of full.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    try {
      if (fs.lstatSync(current).isSymbolicLink())
        fail('Linked workspace paths cannot be bundled or imported.', 'LINKED_BUNDLE_PATH');
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
  }
}

function cloneData(value, depth = 0) {
  if (depth > 100) fail('Bundle data is nested too deeply.', 'INVALID_BUNDLE_SCHEMA');
  if (Array.isArray(value)) return value.map(item => cloneData(item, depth + 1));
  if (isObject(value)) {
    const out = Object.create(null);
    for (const [key, item] of Object.entries(value)) {
      if (['__proto__', 'prototype', 'constructor'].includes(key)) continue;
      if (SECRET_KEY.test(key)) continue;
      out[key] = cloneData(item, depth + 1);
    }
    return out;
  }
  return value;
}

function portableSession(session) {
  if (!isObject(session) || !validId(session.id) || !Array.isArray(session.messages) || !Array.isArray(session.events))
    fail('A valid saved session is required.', 'INVALID_SESSION_SCHEMA');
  if (session.messages.some(message => !isObject(message) || !['user', 'assistant', 'toolResult'].includes(message.role))
    || session.events.some(event => !isObject(event) || typeof event.type !== 'string'))
    fail('Session messages or events have an invalid role or shape.', 'INVALID_SESSION_SCHEMA');
  const out = {};
  for (const key of SESSION_FIELDS) if (Object.hasOwn(session, key)) out[key] = cloneData(session[key]);
  return out;
}

function excluded(name) {
  const parts = name.split('/');
  return parts.some(part => SECRET_FILE.test(part) || ['.git', 'node_modules', 'models'].includes(part.toLowerCase()))
    || MODEL_FILE.test(name);
}

function checkCollisions(files) {
  const keys = new Set();
  for (const file of files) {
    const key = file.path.normalize('NFC').toLowerCase();
    if (keys.has(key)) fail('Bundle paths collide on a portable filesystem.', 'BUNDLE_PATH_COLLISION');
    keys.add(key);
  }
  for (const key of keys) {
    const parts = key.split('/');
    for (let i = 1; i < parts.length; i++) if (keys.has(parts.slice(0, i).join('/')))
      fail('A bundle file is also used as a directory.', 'BUNDLE_PATH_COLLISION');
  }
}

/** workspaceRoot is this session's workspace, not the parent workspaces folder. */
export function exportSessionBundle(session, workspaceRoot) {
  const source = path.resolve(workspaceRoot);
  assertUnlinked(source);
  const saved = portableSession(session);
  const files = [], omitted = [];
  let byteBudget = Buffer.byteLength(JSON.stringify(saved));
  function walk(directory, prefix = '') {
    for (const item of fs.readdirSync(directory, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = prefix + item.name;
      safeRelative(name);
      const absolute = under(source, name);
      assertUnlinked(absolute);
      const stat = fs.lstatSync(absolute);
      if (stat.isSymbolicLink()) fail('Linked files cannot be exported.', 'LINKED_BUNDLE_PATH');
      if (excluded(name)) { omitted.push(name); continue; }
      if (stat.isDirectory()) { walk(absolute, name + '/'); continue; }
      if (!stat.isFile()) fail('Only regular workspace files can be exported.', 'INVALID_BUNDLE_FILE');
      if (files.length >= MAX_BUNDLE_FILES) fail('Bundle has too many files.', 'BUNDLE_TOO_LARGE', 413);
      byteBudget += Math.ceil(stat.size / 3) * 4 + Buffer.byteLength(name) + 256;
      if (byteBudget > MAX_BUNDLE_BYTES) fail('Bundle exceeds the 100 MiB uncompressed limit.', 'BUNDLE_TOO_LARGE', 413);
      const fd = fs.openSync(absolute, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      let data;
      try {
        const current = fs.fstatSync(fd);
        if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino)
          fail('Workspace changed while exporting. Retry after the run finishes.', 'WORKSPACE_CHANGED', 409);
        data = fs.readFileSync(fd);
      } finally { fs.closeSync(fd); }
      files.push({path: name, size: data.length, sha256: hash(data), data: data.toString('base64')});
    }
  }
  if (fs.existsSync(source)) {
    if (!fs.lstatSync(source).isDirectory()) fail('Workspace must be a directory.', 'INVALID_WORKSPACE');
    walk(source);
  }
  checkCollisions(files);
  const payload = Buffer.from(JSON.stringify({format: BUNDLE_FORMAT, version: BUNDLE_VERSION,
    exported_at: Date.now(), source: {session_id: session.id, workspace: source}, session: saved, files, omitted}));
  if (payload.length > MAX_BUNDLE_BYTES) fail('Bundle exceeds the 100 MiB uncompressed limit.', 'BUNDLE_TOO_LARGE', 413);
  return gzipSync(payload, {level: 6});
}

function parseBundle(buffer) {
  if (!(buffer instanceof Uint8Array) || !buffer.byteLength || buffer.byteLength > MAX_BUNDLE_BYTES)
    fail('Bundle is empty or exceeds the 100 MiB upload limit.', 'BUNDLE_TOO_LARGE', 413);
  let bundle;
  try { bundle = JSON.parse(gunzipSync(buffer, {maxOutputLength: MAX_BUNDLE_BYTES}).toString('utf8')); }
  catch (error) {
    if (error.code === 'ERR_BUFFER_TOO_LARGE') fail('Bundle exceeds the 100 MiB uncompressed limit.', 'BUNDLE_TOO_LARGE', 413);
    fail('This is not a valid gzip conversation bundle.', 'INVALID_BUNDLE');
  }
  if (!isObject(bundle) || bundle.format !== BUNDLE_FORMAT || bundle.version !== BUNDLE_VERSION
    || !isObject(bundle.source) || !validId(bundle.source.session_id)
    || typeof bundle.source.workspace !== 'string' || !bundle.source.workspace
    || bundle.source.workspace.length > 4096 || /[\x00-\x1f]/.test(bundle.source.workspace)
    || !(path.posix.isAbsolute(bundle.source.workspace) || path.win32.isAbsolute(bundle.source.workspace))
    || !Number.isFinite(bundle.exported_at) || !Array.isArray(bundle.files))
    fail('Unsupported or invalid conversation bundle schema.', 'INVALID_BUNDLE_SCHEMA');
  const session = portableSession(bundle.session);
  if (session.id !== bundle.source.session_id) fail('Bundle source session does not match.', 'INVALID_BUNDLE_SCHEMA');
  if (bundle.files.length > MAX_BUNDLE_FILES) fail('Bundle has too many files.', 'BUNDLE_TOO_LARGE', 413);
  const files = bundle.files.map(file => {
    if (!isObject(file)) fail('Invalid bundle file entry.', 'INVALID_BUNDLE_FILE');
    safeRelative(file.path);
    if (excluded(file.path)) fail('Bundle contains configuration, credentials or model weights.', 'EXCLUDED_BUNDLE_FILE');
    if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_BUNDLE_BYTES
      || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)
      || typeof file.data !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.data))
      fail('Invalid bundle file entry.', 'INVALID_BUNDLE_FILE');
    const data = Buffer.from(file.data, 'base64');
    if (data.length !== file.size || hash(data) !== file.sha256)
      fail('A bundle file failed its size or SHA-256 check.', 'BUNDLE_HASH_MISMATCH');
    return {path: file.path, data};
  });
  checkCollisions(files);
  return {bundle, session, files};
}

function rebaseResultsLinks(text, oldId, newId) {
  const oldPath='/api/sessions/'+encodeURIComponent(oldId)+'/results.zip';
  const newPath='/api/sessions/'+encodeURIComponent(newId)+'/results.zip';
  const escaped=oldPath.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  // Match whole generated links only: never a sibling session, URL parameter,
  // subpath, unsupported query or fragment. Absolute links lose the old host.
  const expression=new RegExp('(^|[\\s"\'(<])((?:https?://[^/\\s"\'<>]+)?'+escaped+'(?:\\?scope=(?:all|latest))?)(?=$|[\\s"\'<>),;\\]])','g');
  return text.replace(expression,(match,prefix,url)=>{
    try {
      const parsed=new URL(url,'http://portable.invalid');
      if(parsed.username||parsed.password||parsed.hash||parsed.pathname!==oldPath||!['','?scope=all','?scope=latest'].includes(parsed.search))return match;
      if(url!==oldPath+parsed.search&&url!==parsed.origin+oldPath+parsed.search)return match;
      return prefix+newPath+parsed.search;
    } catch {return match;}
  });
}

function rebaseString(text, oldRoot, newRoot, oldId, newId, resultsLinks=null) {
  // Tool result text often contains serialized JSON; decode it so escaped
  // Windows paths have the same treatment as structured event metadata.
  if (/^\s*[\[{]/.test(text)) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed) || isObject(parsed))
        return JSON.stringify(rebaseData(parsed, oldRoot, newRoot, oldId, newId, resultsLinks));
    } catch {}
  }
  const oldUrl = '/artifacts/' + encodeURIComponent(oldId) + '/';
  const escapedUrl = oldUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Absolute links generated by an earlier server should follow the new app's
  // origin too; exports never require the source host to remain reachable.
  let result = text.replace(new RegExp('https?://[^/\\s"<>]+' + escapedUrl, 'g'), oldUrl)
    .split(oldUrl).join('/artifacts/' + encodeURIComponent(newId) + '/');
  if(resultsLinks===true)result=rebaseResultsLinks(result,oldId,newId);
  const variants = [...new Set([oldRoot, oldRoot.replace(/\\/g, '/'), oldRoot.replace(/\//g, '\\')])]
    .filter(value => value.length > 1).sort((a, b) => b.length - a.length);
  for (const source of variants) {
    if (result === source) return newRoot;
    if (result.startsWith(source + '/') || result.startsWith(source + '\\'))
      return newRoot.replace(/\\/g, '/') + result.slice(source.length).replace(/\\/g, '/');
    const escaped = source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Prefix boundaries prevent rewriting a sibling such as session-1-backup.
    const expression = new RegExp('(^|[\\s"\'`(=])' + escaped + '(?=$|[\\\\/\\s"\'`)\\],;])', 'g');
    result = result.replace(expression, (_all, prefix) => prefix + newRoot);
  }
  return result;
}

function rebaseData(value, oldRoot, newRoot, oldId, newId, resultsLinks=null) {
  if (typeof value === 'string') return rebaseString(value, oldRoot, newRoot, oldId, newId, resultsLinks);
  if (Array.isArray(value)) return value.map(item => rebaseData(item, oldRoot, newRoot, oldId, newId, resultsLinks));
  if (isObject(value)) {
    // Only generated assistant/tool output owns these application links. User
    // text, input arguments, attachment names and notes retain their exact URLs.
    if(resultsLinks===null&&['user','assistant','toolResult'].includes(value.role))resultsLinks=value.role!=='user';
    if(resultsLinks===null&&['user','assistant','tool_result','upload','tool_call'].includes(value.type))resultsLinks=['assistant','tool_result'].includes(value.type);
    if(value.type==='toolCall')resultsLinks=false;
    const out = Object.create(null);
    for (const [key, item] of Object.entries(value)) out[key] = rebaseData(item, oldRoot, newRoot, oldId, newId,
      ['original_name','filename','attachments','arguments','title','notes'].includes(key)?false:resultsLinks);
    return out;
  }
  return value;
}

function rebaseStreamEvents(source, imported, oldRoot, newRoot, oldId, newId) {
  let chunks=[];
  const flush=()=>{
    if(!chunks.length)return;
    // A URL (including its query) can span arbitrary streaming chunks. Validate
    // the rendered text together, then preserve the event count and metadata.
    const text=chunks.map(index=>source[index].text).join('');
    const rebased=rebaseString(text,oldRoot,newRoot,oldId,newId,true);
    let offset=0;
    for(let part=0;part<chunks.length;part++){
      const index=chunks[part],end=part===chunks.length-1?rebased.length:Math.min(offset+source[index].text.length,rebased.length);
      imported[index].text=rebased.slice(offset,end);offset=end;
    }
    chunks=[];
  };
  for(let index=0;index<source.length;index++){
    const event=source[index],first=source[chunks[0]];
    if(first?.run_id&&event.run_id&&first.run_id!==event.run_id)flush();
    if(['user','tool_call','tool_result','done','error','upload','llm_replace'].includes(event.type))flush();
    if(['llm_delta','llm_replace'].includes(event.type)&&typeof event.text==='string')chunks.push(index);
  }
  flush();
}

function safeRemoveCreated(root, destination) {
  // This helper is used only for the freshly created, random import directory.
  const rel = path.relative(path.resolve(root), path.resolve(destination));
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))
    fail('Refusing to remove a path outside import storage.', 'INVALID_BUNDLE_PATH');
  assertUnlinked(destination);
  fs.rmSync(destination, {recursive: true, force: true});
}

export function importSessionBundle(buffer, {sessionsRoot, workspacesRoot}) {
  const {bundle, session, files} = parseBundle(buffer); // Validate all content before creating anything.
  const sessions = path.resolve(sessionsRoot), workspaces = path.resolve(workspacesRoot);
  assertUnlinked(sessions); assertUnlinked(workspaces);
  fs.mkdirSync(sessions, {recursive: true}); fs.mkdirSync(workspaces, {recursive: true});
  const id = 's_import_' + crypto.randomUUID().replace(/-/g, '');
  const destination = under(workspaces, id), sessionFile = under(sessions, id + '.json');
  const stagedSession = under(sessions, '.' + id + '.import');
  assertUnlinked(destination); assertUnlinked(sessionFile);
  const warnings = [{code: 'RUNTIME_NOT_INCLUDED', message: 'Models, API settings, Quantum ESPRESSO and pseudopotentials are not included. Configure them on the destination computer.'},
    {code: 'HISTORICAL_RESULTS', message: 'Imported calculation records are historical data and have not been verified on this computer.'}];
  if (Array.isArray(bundle.omitted) && bundle.omitted.length)
    warnings.push({code: 'EXCLUDED_FILES', message: 'Configuration, credential or model files were excluded from the export.', count: bundle.omitted.length});
  const importedAt = Date.now();
  const imported = rebaseData(session, bundle.source.workspace, destination, bundle.source.session_id, id);
  rebaseStreamEvents(session.events, imported.events, bundle.source.workspace, destination, bundle.source.session_id, id);
  imported.id = id; imported.updated = importedAt;
  imported.imported_from = {session_id: bundle.source.session_id, exported_at: bundle.exported_at,
    imported_at: importedAt, requires_local_verification: true, original_event_count: session.events.length};
  if (isObject(imported.run)) {
    const active = ACTIVE_STATUSES.has(imported.run.status) || imported.run.active === true;
    const budget=imported.run.budget?createRunBudget({state:imported.run.budget}).state:undefined;
    imported.run = {id:typeof imported.run.id==='string'?imported.run.id:crypto.randomUUID(),
      status: active ? 'interrupted' : (imported.run.status || 'interrupted'),...(budget?{budget}:{}),
      imported: true, imported_at: importedAt, reason: 'Conversation imported; no execution was resumed.'};
    if (active) warnings.push({code: 'RUN_INTERRUPTED', message: 'An active source run was imported as interrupted. Import never resumes execution.'});
  }
  // Remove transient provider usage: a new provider/model must calculate its own usage.
  delete imported.context;
  fs.mkdirSync(destination); // Exclusive creation: never use recursive=true for this directory.
  let published = false, wroteStagedSession = false;
  try {
    const provenance = '.perfumer-import-' + crypto.randomBytes(6).toString('hex');
    const quarantined = [];
    for (const file of files) {
      const sensitiveState = STATE_FILES.has(file.path.toLowerCase());
      const outputName = sensitiveState ? provenance + '/' + file.path : file.path;
      const output = under(destination, outputName);
      assertUnlinked(output);
      fs.mkdirSync(path.dirname(output), {recursive: true});
      assertUnlinked(output);
      fs.writeFileSync(output, file.data, {flag: 'wx'});
      if (sensitiveState) quarantined.push({original_path: file.path, preserved_path: outputName, sha256: hash(file.data)});
    }
    if (quarantined.length) {
      fs.writeFileSync(under(destination, 'relaxation-state.json'), JSON.stringify({converged: false,
        engine: 'imported historical result; local QE verification required', imported: true}), {flag: 'wx'});
      fs.writeFileSync(under(destination, provenance + '/manifest.json'), JSON.stringify({source: bundle.source.session_id,
        imported_at: importedAt, files: quarantined}), {flag: 'wx'});
      warnings.push({code: 'COMPUTATION_STATE_QUARANTINED', message: 'Original AI/QE state files were preserved as provenance. Fresh local relaxation is required before using verified relaxed bands or resuming optimization.'});
    }
    imported.imported_from.warnings = warnings;
    assertUnlinked(sessionFile);
    assertUnlinked(stagedSession);
    // Publish a complete JSON inode with exclusive link creation. A crash can
    // leave a hidden staging file, but never a half-written visible session.
    const stagedFd = fs.openSync(stagedSession, 'wx');
    wroteStagedSession = true;
    try { fs.writeFileSync(stagedFd, JSON.stringify(imported)); }
    finally { fs.closeSync(stagedFd); }
    fs.linkSync(stagedSession, sessionFile);
    published = true;
    return {id, title: typeof imported.title === 'string' ? imported.title : 'Imported conversation', file_count: files.length, warnings};
  } finally {
    if (wroteStagedSession) { try { fs.unlinkSync(stagedSession); } catch {} }
    if (!published) safeRemoveCreated(workspaces, destination);
  }
}
