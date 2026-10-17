/** Desktop lifecycle integration: temporary data, ephemeral ports, fake LLM only. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fork} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import settings from '../settings.cjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const serverFile = path.join(projectRoot, 'agent', 'perfumer', 'src', 'server.mjs');
const token = 'isolated-desktop-test-capability';
const cleanups = new Map();

function temporary(t, baseURL = 'http://127.0.0.1:9/v1') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'perfumer desktop lifecycle '));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({builtin: false, base_url: baseURL,
    model: 'fake-desktop-test-model', api_key: 'test-only', ui_language: 'en', memory_enabled: false}));
  cleanups.set(root, []);
  t.after(async () => {
    for (const cleanup of cleanups.get(root).reverse()) await cleanup();
    fs.rmSync(root, {recursive: true, force: true});
    cleanups.delete(root);
  });
  return root;
}

async function until(predicate, label, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(30);
  }
  throw Error('Timed out waiting for ' + label);
}

async function start(t, data) {
  const env = {...settings.environment(projectRoot, data, {}), PERFUMER_DESKTOP_TOKEN: token};
  const child = fork(serverFile, [], {execPath: process.execPath, cwd: data, env,
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc']});
  let logs = '', exitResult;
  child.stdout.on('data', chunk => { logs = (logs + chunk).slice(-16000); });
  child.stderr.on('data', chunk => { logs = (logs + chunk).slice(-16000); });
  child.once('exit', (code, signal) => { exitResult = {code, signal}; });
  const stop = async (disconnect = false) => {
    if (!exitResult && child.connected) {
      if (disconnect) child.disconnect();
      else child.send({type: 'shutdown'});
    }
    await until(() => exitResult, 'owned backend exit: ' + logs, 12000);
    return exitResult;
  };
  cleanups.get(data).push(async () => {
    if (exitResult) return;
    try { await stop(); }
    catch {
      child.kill();
      await until(() => exitResult, 'test backend cleanup', 3000);
    }
  });
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(Error('No IPC ready message: ' + logs)), 15000);
    const message = value => { if (value?.type === 'ready') finish(null, value); };
    const exited = (code, signal) => finish(Error(`Backend exited before ready (${code}/${signal}): ${logs}`));
    const error = value => finish(value);
    function finish(error, value) {
      clearTimeout(timer);
      child.off('message', message); child.off('exit', exited); child.off('error', errorHandler);
      error ? reject(error) : resolve(value);
    }
    const errorHandler = error;
    child.on('message', message); child.once('exit', exited); child.once('error', errorHandler);
  });
  assert(Number.isInteger(ready.port) && ready.port > 0 && ready.port <= 65535);
  assert.notEqual(ready.port, 8301, 'The test must use a newly allocated service port.');
  assert.notEqual(ready.port, 8262, 'The test must not use the production model port.');
  const origin = 'http://127.0.0.1:' + ready.port;
  const request = (route, options = {}) => fetch(origin + route, {
    ...options, signal: options.signal || AbortSignal.timeout(5000),
    headers: {'x-perfumer-desktop-token': token, ...options.headers},
  });
  const json = async (route, options) => {
    const response = await request(route, options), text = await response.text();
    assert.equal(response.status, 200, `${route}: ${text}\n${logs}`);
    return JSON.parse(text);
  };
  return {child, origin, request, json, stop, logs: () => logs};
}

test('desktop starts without optional science dependencies, isolates data and persists on restart', {timeout: 45000}, async t => {
  const data = temporary(t), app = await start(t, data);
  for (const route of ['/', '/api/sessions']) {
    const response = await fetch(app.origin + route, {signal: AbortSignal.timeout(3000)});
    assert.equal(response.status, 403, 'Requests without the desktop capability are refused.');
    await response.arrayBuffer();
  }
  const denied = await app.request('/api/upload?session=unauthorized&name=blocked.txt', {
    method: 'POST', headers: {'x-perfumer-desktop-token': 'wrong-token'}, body: 'must not be stored',
  });
  assert.equal(denied.status, 403);
  await denied.arrayBuffer();
  assert.equal(fs.existsSync(path.join(data, 'workspaces', 'unauthorized')), false);

  const page = await app.request('/');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Perfumer/);
  const meta = await app.json('/api/meta');
  assert.equal(meta.application, 'perfumer-lr1e4');
  assert.equal(meta.model, 'fake-desktop-test-model');
  assert.deepEqual(await app.json('/api/material-library'), {available: false});
  assert.deepEqual(await app.json('/api/sessions'), []);

  const text = 'temporary upload with spaces — no science computation';
  await app.json('/api/upload?session=desktop-persist&name=input%20with%20spaces.txt', {method: 'POST', body: text});
  const workspace = path.join(data, 'workspaces', 'desktop-persist', 'uploads');
  const files = fs.readdirSync(workspace);
  assert.equal(files.length, 1);
  assert.equal(fs.readFileSync(path.join(workspace, files[0]), 'utf8'), text);
  const sessions = await app.json('/api/sessions');
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].id, 'desktop-persist');
  assert.deepEqual(await app.stop(), {code: 0, signal: null});
  await assert.rejects(fetch(app.origin + '/api/meta', {signal: AbortSignal.timeout(1000)}));

  const restarted = await start(t, data);
  const restored = await restarted.json('/api/sessions');
  assert.equal(restored.length, 1);
  assert.equal(restored[0].id, 'desktop-persist');
  assert.equal(fs.readFileSync(path.join(workspace, files[0]), 'utf8'), text);
  assert.deepEqual(await restarted.stop(true), {code: 0, signal: null}, 'Loss of the owning IPC channel shuts down the backend.');
});

test('desktop shutdown aborts its active fake-model request and persists cancellation', {timeout: 45000}, async t => {
  let received = false, closed = false;
  const fake = http.createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404); response.end(); return;
    }
    for await (const _ of request) { /* Drain the request without executing any tools. */ }
    received = true;
    response.writeHead(200, {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache'});
    const frame = delta => response.write('data: ' + JSON.stringify({id: 'fake-desktop-stream',
      object: 'chat.completion.chunk', created: 1, model: 'fake-desktop-test-model',
      choices: [{index: 0, delta, finish_reason: null}]}) + '\n\n');
    frame({role: 'assistant', content: 'Temporary test response '});
    const timer = setInterval(() => frame({content: 'still waiting '}), 100);
    response.once('close', () => { closed = true; clearInterval(timer); });
  });
  await new Promise((resolve, reject) => {
    fake.once('error', reject); fake.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    fake.closeAllConnections();
    await new Promise(resolve => fake.close(resolve));
  });
  const data = temporary(t, `http://127.0.0.1:${fake.address().port}/v1`);
  const app = await start(t, data);
  const response = await app.request('/api/chat', {method: 'POST',
    headers: {'Content-Type': 'application/json'}, body: JSON.stringify({session: 'shutdown-run', message: 'Say hello.'}),
    signal: AbortSignal.timeout(30000)});
  assert.equal(response.status, 200);
  const stream = response.text().catch(() => '');
  await until(() => received, 'fake model request: ' + app.logs());
  await until(async () => {
    const session = await app.json('/api/sessions/shutdown-run');
    return (session.session || session).run?.status === 'running';
  }, 'active run');
  assert.deepEqual(await app.stop(), {code: 0, signal: null});
  await stream;
  await until(() => closed, 'aborted fake-model connection');
  const saved = JSON.parse(fs.readFileSync(path.join(data, 'sessions', 'shutdown-run.json'), 'utf8'));
  assert.equal(saved.run.status, 'cancelled');
  assert(saved.run.cancel_requested_at);
  assert(saved.run.ended_at);
  assert.equal(saved.events.filter(event => event.type === 'done').length, 1);
  assert.equal(saved.events.some(event => event.type === 'tool_call'), false);
});
