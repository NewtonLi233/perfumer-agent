import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {RunManager, atomicSaveSession} from '../src/runs.mjs';

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'perfumer-runs-test-'));
  const sessionsRoot = path.join(root, 'sessions');
  const manager = new RunManager({sessionsRoot, ...options});
  t.after(() => {
    for (const run of manager.activeRuns.values()) if (run.active) run.finish('interrupted');
    const resolved = path.resolve(root);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert(path.basename(resolved).startsWith('perfumer-runs-test-'));
    fs.rmSync(resolved, {recursive: true, force: true});
  });
  return {root, sessionsRoot, manager, read: id => JSON.parse(fs.readFileSync(path.join(sessionsRoot, `${id}.json`), 'utf8'))};
}
const session = id => ({id, title: '单层 WSe2', messages: [{role: 'user', content: '100 steps'}],
  events: [{type: 'user', text: 'Please prepare a monolayer.'}], created: 1, updated: 1});
const allEvents = async stream => { const output = []; for await (const event of stream) output.push(event); return output; };

test('disconnect leaves the run alive and reconnect replays each missing sequence once', async t => {
  const {manager, read} = fixture(t);
  const run = manager.start(session('reconnect'));
  const stream = run.subscribe(0);
  const first = (await stream.next()).value;
  assert.equal(first.type, 'run_status');
  assert.equal(first.seq, 1);
  run.emit({type: 'llm_delta', text: 'first', seq: 999, run_id: 'spoofed'});
  const second = (await stream.next()).value;
  assert.equal(second.seq, 2);
  assert.equal(second.run_id, run.id);
  const waiting = stream.next();
  await stream.return();
  assert.equal((await waiting).done, true);
  assert.equal(run.subscriberCount, 0);
  assert.equal(run.signal.aborted, false);
  assert(manager.isActive('reconnect'));
  run.emit({type: 'llm_delta', text: 'while disconnected'});
  const restored = run.subscribe(second.seq);
  const later = (await restored.next()).value;
  assert.equal(later.seq, 3);
  assert.equal(later.text, 'while disconnected');
  run.finish('completed');
  const terminal = await allEvents(restored);
  assert.deepEqual(terminal.map(event => event.seq), [4, 5]);
  assert.equal(terminal.at(-1).type, 'done');
  assert.equal(run.subscriberCount, 0);
  assert.equal(read('reconnect').run.seq, 5);
  assert.equal(read('reconnect').run.status, 'completed');
  assert.deepEqual(read('reconnect').messages, [{role: 'user', content: '100 steps'}]);
});

test('slow subscribers read the shared transcript without dropping events or affecting others', async t => {
  const {manager} = fixture(t);
  const run = manager.start(session('slow'));
  const slow = run.subscribe(), fast = run.subscribe();
  for (let index = 0; index < 1000; index++) run.emit({type: 'status', text: `step ${index}`});
  assert.equal((await fast.next()).value.seq, 1);
  await fast.return();
  run.finish();
  const events = await allEvents(slow);
  assert.equal(events.length, 1003);
  assert.equal(new Set(events.map(event => event.seq)).size, events.length);
  assert.equal(events.filter(event => event.type === 'status').length, 1000);
  assert.equal(run.subscriberCount, 0);
});

test('cancel targets only its run and remains cancelling until the runner finishes', async t => {
  const {manager, read} = fixture(t);
  const a = manager.start(session('cancel_a'), {status: 'queued'});
  const b = manager.start(session('cancel_b'));
  assert.equal(a.status, 'queued');
  a.markRunning();
  let aborts = 0;
  a.signal.addEventListener('abort', () => aborts++);
  manager.cancel('cancel_a');
  manager.cancel('cancel_a');
  assert.equal(aborts, 1);
  assert.equal(a.signal.reason.code, 'USER_CANCELLED');
  assert.equal(a.status, 'cancelling');
  assert.equal(a.state.ended_at, null);
  assert.equal(read('cancel_a').run.status, 'cancelling');
  assert(manager.isActive('cancel_a'));
  assert.equal(b.signal.aborted, false);
  assert.equal(b.status, 'running');
  assert.throws(() => manager.start(session('cancel_a')), {code: 'RUN_ALREADY_ACTIVE'});
  const stream = a.subscribe(a.state.seq);
  const pending = stream.next();
  assert.equal(a.finish('completed').status, 'cancelled');
  assert.equal((await pending).value.run.status, 'cancelled');
  await allEvents(stream);
  assert.equal(read('cancel_a').run.status, 'cancelled');
  assert(read('cancel_a').run.ended_at >= read('cancel_a').run.started_at);
  assert.equal(manager.isActive('cancel_a'), false);
  assert.throws(() => b.finish('cancelled'), {code: 'INVALID_RUN_TRANSITION'});
  b.finish('failed', new Error('QE failed'));
  assert.equal(read('cancel_b').run.error, 'QE failed');
});

