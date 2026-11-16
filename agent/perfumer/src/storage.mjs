/** Local file operations that preserve original uploads and calculation results. */
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';

export class StorageError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
    this.status = status;
  }
}

export function validateSessionId(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,120}$/.test(id))
    throw new StorageError('Invalid session ID.', 'INVALID_SESSION_ID', 400);
  return id;
}

function childPath(root, ...parts) {
  const base = path.resolve(root);
  const target = path.resolve(base, ...parts);
  const relative = path.relative(base, target);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
    throw new StorageError('The file path is outside its storage directory.', 'INVALID_STORAGE_PATH', 400);
  // Reject redirected children: a workspace or archive junction must not send
  // writes outside the intended tree. The configured root itself may be a link.
  let current = base;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink())
        throw new StorageError('Linked storage paths are not supported.', 'LINKED_STORAGE_PATH', 400);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return target;
}

export function isSessionDeleted(sessionsRoot, id) {
  validateSessionId(id);
  const marker=childPath(sessionsRoot,'.deleted',`${id}.json`);
  try {
    if(!fs.lstatSync(marker).isFile())throw new StorageError('Invalid deletion marker.','INVALID_DELETION_MARKER',400);
    return true;
  }catch(error){if(error.code==='ENOENT')return false;throw error;}
}

export function assertSessionNotDeleted(sessionsRoot, id) {
  if(isSessionDeleted(sessionsRoot,id))throw new StorageError('This conversation was permanently deleted. Start a new conversation.','SESSION_DELETED',410);
}

function unlinkedAbsolute(target) {
  const absolute=path.resolve(target), root=path.parse(absolute).root;
  let current=root;
  for(const part of absolute.slice(root.length).split(path.sep).filter(Boolean)){
    current=path.join(current,part);
    try {
      if(fs.lstatSync(current).isSymbolicLink())throw new StorageError('Permanent deletion refuses symbolic links or junctions.','LINKED_STORAGE_PATH',400);
    }catch(error){if(error.code==='ENOENT')return;throw error;}
  }
}

function below(root,target) {
  const relative=path.relative(root,target);
  return !!relative&&relative!=='..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative);
}

