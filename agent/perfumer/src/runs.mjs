/** Persisted task events and reconnectable streams; connections never own a task. */
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {validateSessionId, assertSessionNotDeleted, isSessionDeleted} from './storage.mjs';

export const ACTIVE_RUN_STATUSES = new Set(['queued', 'running', 'cancelling']);
export const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'budget_stopped']);

export class RunError extends Error {
  constructor(message, code, status = 409) {
    super(message);
    this.name = 'RunError';
    this.code = code;
    this.status = status;
  }
}

/** Synchronous atomic writer, also usable by server saveSession outside a run. */
export function atomicSaveSession(sessionsRoot, session) {
  validateSessionId(session?.id);
  assertSessionNotDeleted(sessionsRoot,session.id);
  const root = path.resolve(sessionsRoot);
  fs.mkdirSync(root, {recursive: true});
  const destination = path.join(root, `${session.id}.json`);
  const temporary = path.join(root, `.${session.id}.${process.pid}.${randomUUID()}.tmp`);
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(session), 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(temporary, destination);
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    // This exact temporary file was created inside the resolved sessions root.
    try { fs.unlinkSync(temporary); } catch {}
    throw error;
  }
}

const copy = value => structuredClone(value);
const errorText = error => error == null ? null : String(error?.message || error);
function sequenceOf(session) {
  return (session.events || []).reduce((maximum, event) =>
    Number.isSafeInteger(event.seq) ? Math.max(maximum, event.seq) : maximum,
  Number.isSafeInteger(session.run?.seq) ? session.run.seq : 0);
}

/** A cursor into the saved transcript, not a second per-connection event buffer. */
class RunSubscription {
  constructor(run, afterSeq) {
    this.run = run;
    this.afterSeq = afterSeq;
    this.index = 0;
    this.closed = false;
    this.wake = null;
    this.pending = Promise.resolve();
    run.subscriptions.add(this);
  }

  [Symbol.asyncIterator]() { return this; }
  next() {
    const next = this.pending.then(() => this.read());
    this.pending = next.then(() => {}, () => {});
    return next;
  }
  async read() {
    while (!this.closed) {
      const events = this.run.session.events;
      while (this.index < events.length) {
        const event = events[this.index++];
        if (event.run_id === this.run.id && event.seq > this.afterSeq) {
          this.afterSeq = event.seq;
          return {done: false, value: copy(event)};
        }
      }
      if (!this.run.active) break;
      await new Promise(resolve => { this.wake = resolve; });
    }
    this.close();
    return {done: true, value: undefined};
  }
  notify() { const wake = this.wake; this.wake = null; wake?.(); }
  close() {
    if (!this.closed) {
      this.closed = true;
      this.run.subscriptions.delete(this);
      this.notify();
      this.run.manager.release(this.run);
    }
  }
  return() { this.close(); return Promise.resolve({done: true, value: undefined}); }
  throw(error) { this.close(); return Promise.reject(error); }
}

class Run {
  constructor(manager, session, state) {
    this.manager = manager;
    this.session = session;
    this.runState = state;
    this.controller = new AbortController();
    this.subscriptions = new Set();
    this.timer = null;
    this.dirty = false;
    this.lastSavedAt = 0;
    this.persistenceError = null;
    this.disposed = false;
  }

  get id() { return this.runState.id; }
  get signal() { return this.controller.signal; }
  get status() { return this.runState.status; }
  get state() { return copy(this.runState); }
  get active() { return !this.disposed && ACTIVE_RUN_STATUSES.has(this.status); }
  get subscriberCount() { return this.subscriptions.size; }

