/** Isolated HTTP integration checks. Starts only fake models, never MACE/QE. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'perfumer-lifecycle-test-'));
const note = '记忆代号 SILVER-WSe2';
const requests = [];
const heldHttpRequests = new Set();
let application = null;
let applicationLog = '';
let baseUrl = '';
let failed = false;
const userConfig = path.join(projectRoot, 'config.json');
const userConfigBefore = fs.existsSync(userConfig) ? fs.readFileSync(userConfig) : null;

function plainText(content) {
  return typeof content === 'string' ? content
    : (content || []).filter(item => item.type === 'text').map(item => item.text).join('\n');
}

// This endpoint supports precisely the protocol used by the installed pi-ai
// client, including stream completion/usage and requests that remain active
// until their HTTP connection is aborted by the application.
const fakeModel = http.createServer(async (request, response) => {
  try {
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.writeHead(200, {'Content-Type': 'application/json'});
      response.end(JSON.stringify({object: 'list', data: ['provider-A', 'provider-B'].map(id => ({id, object: 'model'}))}));
      return;
    }
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404); response.end('Unexpected fake-model endpoint'); return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const latest = [...body.messages].reverse().find(message => message.role === 'user');
    const text = plainText(latest?.content);
    const mode = text.includes('[SLOW_CANCEL]') ? 'cancel'
      : text.includes('[CRASH_RECOVERY]') ? 'crash'
      : text.includes('[RECONNECT]') ? 'reconnect' : 'normal';
    const record = {body, mode, closed: false, completed: false};
    requests.push(record);
    const streamId = 'fake-' + requests.length;
    const created = Math.floor(Date.now() / 1000);
    response.writeHead(200, {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive'});
    response.flushHeaders();
    const frame = (delta, finishReason = null) => {
      if (response.destroyed) return;
      response.write('data: ' + JSON.stringify({id: streamId, object: 'chat.completion.chunk', created, model: body.model,
        choices: [{index: 0, delta, finish_reason: finishReason}]}) + '\n\n');
    };
    frame({role: 'assistant'});
    let index = 0;
    const limit = mode === 'normal' ? 2 : mode === 'reconnect' ? 16 : Infinity;
    const timer = setInterval(() => {
      if (response.destroyed) return clearInterval(timer);
      frame({content: `${mode === 'normal' ? 'Acknowledged' : 'PARTIAL_' + mode.toUpperCase()}_${index++} `});
      if (index < limit) return;
      clearInterval(timer);
      frame({}, 'stop');
      response.write('data: ' + JSON.stringify({id: streamId, object: 'chat.completion.chunk', created, model: body.model,
        choices: [], usage: {prompt_tokens: 180, completion_tokens: index * 4, total_tokens: 180 + index * 4}}) + '\n\n');
      response.end('data: [DONE]\n\n');
      record.completed = true;
    }, mode === 'normal' ? 15 : 70);
    response.on('close', () => { record.closed = true; clearInterval(timer); });
  } catch (error) {
    if (!response.headersSent) response.writeHead(500, {'Content-Type': 'application/json'});
    response.end(JSON.stringify({error: {message: String(error.message || error)}}));
  }
});

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
  });
  return server.address().port;
}
async function freePort() {
  const probe = net.createServer();
  const port = await listen(probe);
  await new Promise(resolve => probe.close(resolve));
  return port;
}
async function until(predicate, label, timeout = 8000) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try { const result = await predicate(); if (result) return result; }
    catch (error) { lastError = error; }
    await delay(30);
  }
  throw new Error(`Timed out: ${label}${lastError ? ': ' + lastError.message : ''}`);
}
async function startApplication() {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  applicationLog = '';
  application = spawn(process.execPath, [path.join(projectRoot, 'src', 'server.mjs')], {
    cwd: projectRoot,
    env: {...process.env, PERFUMER_DATA_DIR: dataRoot, PERFUMER_HOST: '127.0.0.1', PERFUMER_PORT: String(port)},
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const recordLog = chunk => { applicationLog = (applicationLog + chunk).slice(-16000); };
  application.stdout.on('data', recordLog);
  application.stderr.on('data', recordLog);
  application.on('error', error => { applicationLog += '\n' + error.message; });
  await until(async () => {
    if (application.exitCode !== null) throw new Error('Application exited: ' + applicationLog);
    const result = await fetch(baseUrl + '/api/meta', {signal: AbortSignal.timeout(1000)});
    return result.ok;
  }, 'isolated application startup', 15000);
}
async function stopApplication() {
  if (!application) return;
  const child = application;
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  if (exited()) { application = null; return; }
  child.kill('SIGTERM');
  try { await until(exited, 'isolated server shutdown', 3000); }
  catch {
    child.kill('SIGKILL');
    await until(exited, 'forced isolated server shutdown', 3000);
  }
  assert(exited(), 'The isolated server must exit before its files are removed.');
  application = null;
}
async function jsonRequest(endpoint, body, method = body === undefined ? 'GET' : 'POST') {
  const response = await fetch(baseUrl + endpoint, {method, signal: AbortSignal.timeout(8000),
    ...(body === undefined ? {} : {headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})});
  const text = await response.text();
  assert(response.ok, `${method} ${endpoint}: HTTP ${response.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}
const getSession = async id => {
  const data = await jsonRequest('/api/sessions/' + encodeURIComponent(id));
  return data.session || data;
};
const stateOf = session => session.run;

// Send all but the final byte, holding the server inside readBody while a run
// finishes and another starts. This exercises the real HTTP timing boundary.
async function holdCancellationBody(id, runId) {
  const body=Buffer.from(JSON.stringify({run_id:runId}));
  let request,responded=false;
  const response=new Promise((resolve,reject)=>{
    request=http.request(baseUrl+`/api/sessions/${id}/cancel`,{method:'POST',headers:{
      'Content-Type':'application/json','Content-Length':body.length}},res=>{
      responded=true;const chunks=[];
      res.on('data',chunk=>chunks.push(chunk));
      res.on('end',()=>{heldHttpRequests.delete(request);try{
        resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks).toString('utf8'))});
      }catch(error){reject(error);}});
      res.on('error',reject);
    });
    request.on('error',reject);
    request.setTimeout(8000,()=>request.destroy(new Error('Held cancellation request timed out.')));
  });
  response.catch(()=>{}); // Cleanup may destroy a held request after an earlier assertion fails.
  heldHttpRequests.add(request);
  await new Promise((resolve,reject)=>request.write(body.subarray(0,-1),error=>error?reject(error):resolve()));
  return {get responded(){return responded;},finish(){request.end(body.subarray(-1));return response;}};
}

class Events {
  constructor(response) { this.reader = response.body.getReader(); this.decoder = new TextDecoder(); this.buffer = ''; this.ended = false; }
  async next() {
    while (true) {
      const newline = this.buffer.indexOf('\n');
      if (newline >= 0) {
        const line = this.buffer.slice(0, newline).trim(); this.buffer = this.buffer.slice(newline + 1);
        if (line.startsWith('{')) return JSON.parse(line);
        continue;
      }
      if (this.ended) return null;
      const {done, value} = await this.reader.read();
      if (done) { this.ended = true; if (this.buffer.trim().startsWith('{')) this.buffer += '\n'; continue; }
      this.buffer += this.decoder.decode(value, {stream: true});
    }
  }
  async through(predicate) {
    const received = [];
    while (true) {
      const event = await this.next();
      assert(event, 'Event stream ended before the expected event.');
      received.push(event);
      if (predicate(event)) return received;
    }
  }
  async close() { try { await this.reader.cancel(); } catch {} }
}
async function chat(id, message) {
  const response = await fetch(baseUrl + '/api/chat', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({session: id, message}), signal: AbortSignal.timeout(15000)});
  assert(response.ok, 'Chat HTTP ' + response.status + ': ' + (!response.ok ? await response.text() : ''));
  return new Events(response);
}
async function completeChat(id, message) {
  const stream = await chat(id, message);
  try {
    const events = await stream.through(event => event.type === 'done');
    assert.deepEqual(events.filter(event => event.type === 'error'), [], 'Normal fake-model turn must succeed.');
    assert.equal(events.at(-1).status || events.at(-1).run?.status, 'completed');
    return events;
  } finally { await stream.close(); }
}
async function upload(id, filename, content) {
  const response = await fetch(baseUrl + `/api/upload?session=${encodeURIComponent(id)}&name=${encodeURIComponent(filename)}`,
    {method: 'POST', body: content, headers: {'Content-Type': 'application/octet-stream'}, signal: AbortSignal.timeout(5000)});
  const data = await response.json();
  assert(response.ok && data.ok, JSON.stringify(data));
  return data;
}
async function assertFile(id, uploaded, expected) {
  const url = '/artifacts/' + [id, ...uploaded.path.split('/')].map(encodeURIComponent).join('/');
  const response = await fetch(baseUrl + url, {signal: AbortSignal.timeout(5000)});
  assert.equal(response.status, 200, url);
  assert.equal(await response.text(), expected);
}

try {
  const fakePort = await listen(fakeModel);
  await startApplication();
  const settings = {builtin: false, base_url: `http://127.0.0.1:${fakePort}/v1`, model: 'provider-A', api_key: '',
    // An unknown tokenizer uses the conservative scientific estimate; lifecycle
    // behavior is tested with enough space for the complete current tool schema.
    context_length: 32768, max_output_tokens: 512, auto_compact: true};
  await jsonRequest('/api/config', settings);
  const created = await jsonRequest('/api/sessions', {title: 'Isolated lifecycle validation'});
  const id = created.id || created.session?.id;
  assert.match(id, /^[a-zA-Z0-9_-]+$/, 'Creating a conversation returns a safe ID.');
  await jsonRequest(`/api/sessions/${id}/memory`, {notes: note, enabled: true});
  const firstFile = await upload(id, '单层 WSe2.cif', 'ORIGINAL CIF fixture');
  const secondFile = await upload(id, '单层 WSe2.cif', 'SECOND CIF fixture');
  assert.notEqual(firstFile.path, secondFile.path, 'Same-named uploads must preserve the original file.');
  await assertFile(id, firstFile, 'ORIGINAL CIF fixture');
  await assertFile(id, secondFile, 'SECOND CIF fixture');

  await completeChat(id, 'Acknowledge this message without tools.');
  assert.equal(requests.at(-1).body.model, 'provider-A');
  assert(JSON.stringify(requests.at(-1).body.messages).includes(note), 'Application memory reaches provider A.');
  await jsonRequest('/api/config', {...settings, model: 'provider-B'});
  await completeChat(id, 'Acknowledge again without tools.');
  assert.equal(requests.at(-1).body.model, 'provider-B');
  assert(JSON.stringify(requests.at(-1).body.messages).includes(note), 'Memory survives a model switch.');
  await stopApplication();
  await startApplication();
  await completeChat(id, 'Acknowledge after restarting the application.');
  assert.equal(requests.at(-1).body.model, 'provider-B');
  assert(JSON.stringify(requests.at(-1).body.messages).includes(note), 'Memory survives a process restart.');
  console.log('PASS application memory persists across provider A/B and an application restart; no API key required.');

  const original = await chat(id, '[RECONNECT] Produce a short streaming reply without tools.');
  const beforeDisconnect = await original.through(event => event.type === 'llm_delta');
  const cursor = beforeDisconnect.at(-1).seq;
  const runId = beforeDisconnect.at(-1).run_id;
  assert(Number.isSafeInteger(cursor));
  await original.close();
  await until(async () => stateOf(await getSession(id)).seq > cursor, 'task progress after browser disconnect');
  assert.equal(requests.at(-1).mode, 'reconnect');
  assert.equal(requests.at(-1).closed, false, 'Closing the browser stream must not cancel the upstream model.');
  const reconnectResponse = await fetch(baseUrl + `/api/sessions/${id}/events?after=${cursor}`, {signal: AbortSignal.timeout(8000)});
  assert.equal(reconnectResponse.status, 200);
  const reconnect = new Events(reconnectResponse);
  const received = await reconnect.through(event => event.type === 'done');
  await reconnect.close();
  const savedReconnect = await getSession(id);
  const expected = savedReconnect.events.filter(event => event.run_id === runId && event.seq > cursor);
  assert.deepEqual(received.map(event => event.seq), expected.map(event => event.seq), 'Reconnect delivers exactly the missing sequence.');
  assert(received.every(event => event.run_id === runId && event.seq > cursor));
  assert.equal(new Set(received.map(event => event.seq)).size, received.length);
  assert.equal(stateOf(savedReconnect).status, 'completed');
  console.log('PASS disconnect leaves computation alive; reconnect replays missing events once and completes.');

  const cancelling = await chat(id, '[SLOW_CANCEL] Keep streaming until I stop you; do not call tools.');
  const cancelStarted=await cancelling.through(event => event.type === 'llm_delta');
  const cancelRunId=cancelStarted.at(-1).run_id;
  const cancelUpstream = requests.at(-1);
  const delayedCancel=await holdCancellationBody(id,cancelRunId);
  await delay(80);
  assert.equal(delayedCancel.responded,false,'Cancellation waits for its full JSON body.');
  assert.equal(stateOf(await getSession(id)).status,'running','An incomplete cancellation body must not cancel a run.');
  const acceptedCancel=await jsonRequest(`/api/sessions/${id}/cancel`, {run_id:cancelRunId});
  assert.equal(acceptedCancel.run.id,cancelRunId,'Matched cancellation returns the actual targeted run.');
  const cancellationEvents = await cancelling.through(event => event.type === 'done');
  await cancelling.close();
  await until(() => cancelUpstream.closed, 'upstream request shutdown after explicit cancellation');
  const cancelled = await getSession(id);
  assert.equal(stateOf(cancelled).status, 'cancelled');
  assert(stateOf(cancelled).ended_at, 'Cancelled state is terminal only after runner shutdown.');
  assert(cancellationEvents.some(event => event.type === 'run_status' && event.run.status === 'cancelling'));
  assert(cancelled.events.some(event => event.type === 'llm_delta' && event.text.includes('PARTIAL_CANCEL')),
    'Partial streamed content stays in the saved transcript.');
  assert(JSON.stringify(cancelled.messages).includes('[SLOW_CANCEL]'), 'Cancelled request stays in model history.');
  assert(JSON.stringify(cancelled).includes(note));
  console.log('PASS explicit cancellation stops the model, reaches cancelled, and retains partial transcript/history.');

  const replacement=await chat(id,'[SLOW_CANCEL] This is the new run in the same conversation.');
  const replacementStarted=await replacement.through(event=>event.type==='llm_delta');
  const replacementRunId=replacementStarted.at(-1).run_id,replacementUpstream=requests.at(-1);
  assert.notEqual(replacementRunId,cancelRunId);
  const staleResponse=await delayedCancel.finish();
  assert.equal(staleResponse.status,409);
  assert.equal(staleResponse.body.code,'RUN_CHANGED');
  const afterStale=stateOf(await getSession(id));
  assert.equal(afterStale.id,replacementRunId);
  assert.equal(afterStale.status,'running','Delayed cancel for the previous run cannot abort its replacement.');
  assert.equal(replacementUpstream.closed,false,'Rejected cancellation must not close the new upstream request.');
  const continued=await replacement.through(event=>event.type==='llm_delta'&&event.seq>afterStale.seq);
  assert(continued.at(-1).text.includes('PARTIAL_CANCEL'),'The replacement continues streaming after rejection.');
  const replacementCancel=await jsonRequest(`/api/sessions/${id}/cancel`,{run_id:replacementRunId});
  assert.equal(replacementCancel.run.id,replacementRunId);
  await replacement.through(event=>event.type==='done');await replacement.close();
  await until(()=>replacementUpstream.closed,'matched replacement cancellation shuts down upstream');
  const inactive=await fetch(baseUrl+`/api/sessions/${id}/cancel`,{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({run_id:cancelRunId}),signal:AbortSignal.timeout(5000)});
  assert.equal(inactive.status,409);
  const inactiveBody=await inactive.json();
  assert.notEqual(inactiveBody.code,'RUN_CHANGED','No-active-run status is checked before run identity.');
  assert.match(inactiveBody.raw_error||inactiveBody.error,/no active run/i);
  console.log('PASS delayed cancellation body rejects an old run ID and leaves the same-session replacement streaming.');

  const legacy=await chat(id,'[SLOW_CANCEL] Verify bodyless cancellation used by the stop script.');
  const legacyStarted=await legacy.through(event=>event.type==='llm_delta');
  const legacyUpstream=requests.at(-1),legacyRunId=legacyStarted.at(-1).run_id;
  const legacyCancel=await jsonRequest(`/api/sessions/${id}/cancel`,undefined,'POST');
  assert.equal(legacyCancel.run.id,legacyRunId,'Empty-body cancellation stays compatible and returns the current run.');
  await legacy.through(event=>event.type==='done');await legacy.close();
  await until(()=>legacyUpstream.closed,'bodyless cancellation shuts down upstream');
  assert.equal(stateOf(await getSession(id)).status,'cancelled');
  console.log('PASS empty POST body remains compatible with Stop-Perfumer cancellation.');

  const interrupted = await chat(id, '[CRASH_RECOVERY] Keep streaming; no tools are needed.');
  const crashEvents = await interrupted.through(event => event.type === 'llm_delta');
  const crashRunId = crashEvents.at(-1).run_id;
  const sessionFile = path.join(dataRoot, 'sessions', `${id}.json`);
  await until(() => {
    const saved = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
    return saved.run?.id === crashRunId && saved.events.some(event => event.run_id === crashRunId && event.type === 'llm_delta');
  }, 'throttled partial run persistence before process exit');
  const inferenceCount = requests.length;
  await stopApplication();
  await interrupted.close();
  await startApplication();
  const recovered = await getSession(id);
  assert.equal(recovered.run.id, crashRunId);
  assert.equal(recovered.run.status, 'interrupted');
  assert(recovered.run.ended_at);
  await delay(150);
  assert.equal(requests.length, inferenceCount, 'Recovery must not call a language model or restart calculations.');
  assert(JSON.stringify(recovered).includes(note));
  console.log('PASS restart marks the saved unfinished task interrupted and does not rerun any work.');

  await jsonRequest(`/api/sessions/${id}`, undefined, 'DELETE');
  const archived = await jsonRequest('/api/archives');
  assert(archived.some(item => item.id === id));
  assert.equal((await fetch(baseUrl + `/api/sessions/${id}`)).status, 404);
  await assertFile(id, firstFile, 'ORIGINAL CIF fixture');
  await assertFile(id, secondFile, 'SECOND CIF fixture');
  const archivedFile = path.join(dataRoot, 'sessions', 'archive', `${id}.json`);
  assert(fs.readFileSync(archivedFile, 'utf8').includes(note), 'Archive retains application memory.');
  await jsonRequest(`/api/sessions/${id}/restore`, {});
  assert(JSON.stringify(await getSession(id)).includes(note));
  await assertFile(id, firstFile, 'ORIGINAL CIF fixture');
  assert.equal((await jsonRequest('/api/archives')).some(item => item.id === id), false);
  console.log('PASS archive/restore preserves application memory, both original uploads and download URLs.');

  if (userConfigBefore) assert(fs.readFileSync(userConfig).equals(userConfigBefore), 'Real user configuration must remain untouched.');
  else assert.equal(fs.existsSync(userConfig), false, 'The isolated server must not create a real user configuration.');
  console.log('PASS all isolated session lifecycle checks.');
} catch (error) {
  failed = true;
  console.error(error.stack || error);
  if (applicationLog) console.error('\nIsolated server log:\n' + applicationLog);
  process.exitCode = 1;
} finally {
  for(const request of heldHttpRequests)request.destroy();
  heldHttpRequests.clear();
  try { await stopApplication(); }
  catch (error) { failed = true; process.exitCode = 1; console.error(error.stack || error); }
  fakeModel.closeAllConnections();
  await new Promise(resolve => fakeModel.close(resolve));
  if (!application) {
    const resolved = path.resolve(dataRoot);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert(path.basename(resolved).startsWith('perfumer-lifecycle-test-'));
    fs.rmSync(resolved, {recursive: true, force: true});
  }
  if (failed) console.error('Only temporary test data and the isolated application were used.');
}