function assertNoLiveSessionWorkers(workspace) {
  let commands;
  try {
    if(process.platform==='win32'){
      const script="$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { $_.CommandLine -match '(worker|run_qe_wsl)\\.py' } | Select-Object -ExpandProperty CommandLine | ConvertTo-Json -Compress";
      const output=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],
        {encoding:'utf8',windowsHide:true,timeout:15000,maxBuffer:4*1024*1024}).trim();
      const parsed=output?JSON.parse(output):[];
      commands=Array.isArray(parsed)?parsed:[parsed];
    }else{
      commands=execFileSync('ps',['-axo','args='],{encoding:'utf8',timeout:10000,maxBuffer:8*1024*1024}).split('\n');
    }
  }catch(error){throw new StorageError(`Cannot verify that this session's workers have stopped (${error.code||error.message}). Retry after checking the local worker service.`,
    'WORKER_STATUS_UNAVAILABLE',409);}
  const normalize=value=>process.platform==='win32'?String(value).replaceAll('\\','/').toLowerCase():String(value);
  const native=normalize(workspace), paths=[native];
  if(process.platform==='win32'&&/^[a-z]:\//.test(native))paths.push('/mnt/'+native[0]+'/'+native.slice(3));
  const escaped=value=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const patterns=paths.map(value=>new RegExp(escaped(value)+"(?=[/\\s\"']|$)"));
  if(commands.some(command=>/(?:worker|run_qe_wsl)\.py(?:[\s"']|$)/i.test(String(command))
    &&patterns.some(pattern=>pattern.test(normalize(command)))))
    throw new StorageError('A worker for this conversation is still running. Wait for it to stop before permanent deletion.',
      'SESSION_WORKER_ACTIVE',409);
}

/** Delete exactly one session and workspace. A content-free marker prevents stale writes. */
export function deleteSessionPermanently(sessionsRoot, workspacesRoot, id, {terminalRun}={}) {
  validateSessionId(id);
  const sessions=path.resolve(sessionsRoot), workspaces=path.resolve(workspacesRoot);
  if(sessions===workspaces||below(sessions,workspaces)||below(workspaces,sessions))
    throw new StorageError('Session and workspace roots must be separate directories.','OVERLAPPING_STORAGE_ROOTS',400);
  for(const root of [sessions,workspaces])unlinkedAbsolute(root);
  const active=childPath(sessions,`${id}.json`), archived=childPath(sessions,'archive',`${id}.json`);
  const workspace=childPath(workspaces,id), marker=childPath(sessions,'.deleted',`${id}.json`);
  const plan=[];
  const inspect=(target,root,directory=false)=>{
    unlinkedAbsolute(target);
    let stat;
    try {stat=fs.lstatSync(target);}catch(error){if(error.code==='ENOENT')return false;throw error;}
    if(directory?!stat.isDirectory():!stat.isFile())throw new StorageError('Unexpected storage entry type.','INVALID_STORAGE_ENTRY',400);
    if(!below(fs.realpathSync(root),fs.realpathSync(target)))throw new StorageError('Deletion target resolves outside its storage root.','INVALID_STORAGE_PATH',400);
    plan.push({target,root,directory,dev:stat.dev,ino:stat.ino});
    return true;
  };
  for(const file of [active,archived])if(inspect(file,sessions)){
    let session;
    try{session=JSON.parse(fs.readFileSync(file,'utf8'));}catch{throw new StorageError('Cannot verify the session record.','INVALID_SESSION_FILE',400);}
    if(session.id!==id)throw new StorageError('The stored session ID does not match the requested ID.','SESSION_ID_MISMATCH',409);
    const finishedLocally=terminalRun?.id===session.run?.id&&['completed','failed','cancelled','interrupted'].includes(terminalRun?.status);
    if(['queued','running','cancelling'].includes(session.run?.status)&&!finishedLocally)
      throw new StorageError('Wait for this conversation to finish before permanent deletion.','SESSION_ACTIVE',409);
  }
  // Scan the complete tree before touching any content. Nested links, including
  // Windows junctions, fail closed even when their targets happen to be local.
  if(inspect(workspace,workspaces,true)){
    const pending=[workspace];
    while(pending.length){
      const parent=pending.pop();
      for(const name of fs.readdirSync(parent)){
        const target=childPath(parent,name), stat=fs.lstatSync(target);
        inspect(target,workspaces,stat.isDirectory());
        if(stat.isDirectory())pending.push(target);
      }
    }
  }
  // Interrupted atomic saves may leave exact per-session transcript temporaries.
  if(fs.existsSync(sessions))for(const name of fs.readdirSync(sessions)){
    if(new RegExp(`^(?:\\.${id}\\.\\d+\\.[a-fA-F0-9-]+|${id}\\.json\\.[a-fA-F0-9-]+)\\.tmp$`).test(name))
      inspect(childPath(sessions,name),sessions);
  }
  const alreadyDeleted=isSessionDeleted(sessions,id);
  if(!plan.length){
    if(alreadyDeleted)return {ok:true,id,deleted:true,files_deleted:true};
    throw new StorageError('Conversation not found.','SESSION_NOT_FOUND',404);
  }
  // Reject a case-insensitive alias rather than risk deleting another ID on Windows.
  if(fs.existsSync(workspace)&&path.basename(fs.realpathSync(workspace))!==id)
    throw new StorageError('The workspace name differs from the requested ID.','SESSION_ID_MISMATCH',409);
  if(plan.some(entry=>below(workspaces,entry.target)))assertNoLiveSessionWorkers(workspace);
  unlinkedAbsolute(marker);
  fs.mkdirSync(path.dirname(marker),{recursive:true});
  if(!alreadyDeleted)fs.writeFileSync(marker,JSON.stringify({id,deleted_at:Date.now()}),{flag:'wx',mode:0o600});
  try {
    // Children first. Recheck path and inode before each exact unlink/rmdir;
    // recursive deletion is intentionally avoided here.
    plan.sort((a,b)=>b.target.split(path.sep).length-a.target.split(path.sep).length);
    for(const entry of plan){
      unlinkedAbsolute(entry.target);
      const stat=fs.lstatSync(entry.target);
      if(stat.dev!==entry.dev||stat.ino!==entry.ino||stat.isDirectory()!==entry.directory
        ||!below(fs.realpathSync(entry.root),fs.realpathSync(entry.target)))
        throw new StorageError('Storage changed while deleting this conversation.','STORAGE_CHANGED',409);
      if(entry.directory)fs.rmdirSync(entry.target);else fs.unlinkSync(entry.target);
    }
  }catch(error){throw new StorageError(`Permanent deletion did not finish (${error.code||'filesystem error'}: ${error.message}). Retry permanent deletion; this conversation remains inaccessible.`,
    'SESSION_DELETE_INCOMPLETE',500);}
  return {ok:true,id,deleted:true,files_deleted:true};
}

export function safeUploadName(originalName) {
  // Both separators are recognized on every platform, including Windows paths
  // supplied to a Linux server. Unicode names remain readable in download links.
  let name = String(originalName || 'upload.bin').normalize('NFC').split(/[\\/]/).at(-1);
  name = name.replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_').replace(/[. ]+$/g, '');
  if (!name || name === '.' || name === '..') name = 'upload.bin';
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name)) name = '_' + name;
  // The file tools refuse Windows short-name aliases and calculation control names; store a readable equivalent.
  name = name.replace(/~(?=\d)/g, '_');
  if (/^(?:\.perfumer-jobs|job-.*\.json|result-.*\.json|cancel-.*)$/i.test(name)) name = 'upload-' + name;
  const ext = Array.from(path.extname(name)).slice(0, 24).join('');
  const stem = path.extname(name) ? name.slice(0, -path.extname(name).length) : name;
  return Array.from(stem).slice(0, 120 - Array.from(ext).length).join('') + ext;
}