  /** Append one serializable event; seq/run_id are always assigned by the manager. */
  emit(event) {
    if (!this.active) return null; // Ignore callbacks arriving after task completion.
    if (!event || typeof event.type !== 'string')
      throw new TypeError('Run events require a string type.');
    if (['done', 'run_status'].includes(event.type))
      throw new RunError('Use run.finish(), markRunning() or cancel() for lifecycle events.', 'RESERVED_RUN_EVENT', 400);
    if(event.type==='tool_call')event={...event,call_id:event.call_id||randomUUID(),status:'running'};
    if(event.type==='tool_result'){
      const pending=this.pendingTools();
      const call=event.call_id?pending.find(item=>item.call_id===event.call_id):pending.find(item=>item.name===event.name);
      event={...event,call_id:event.call_id||call?.call_id||randomUUID(),status:event.status||(event.isError?'failed':'completed')};
    }
    return this.append(event);
  }

  pendingTools() {
    const pending=[];
    for(const event of this.session.events||[]){
      if(event.run_id!==this.id)continue;
      if(event.type==='tool_call')pending.push(event);
      if(event.type==='tool_result'){
        const index=event.call_id?pending.findIndex(item=>item.call_id===event.call_id):pending.findIndex(item=>item.name===event.name);
        if(index>=0)pending.splice(index,1);
      }
    }
    return pending;
  }

  append(event) {
    if(this.disposed)return null;
    const value = JSON.parse(JSON.stringify(event));
    value.timestamp ??= Date.now();
    if (this.runState.seq >= Number.MAX_SAFE_INTEGER)
      throw new RunError('The event sequence is exhausted.', 'RUN_SEQUENCE_EXHAUSTED', 500);
    value.seq = ++this.runState.seq;
    value.run_id = this.id;
    this.session.events.push(value);
    this.session.updated = Date.now();
    this.dirty = true;
    this.scheduleSave();
    for (const subscription of this.subscriptions) subscription.notify();
    return copy(value);
  }

  statusEvent() {
    return this.append({type: 'run_status', run: {...this.runState, seq: this.runState.seq + 1}});
  }

  markRunning() {
    if (this.status === 'queued') {
      this.runState.status = 'running';
      this.statusEvent();
      this.flush();
    }
    return this.state;
  }

  /** Explicit user cancellation only. The runner must still finish cleanup. */
  cancel() {
    if (!this.active || this.status === 'cancelling') return this.state;
    this.runState.status = 'cancelling';
    this.runState.cancel_requested_at = Date.now();
    this.statusEvent();
    const reason = new Error('The user cancelled this run.');
    reason.name = 'AbortError'; reason.code = 'USER_CANCELLED';
    try { this.flush(); }
    finally { this.controller.abort(reason); }
    return this.state;
  }

  /** Call only after the LLM/tool runner has actually stopped or completed. */
  finish(status = 'completed', error = null) {
    if (!TERMINAL_RUN_STATUSES.has(status))
      throw new RunError('Invalid terminal run status.', 'INVALID_RUN_STATUS', 400);
    if (!this.active) { this.flush(); return this.state; }
    if (status === 'cancelled' && this.status !== 'cancelling')
      throw new RunError('Only an explicitly cancelled run can finish as cancelled.', 'INVALID_RUN_TRANSITION');
    if (this.status === 'cancelling' && status !== 'interrupted') status = 'cancelled';
    const pending=this.pendingTools();
    if(pending.length&&status==='completed'){
      status='failed';error ||= 'A tool ended without reporting a result.';
    }
    const zh=this.session.language==='zh';
    for(const call of pending)this.emit({type:'tool_result',name:call.name,call_id:call.call_id,
      result:{},isError:status!=='cancelled',status,
      summary:status==='cancelled'?(zh?'已取消。':'Cancelled.'):
        status==='interrupted'?(zh?'运行中断，未自动重新计算。':'Interrupted; no calculation was restarted.'):
        (zh?'工具未完成。':'The tool did not finish.'),synthetic:true});
    this.runState.status = status;
    this.runState.ended_at = Date.now();
    this.runState.elapsed_ms = Math.max(0,this.runState.ended_at-this.runState.started_at);
    this.runState.error = errorText(error);
    this.statusEvent();
    this.append({type: 'done', status, run: {...this.runState, seq: this.runState.seq + 1}});
    // Wake subscribers even if the immediate save fails. The caller receives the
    // save error and can retry flush(); the event transcript remains in memory.
    try { this.flush(); }
    finally {
      for (const subscription of this.subscriptions) subscription.notify();
      this.manager.release(this);
    }
    return this.state;
  }

