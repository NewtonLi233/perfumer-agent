import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {RunManager} from '../src/runs.mjs';
import {requestInterruptedJobCancellation} from '../src/recovery.mjs';

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'perfumer-recovery-'));
const root = path.join(temporary, 'workspaces'), sessions = path.join(temporary, 'sessions');
fs.mkdirSync(root); fs.mkdirSync(sessions);
let tests = 0, suffix = 0;
const now = Date.now(), started = now - 10000, ended = now;
const recovered = sessionId => ({sessionId, run: {id: 'run-' + sessionId, status: 'interrupted', started_at: started, ended_at: ended}});
const test = (name, callback) => {callback(); tests++; console.log('ok', name);};
function makeJob(sessionId, changes = {}, timestamp = started + 100) {
  const workspace = path.join(root, sessionId);
  fs.mkdirSync(workspace, {recursive: true});
  const id = `${timestamp}-${(++suffix).toString(36).padStart(6, '0')}`;
  const file = path.join(workspace, `job-${id}.json`);
  const job = {tool: 'relax_structure', session: sessionId, workspace, params: {},
    resultPath: path.join(workspace, `result-${id}.json`), cancelPath: path.join(workspace, `cancel-${id}`), ...changes};
  fs.writeFileSync(file, JSON.stringify(job));
  return {file, job, id, workspace};
}
try {
  test('normal recovered run requests cancellation only through its paired marker', () => {
    const {job} = makeJob('normal');
    const result = requestInterruptedJobCancellation([recovered('normal')], root);
    assert.equal(result.requested, 1);
    assert.equal(result.errors, 0);
    assert.equal(fs.readFileSync(job.cancelPath, 'utf8'), 'cancel: interrupted server run\n');
  });
  test('startup RunManager recovery output connects directly to cancellation', () => {
    const fixture = {id: 'manager', title: 'fixture', messages: [], events: [], run: {
      id: 'previous-run', status: 'running', started_at: started, ended_at: null, seq: 0}};
    fs.writeFileSync(path.join(sessions, 'manager.json'), JSON.stringify(fixture));
    const {job} = makeJob('manager');
    const manager = new RunManager({sessionsRoot: sessions});
    const recoveredState = manager.recoverInterrupted();
    assert.equal(recoveredState.recovered.length, 1);
    const result = requestInterruptedJobCancellation(recoveredState.recovered, root);
    assert.equal(result.requested, 1);
    assert.equal(fs.existsSync(job.cancelPath), true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(sessions, 'manager.json'))).run.status, 'interrupted');
  });
  test('old and future jobs are never cancelled for another run', () => {
    const old = makeJob('interval', {}, started - 1);
    const future = makeJob('interval', {}, ended + 1);
    const current = makeJob('interval', {}, started);
    const result = requestInterruptedJobCancellation([recovered('interval')], root);
    assert.equal(result.requested, 1); assert.equal(result.skipped, 2);
    assert.equal(fs.existsSync(old.job.cancelPath), false);
    assert.equal(fs.existsSync(future.job.cancelPath), false);
    assert.equal(fs.existsSync(current.job.cancelPath), true);
  });
  test('completed jobs and already requested markers are preserved', () => {
    const completed = makeJob('finished');
    fs.writeFileSync(completed.job.resultPath, '{"converged":true}');
    const pending = makeJob('finished');
    fs.writeFileSync(pending.job.cancelPath, 'original marker');
    const result = requestInterruptedJobCancellation([recovered('finished')], root);
    assert.equal(result.requested, 0); assert.equal(result.skipped, 1); assert.equal(result.already_requested, 1);
    assert.equal(fs.existsSync(completed.job.cancelPath), false);
    assert.equal(fs.readFileSync(pending.job.cancelPath, 'utf8'), 'original marker');
  });
  test('unlisted and cross-session jobs cannot cancel another session', () => {
    const unlisted = makeJob('not_recovered');
    const foreign = makeJob('cross', {session: 'not_recovered'});
    const result = requestInterruptedJobCancellation([recovered('cross')], root);
    assert.equal(result.requested, 0); assert.equal(result.errors, 1);
    assert.equal(fs.existsSync(unlisted.job.cancelPath), false);
    assert.equal(fs.existsSync(foreign.job.cancelPath), false);
  });
  test('external absolute, traversing, relative and mismatched cancellation paths are refused', () => {
    const outside = path.join(temporary, 'must-not-create');
    const variants = [() => outside, fixture => fixture.workspace + '/../paths/cancel-' + fixture.id,
      fixture => 'cancel-' + fixture.id, fixture => path.join(fixture.workspace, 'cancel-other-id')];
    for (const value of variants) {
      const fixture = makeJob('paths'); fixture.job.cancelPath = value(fixture);
      fs.writeFileSync(fixture.file, JSON.stringify(fixture.job));
    }
    const result = requestInterruptedJobCancellation([recovered('paths')], root);
    assert.equal(result.requested, 0); assert.equal(result.errors, variants.length);
    assert.equal(fs.existsSync(outside), false);
    assert.equal(fs.readdirSync(path.join(root, 'paths')).some(name => name.startsWith('cancel-')), false);
  });
  test('moved workspace and result path metadata cannot be used after migration', () => {
    makeJob('migration', {workspace: path.join(temporary, 'old-machine-workspace')});
    makeJob('migration', {resultPath: path.join(temporary, 'external-result.json')});
    const result = requestInterruptedJobCancellation([recovered('migration')], root);
    assert.equal(result.requested, 0); assert.equal(result.errors, 2);
  });
  test('imported, terminal, malformed and traversal recovery entries do not execute', () => {
    const imported = makeJob('imported'), bad = makeJob('bad');
    const items = [{...recovered('imported'), run: {...recovered('imported').run, imported: true}},
      {...recovered('bad'), run: {...recovered('bad').run, status: 'completed'}},
      {...recovered('bad'), run: {...recovered('bad').run, started_at: undefined}},
      recovered('../outside'), null];
    const result = requestInterruptedJobCancellation(items, root);
    assert.equal(result.requested, 0); assert.equal(result.skipped, items.length);
    assert.equal(fs.existsSync(imported.job.cancelPath), false); assert.equal(fs.existsSync(bad.job.cancelPath), false);
  });
  test('workspace junctions and linked root ancestors cannot redirect writes', () => {
    const target = path.join(temporary, 'outside-workspace'); fs.mkdirSync(target);
    const linked = path.join(root, 'linked');
    fs.symlinkSync(target, linked, process.platform === 'win32' ? 'junction' : 'dir');
    const result = requestInterruptedJobCancellation([recovered('linked')], root);
    assert.equal(result.errors, 1); assert.equal(result.results[0].reason, 'LINKED_PATH');
    assert.deepEqual(fs.readdirSync(target), []);
    const linkedRoot = path.join(temporary, 'linked-root');
    fs.symlinkSync(root, linkedRoot, process.platform === 'win32' ? 'junction' : 'dir');
    const rootResult = requestInterruptedJobCancellation([recovered('normal')], linkedRoot);
    assert.equal(rootResult.errors, 1); assert.equal(rootResult.results[0].reason, 'LINKED_PATH');
    fs.unlinkSync(linkedRoot); fs.unlinkSync(linked);
  });
  test('linked cancellation marker and result paths are refused without touching their targets', () => {
    const target = path.join(temporary, 'outside-marker'); fs.mkdirSync(target);
    const cancel = makeJob('links'), result = makeJob('links');
    fs.symlinkSync(target, cancel.job.cancelPath, process.platform === 'win32' ? 'junction' : 'dir');
    fs.symlinkSync(target, result.job.resultPath, process.platform === 'win32' ? 'junction' : 'dir');
    const response = requestInterruptedJobCancellation([recovered('links')], root);
    assert.equal(response.requested, 0); assert.equal(response.errors, 2);
    assert.deepEqual(fs.readdirSync(target), []);
    fs.unlinkSync(cancel.job.cancelPath); fs.unlinkSync(result.job.resultPath);
  });
  test('corrupt and oversized job JSON report errors without stopping other recovery', () => {
    const corrupt = makeJob('corrupt'), oversized = makeJob('corrupt');
    fs.writeFileSync(corrupt.file, 'not JSON'); fs.writeFileSync(oversized.file, Buffer.alloc(1024 * 1024 + 1));
    const valid = makeJob('corrupt');
    const response = requestInterruptedJobCancellation([recovered('corrupt')], root);
    assert.equal(response.errors, 2); assert.equal(response.requested, 1);
    assert.equal(fs.existsSync(valid.job.cancelPath), true);
  });
  test('exclusive creation never overwrites an existing hard-linked file', () => {
    const fixture = makeJob('hardlink'), outside = path.join(temporary, 'outside-preserved');
    fs.writeFileSync(outside, 'do not overwrite'); fs.linkSync(outside, fixture.job.cancelPath);
    const response = requestInterruptedJobCancellation([recovered('hardlink')], root);
    assert.equal(response.already_requested, 1); assert.equal(response.requested, 0);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'do not overwrite');
  });
  test('errors stay non-fatal for malformed inputs and missing workspaces', () => {
    assert.equal(requestInterruptedJobCancellation(null, root).errors, 1);
    assert.equal(requestInterruptedJobCancellation([], null).errors, 1);
    assert.equal(requestInterruptedJobCancellation([recovered('absent')], root).skipped, 1);
    assert.equal(requestInterruptedJobCancellation([], path.join(temporary, 'missing-root')).errors, 0);
    const response = requestInterruptedJobCancellation([recovered('normal'), recovered('normal')], root);
    assert.equal(response.already_requested, 1); assert.equal(response.skipped, 1);
  });
  console.log(`${tests} startup cancellation recovery tests passed; no processes were launched or killed.`);
} finally {
  const absolute = path.resolve(temporary);
  assert.equal(path.dirname(absolute), path.resolve(os.tmpdir()));
  assert.equal(path.basename(absolute).startsWith('perfumer-recovery-'), true);
  fs.rmSync(absolute, {recursive: true, force: true});
}
