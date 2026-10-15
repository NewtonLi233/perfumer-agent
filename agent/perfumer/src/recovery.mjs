/** Ask orphaned local workers to stop after server recovery. Never kill a process. */
import fs from 'node:fs';
import path from 'node:path';

const JOB_NAME = /^job-(\d{1,16})-([a-z0-9]{1,12})\.json$/;
const MATERIAL_TOOLS = new Set(['inspect_structure', 'prepare_structure', 'relax_structure', 'predict_band_structure']);
const MAX_JOB_BYTES = 1024 * 1024;

function problem(code, message) { return Object.assign(new Error(message), {code}); }
function samePath(left, right) { return path.relative(path.resolve(left), path.resolve(right)) === ''; }

function assertUnlinked(target) {
  const absolute = path.resolve(target), parsed = path.parse(absolute);
  let current = parsed.root;
  for (const part of absolute.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) throw problem('LINKED_PATH', 'Linked recovery paths are not supported.');
    } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  }
}

function exactStoredPath(stored, expected) {
  if (typeof stored !== 'string' || !path.isAbsolute(stored) || /[\0\r\n]/.test(stored)
    || stored.split(/[\\/]/).some(part => part === '..') || !samePath(stored, expected))
    throw problem('PATH_MISMATCH', 'The recorded job path does not match this workspace and job ID.');
  assertUnlinked(stored);
}

function assertRealParent(file, workspaceReal) {
  assertUnlinked(file);
  if (!samePath(fs.realpathSync(path.dirname(file)), workspaceReal))
    throw problem('REALPATH_MISMATCH', 'The job file or cancellation marker resolves outside its workspace.');
  if (fs.existsSync(file) && !samePath(fs.realpathSync(file), path.join(workspaceReal, path.basename(file))))
    throw problem('REALPATH_MISMATCH', 'The job file resolves outside its workspace.');
}

function readJob(file, workspaceReal) {
  assertRealParent(file, workspaceReal);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > MAX_JOB_BYTES)
    throw problem('INVALID_JOB_FILE', 'The job must be a regular JSON file smaller than 1 MiB.');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size)
      throw problem('WORKSPACE_CHANGED', 'The workspace changed during recovery.');
    const bytes = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw problem('WORKSPACE_CHANGED', 'The job changed during recovery.');
      offset += count;
    }
    if (fs.fstatSync(fd).size !== opened.size)
      throw problem('WORKSPACE_CHANGED', 'The job changed during recovery.');
    const job = JSON.parse(bytes.toString('utf8'));
    if (!job || typeof job !== 'object' || Array.isArray(job)) throw problem('INVALID_JOB', 'Invalid job JSON.');
    return job;
  } finally { fs.closeSync(fd); }
}

/**
 * Pass recoverInterrupted().recovered. Only jobs in the recovered run's time
 * interval and original local workspace are eligible; imported jobs are inert.
 * Every failure is returned as data so startup can still complete.
 */