export function saveUpload(workspacesRoot, sessionId, originalName, bytes) {
  validateSessionId(sessionId);
  if (!(bytes instanceof Uint8Array) || bytes.length === 0)
    throw new StorageError('The uploaded file is empty or invalid.', 'EMPTY_UPLOAD', 400);
  const uploads = childPath(workspacesRoot, sessionId, 'uploads');
  fs.mkdirSync(uploads, {recursive: true});
  const requested = safeUploadName(originalName);
  const ext = path.extname(requested);
  const stem = ext ? requested.slice(0, -ext.length) : requested;
  for (let n = 1; n <= 10000; n++) {
    const filename = n === 1 ? requested : `${stem} (${n})${ext}`;
    const destination = childPath(uploads, filename);
    try {
      // wx is exclusive at the filesystem level, even for concurrent uploads.
      fs.writeFileSync(destination, bytes, {flag: 'wx'});
      return {path: `uploads/${filename}`, filename, original_name: String(originalName || 'upload.bin'), size: bytes.length};
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new StorageError('Too many uploads share this filename.', 'UPLOAD_NAME_EXHAUSTED', 409);
}

function moveSession(sessionsRoot, id, archive) {
  validateSessionId(id);
  assertSessionNotDeleted(sessionsRoot,id);
  const source = childPath(sessionsRoot, ...(archive ? [] : ['archive']), `${id}.json`);
  const destination = childPath(sessionsRoot, ...(archive ? ['archive'] : []), `${id}.json`);
  let sourceStat;
  try { sourceStat = fs.lstatSync(source); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw new StorageError(archive ? 'Session not found.' : 'Archived session not found.',
      archive ? 'SESSION_NOT_FOUND' : 'ARCHIVE_NOT_FOUND', 404);
  }
  if (!sourceStat.isFile())
    throw new StorageError('The session must be a regular JSON file.', 'INVALID_SESSION_FILE', 400);
  fs.mkdirSync(path.dirname(destination), {recursive: true});
  try {
    // rename() can overwrite its target. A hard link creates the destination
    // exclusively, then removing the source completes the same-volume move.
    try { fs.linkSync(source, destination); }
    catch (error) {
      if (!['EXDEV', 'EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error;
      fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
    }
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new StorageError(archive ? 'An archive already exists for this session.' : 'An active session already exists with this ID.',
      'SESSION_CONFLICT', 409);
  }
  // An interruption here leaves both copies intact. A future attempt reports a
  // conflict instead of overwriting either copy or discarding calculation data.
  fs.unlinkSync(source);
  return {id, archived: archive, path: destination};
}

export function archiveSession(sessionsRoot, id) {
  return moveSession(sessionsRoot, id, true);
}

export function restoreSession(sessionsRoot, id) {
  return moveSession(sessionsRoot, id, false);
}

export function listArchivedSessions(sessionsRoot) {
  const archive = childPath(sessionsRoot, 'archive');
  if (!fs.existsSync(archive)) return [];
  return fs.readdirSync(archive).filter(name => /^[a-zA-Z0-9_-]{1,120}\.json$/.test(name)).flatMap(name => {
    try {
      if(isSessionDeleted(sessionsRoot,name.slice(0,-5)))return [];
      const file = childPath(archive, name);
      if (!fs.lstatSync(file).isFile()) return [];
      const session = JSON.parse(fs.readFileSync(file, 'utf8'));
      return [{id: name.slice(0, -5), title: session.title || 'untitled', created: session.created,
        updated: session.updated, turns: (session.events || []).filter(event => event.type === 'user').length,
        archived: true}];
    } catch { return []; }
  }).sort((a, b) => (b.updated || 0) - (a.updated || 0));
}