  subscribe(afterSeq = 0) {
    if(this.disposed)throw new RunError('This conversation was permanently deleted.','SESSION_DELETED',410);
    assertSessionNotDeleted(this.manager.sessionsRoot,this.session.id);
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || afterSeq > this.runState.seq)
      throw new RunError('Invalid event cursor.', 'INVALID_EVENT_CURSOR', 400);
    this.manager.track(this);
    return new RunSubscription(this, afterSeq);
  }

  scheduleSave() {
    if(this.disposed)return;
    if (this.timer !== null) return;
    const wait = Math.max(0, this.manager.flushIntervalMs - (Date.now() - this.lastSavedAt));
    this.timer = setTimeout(() => {
      this.timer = null;
      try { this.flush(); }
      catch (error) { this.manager.onPersistenceError?.(error, this.session); }
    }, wait);
    this.timer.unref?.();
  }

  flush() {
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
    if(this.disposed){this.dirty=false;return this.state;}
    if (!this.dirty) return this.state;
    try {
      assertSessionNotDeleted(this.manager.sessionsRoot,this.session.id);
      const result = this.manager.saveSession(this.session);
      if (result && typeof result.then === 'function')
        throw new TypeError('RunManager saveSession must be a synchronous atomic writer.');
      this.dirty = false;
      this.persistenceError = null;
      this.lastSavedAt = Date.now();
    } catch (error) {
      this.persistenceError = error;
      throw error;
    }
    return this.state;
  }

  dispose() {
    if(this.timer!==null){clearTimeout(this.timer);this.timer=null;}
    this.disposed=true;this.dirty=false;this.persistenceError=null;
    for(const subscription of [...this.subscriptions]){subscription.onDeleted?.();subscription.close();}
    this.session={id:this.session.id,events:[],messages:[]};
    this.runState={id:this.id,status:'deleted',seq:0};
  }
}

export class RunManager {
  constructor({sessionsRoot, saveSession, flushIntervalMs = 500, onPersistenceError} = {}) {
    if (!sessionsRoot) throw new TypeError('sessionsRoot is required.');
    if (!Number.isFinite(flushIntervalMs) || flushIntervalMs < 1)
      throw new TypeError('flushIntervalMs must be positive.');
    this.sessionsRoot = path.resolve(sessionsRoot);
    this.flushIntervalMs = flushIntervalMs;
    this.saveSession = saveSession || (session => atomicSaveSession(this.sessionsRoot, session));
    this.onPersistenceError = onPersistenceError;
    this.activeRuns = new Map();
    this.retainedRuns = new Map();
  }

  start(session, {status = 'running', budget} = {}) {
    validateSessionId(session?.id);
    assertSessionNotDeleted(this.sessionsRoot,session.id);
    if (!['queued', 'running'].includes(status))
      throw new RunError('A run starts queued or running.', 'INVALID_RUN_STATUS', 400);
    if (this.isActive(session.id))
      throw new RunError('This session already has an active run.', 'RUN_ALREADY_ACTIVE');
    if (fs.existsSync(path.join(this.sessionsRoot, 'archive', `${session.id}.json`)))
      throw new RunError('Restore this archived session before starting a run.', 'SESSION_ARCHIVED');
    session.events ||= [];
    if (!Array.isArray(session.events)) throw new TypeError('Session events must be an array.');
    const state = {id: randomUUID(), status, started_at: Date.now(), ended_at: null,
      error: null, seq: sequenceOf(session), ...(budget?{budget:copy(budget)}:{})};
    session.run = state;
    const run = new Run(this, session, state);
    this.activeRuns.set(session.id, run);
    this.track(run);
    try { run.statusEvent(); run.flush(); }
    catch (error) { run.dispose(); this.activeRuns.delete(session.id);this.retainedRuns.delete(session.id);throw error; }
    return run;
  }