test('terminal reconnect reads disk, a new turn continues sequence, and late output is ignored', async t => {
  const {manager, read} = fixture(t);
  const data = session('next_turn');
  const first = manager.start(data);
  first.emit({type: 'llm_delta', text: 'completed reply'});
  first.finish();
  const end = first.state.seq;
  assert.equal(first.emit({type: 'llm_delta', text: 'late callback'}), null);
  assert.equal(manager.activeRuns.size, 0);
  const saved = manager.get('next_turn');
  assert.equal(saved.status, 'completed');
  assert.equal((await allEvents(saved.subscribe(2))).length, 2);
  assert.deepEqual(await allEvents(saved.subscribe(end)), []);
  assert.throws(() => saved.subscribe(end + 1), {code: 'INVALID_EVENT_CURSOR'});
  const second = manager.start(read('next_turn'));
  assert.notEqual(second.id, first.id);
  assert.equal(second.state.seq, end + 1);
  second.finish();
  const current = await allEvents(second.subscribe(end));
  assert(current.every(event => event.run_id === second.id));
  assert.deepEqual(current.map(event => event.seq), [end + 1, end + 2, end + 3]);
  assert.equal(first.status, 'completed');
});

test('event persistence is throttled, lifecycle changes flush immediately and leave no temporary files', async t => {
  const {sessionsRoot, manager, read} = fixture(t, {flushIntervalMs: 25});
  let saves = 0;
  manager.saveSession = data => { saves++; atomicSaveSession(sessionsRoot, data); };
  const run = manager.start(session('flush'));
  assert.equal(saves, 1);
  for (let index = 0; index < 20; index++) run.emit({type: 'llm_delta', text: '字'});
  assert.equal(saves, 1);
  assert.equal(read('flush').events.length, 2);
  const deadline = Date.now() + 1000;
  while (saves < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(saves, 2);
  assert.equal(read('flush').events.length, 22);
  run.finish();
  assert.equal(saves, 3);
  assert.equal(read('flush').run.status, 'completed');
  assert.deepEqual(fs.readdirSync(sessionsRoot), ['flush.json']);
});

test('startup marks orphaned queued/running/cancelling tasks interrupted without restarting work', async t => {
  const {root, sessionsRoot, manager, read} = fixture(t);
  let invoked = 0;
  const writeSaved = (id, status) => {
    const data = session(id);
    data.run = {id: `old-${id}`, status, started_at: 100, ended_at: null, error: null, seq: 7};
    data.events.push({type: 'status', text: 'old task', seq: 7, run_id: data.run.id});
    atomicSaveSession(sessionsRoot, data);
  };
  for (const status of ['queued', 'running', 'cancelling', 'completed']) writeSaved(status, status);
  const workspaces = path.join(root, 'workspaces'); fs.mkdirSync(workspaces);
  const resultFile = path.join(workspaces, 'qe.out'); fs.writeFileSync(resultFile, 'unchanged QE data');
  // No runner callback exists in the manager: recovery can only persist status.
  manager.runScientificCalculation = () => invoked++;
  const result = manager.recoverInterrupted();
  assert.equal(result.recovered.length, 3);
  assert.deepEqual(result.errors, []);
  assert.equal(invoked, 0);
  for (const status of ['queued', 'running', 'cancelling']) {
    const saved = read(status);
    assert.equal(saved.run.status, 'interrupted');
    assert.equal(saved.run.started_at, 100);
    assert.equal(saved.run.seq, 9);
    assert(saved.run.ended_at > 100);
    assert.equal(saved.events.at(-1).type, 'done');
    assert.equal(manager.isActive(status), false);
  }
  assert.equal(read('completed').run.status, 'completed');
  assert.equal(fs.readFileSync(resultFile, 'utf8'), 'unchanged QE data');
  assert.deepEqual(manager.recoverInterrupted(), {recovered: [], errors: []});
});

test('invalid/archived sessions and reserved lifecycle events are refused', t => {
  const {manager, sessionsRoot} = fixture(t);
  assert.throws(() => manager.start(session('../escape')), {code: 'INVALID_SESSION_ID'});
  fs.mkdirSync(path.join(sessionsRoot, 'archive'), {recursive: true});
  fs.writeFileSync(path.join(sessionsRoot, 'archive', 'archived.json'), '{}');
  assert.throws(() => manager.start(session('archived')), {code: 'SESSION_ARCHIVED'});
  const run = manager.start(session('valid'));
  assert.throws(() => run.emit({type: 'done'}), {code: 'RESERVED_RUN_EVENT'});
  assert.throws(() => run.subscribe(-1), {code: 'INVALID_EVENT_CURSOR'});
  assert.throws(() => manager.cancel('missing'), {code: 'RUN_NOT_FOUND', status: 404});
  run.finish();
});