export function requestInterruptedJobCancellation(recovered, workspacesRoot) {
  const summary = {requested: 0, already_requested: 0, skipped: 0, errors: 0, results: []};
  const record = (item, status, reason, extra = {}) => {
    const count = status === 'requested' ? 'requested' : status === 'already_requested' ? 'already_requested'
      : status === 'error' ? 'errors' : 'skipped';
    summary[count]++;
    if (summary.results.length < 200) summary.results.push({sessionId: item?.sessionId || null,
      runId: item?.run?.id || null, status, reason, ...extra});
  };
  let root;
  try {
    if (!Array.isArray(recovered)) throw problem('INVALID_RECOVERY', 'Recovered runs must be an array.');
    if (typeof workspacesRoot !== 'string' || !workspacesRoot) throw problem('INVALID_ROOT', 'A workspace root is required.');
    root = path.resolve(workspacesRoot);
    assertUnlinked(root);
    if (!fs.existsSync(root)) return summary;
    if (!fs.lstatSync(root).isDirectory()) throw problem('INVALID_ROOT', 'Workspace root is not a directory.');
  } catch (error) { record(null, 'error', error.code || 'RECOVERY_ERROR', {error: String(error.message)}); return summary; }
  const visited = new Set();
  for (const item of recovered) {
    try {
      const run = item?.run;
      if (!item || typeof item.sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,120}$/.test(item.sessionId)
        || !run || run.status !== 'interrupted' || run.imported === true || typeof run.id !== 'string'
        || !run.id || !Number.isSafeInteger(run.started_at) || !Number.isSafeInteger(run.ended_at)
        || run.started_at < 0 || run.ended_at < run.started_at || run.ended_at > Date.now() + 1000) {
        record(item, 'skipped', 'INVALID_OR_IMPORTED_RUN'); continue;
      }
      const identity = item.sessionId + ':' + run.id;
      if (visited.has(identity)) { record(item, 'skipped', 'DUPLICATE_RUN'); continue; }
      visited.add(identity);
      const workspace = path.join(root, item.sessionId);
      assertUnlinked(workspace);
      if (!fs.existsSync(workspace)) { record(item, 'skipped', 'WORKSPACE_MISSING'); continue; }
      if (!fs.lstatSync(workspace).isDirectory()) throw problem('INVALID_WORKSPACE', 'Session workspace is not a directory.');
      const workspaceReal = fs.realpathSync(workspace), rootReal = fs.realpathSync(root);
      if (!samePath(path.dirname(workspaceReal), rootReal)) throw problem('REALPATH_MISMATCH', 'Session workspace resolves outside storage.');
      let candidates = 0;
      for (const filename of fs.readdirSync(workspace)) {
        const match = JOB_NAME.exec(filename);
        if (!match) continue;
        if (++candidates > 10000) {record(item, 'error', 'TOO_MANY_JOBS'); break;}
        const timestamp = Number(match[1]);
        if (!Number.isSafeInteger(timestamp) || timestamp < run.started_at || timestamp > run.ended_at) {
          record(item, 'skipped', 'OUTSIDE_RUN_INTERVAL', {job: filename}); continue;
        }
        try {
          const id = match[1] + '-' + match[2], jobPath = path.join(workspace, filename);
          const expectedCancel = path.join(workspace, 'cancel-' + id);
          const expectedResult = path.join(workspace, 'result-' + id + '.json');
          const job = readJob(jobPath, workspaceReal);
          if (job.session !== item.sessionId || !MATERIAL_TOOLS.has(job.tool))
            throw problem('JOB_MISMATCH', 'The job does not belong to this session or material worker.');
          exactStoredPath(job.workspace, workspace);
          if (!samePath(fs.realpathSync(job.workspace), workspaceReal)) throw problem('REALPATH_MISMATCH', 'Job workspace does not resolve locally.');
          exactStoredPath(job.cancelPath, expectedCancel);
          exactStoredPath(job.resultPath, expectedResult);
          assertRealParent(expectedCancel, workspaceReal);
          assertRealParent(expectedResult, workspaceReal);
          if (fs.existsSync(expectedResult)) {
            record(item, 'skipped', 'RESULT_ALREADY_EXISTS', {job: filename}); continue;
          }
          if (fs.existsSync(expectedCancel)) {
            if (!fs.lstatSync(expectedCancel).isFile()) throw problem('INVALID_CANCEL_FILE', 'Cancellation marker is not a regular file.');
            record(item, 'already_requested', 'CANCEL_MARKER_EXISTS', {job: filename}); continue;
          }
          // Exclusive creation prevents overwriting a marker, link or any
          // concurrently created file. No PID or process identity is trusted.
          const fd = fs.openSync(expectedCancel, fs.constants.O_WRONLY | fs.constants.O_CREAT
            | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
          try { fs.writeFileSync(fd, 'cancel: interrupted server run\n'); }
          finally { fs.closeSync(fd); }
          record(item, 'requested', 'CANCEL_MARKER_CREATED', {job: filename, marker: path.basename(expectedCancel)});
        } catch (error) {
          record(item, 'error', error.code || 'INVALID_JOB', {job: filename, error: String(error.message)});
        }
      }
    } catch (error) { record(item, 'error', error.code || 'RECOVERY_ERROR', {error: String(error.message)}); }
  }
  return summary;
}