  get(sessionId) {
    validateSessionId(sessionId);
    assertSessionNotDeleted(this.sessionsRoot,sessionId);
    if (this.activeRuns.has(sessionId)) return this.activeRuns.get(sessionId);
    let session;
    try { session = JSON.parse(fs.readFileSync(path.join(this.sessionsRoot, `${sessionId}.json`), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (!session.run) return null;
    session.events ||= [];
    return new Run(this, session, session.run);
  }

  isActive(sessionId) { return !!this.get(sessionId)?.active; }

  cancel(sessionId) {
    validateSessionId(sessionId);
    const run = this.activeRuns.get(sessionId);
    if (!run) {
      const saved = this.get(sessionId);
      if (!saved) throw new RunError('Run not found.', 'RUN_NOT_FOUND', 404);
      if (saved.active)
        throw new RunError('This run belongs to an earlier server process. Recover interrupted runs first.', 'RUN_NOT_ATTACHED');
      return saved.state;
    }
    return run.cancel();
  }

  release(run) {
    // Keep only running tasks in the manager. Completed transcripts can be read
    // from disk on reconnect; existing iterators retain their own run reference.
    if (this.activeRuns.get(run.session.id) === run && !run.active && !run.dirty)
      this.activeRuns.delete(run.session.id);
    if(!run.active&&!run.dirty&&!run.subscriberCount&&run.timer===null){
      const retained=this.retainedRuns.get(run.session.id);
      retained?.delete(run);
      if(!retained?.size)this.retainedRuns.delete(run.session.id);
    }
  }

  track(run) {
    const id=run.session.id;
    if(!this.retainedRuns.has(id))this.retainedRuns.set(id,new Set());
    this.retainedRuns.get(id).add(run);
  }

  /** Invalidate terminal streams/timers after deletion, including failed saves. */
  forget(sessionId) {
    validateSessionId(sessionId);
    const retained=new Set(this.retainedRuns.get(sessionId)||[]);
    if(this.activeRuns.has(sessionId))retained.add(this.activeRuns.get(sessionId));
    if([...retained].some(run=>run.active))throw new RunError('Cannot forget an active conversation.','SESSION_ACTIVE');
    if(!isSessionDeleted(this.sessionsRoot,sessionId)&&this.get(sessionId)?.active)
      throw new RunError('Cannot forget an active conversation.','SESSION_ACTIVE');
    for(const run of retained)run.dispose();
    this.activeRuns.delete(sessionId);this.retainedRuns.delete(sessionId);
  }

  /** Startup recovery marks abandoned tasks; it never runs or restarts a tool. */
  recoverInterrupted() {
    fs.mkdirSync(this.sessionsRoot, {recursive: true});
    const recovered = [], errors = [];
    for (const filename of fs.readdirSync(this.sessionsRoot)) {
      if (!/^[a-zA-Z0-9_-]{1,120}\.json$/.test(filename)) continue;
      const id = filename.slice(0, -5);
      if (this.activeRuns.has(id)) continue;
      try {
        if(isSessionDeleted(this.sessionsRoot,id))continue;
        const run = this.get(id);
        if (!run?.active) continue;
        run.runState.seq = sequenceOf(run.session);
        run.finish('interrupted', 'The server stopped before this run finished. No calculation was restarted.');
        recovered.push({sessionId: id, run: run.state});
      } catch (error) { errors.push({file: filename, error: errorText(error)}); }
    }
    return {recovered, errors};
  }
}

export function createRunManager(options) { return new RunManager(options); }
