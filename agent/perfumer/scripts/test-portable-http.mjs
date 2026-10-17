/** Isolated HTTP migration checks. No calls to an LLM, Python worker or QE. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {gzipSync, gunzipSync, inflateRawSync} from 'node:zlib';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'perfumer-portable-http-'));
const sessions = path.join(dataRoot, 'sessions');
const workspaces = path.join(dataRoot, 'workspaces');
const sourceId = 'http_migration_source';
const workspace = path.join(workspaces, sourceId);
const filename = '二硒化钨 WSe2.cif';
const relative = 'uploads/' + filename;
const sourcePath = path.join(workspace, 'uploads', filename);
const sourceUrl = '/artifacts/' + sourceId + '/uploads/' + encodeURIComponent(filename) + '?download=1';
const sourceZip = '/api/sessions/' + sourceId + '/results.zip';
const cifBytes = Buffer.from('data_WSe2\n# Migration fixture: original Unicode file bytes\n_cell_length_a 3.282\n');
fs.mkdirSync(path.dirname(sourcePath), {recursive: true});
fs.mkdirSync(sessions, {recursive: true});
fs.writeFileSync(sourcePath, cifBytes);
fs.writeFileSync(path.join(workspace, 'config.json'), '{"api_key":"WORKSPACE_SECRET_MUST_NOT_EXPORT"}');
fs.writeFileSync(path.join(workspace, 'relaxation-state.json'), JSON.stringify({converged: true,
  engine: 'Quantum ESPRESSO pw.x', input_hash: 'fixture-input', output_hash: 'fixture-output'}));
const sourceSession = {id: sourceId, title: 'WSe2 迁移测试', language: 'zh', created: Date.now(), updated: Date.now(),
  config: {api_key: 'SESSION_SECRET_MUST_NOT_EXPORT'}, api_key: 'TOP_SECRET_MUST_NOT_EXPORT',
  memory: {enabled: true, notes: '只制备单层，保持 20 Å 真空，AI 优化固定 100 步。'},
  messages: [{role: 'user', content: [{type: 'text', text: '请将 WSe2 转成单层再弛豫。'}]},
    {role: 'assistant', content: [{type: 'text', text: `[下载原始结构](${sourceUrl})\n[全部结果](${sourceZip})\n[最新结果](http://localhost:8261${sourceZip}?scope=latest)`}]}],
  events: [{type: 'user', source: 'user', text: '请将 WSe2 转成单层再弛豫。', timestamp: Date.now()},
    {type: 'tool_result', name: 'relax_structure', isError: false, timestamp: Date.now(), result: {
      formula: 'WSe2', n_atoms: 3, converged: true, refinement_run: true, ai_steps_requested: 100,
      ai_step_mode: 'fixed', fmax_target_ev_per_A: 0.05, fmax_final_ev_per_A: 0.015,
      structure_path: sourcePath,
      qe: {engine: 'Quantum ESPRESSO pw.x', converged: true, job_done: true, returncode: 0,
        fmax_final_ev_per_A: 0.015, runner: {returncode: 0, timed_out: false, cancelled: false}},
      downloads: [{path: relative, url: sourceUrl, filename, label: '原始结构', bytes: cifBytes.length}],
    }},{type:'assistant',text:`[全部结果](${sourceZip})\n[最新结果](http://127.0.0.1:8261${sourceZip}?scope=latest)`}]};
const sourceSessionPath = path.join(sessions, sourceId + '.json');
const savedSessionBytes = Buffer.from(JSON.stringify(sourceSession));
fs.writeFileSync(sourceSessionPath, savedSessionBytes);

async function unusedPort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {probe.once('error', reject); probe.listen(0, '127.0.0.1', resolve);});
  const port = probe.address().port;
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  return port;
}

let child, exitPromise, processLogs = '', tests = 0;
const test = async (name, action) => {await action(); tests++; console.log('ok', name);};
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
try {
  const port = await unusedPort();
  const base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['src/server.mjs'], {cwd: appRoot, windowsHide: true,
    env: {...process.env, PERFUMER_PORT: String(port), PERFUMER_HOST: '127.0.0.1', PERFUMER_DATA_DIR: dataRoot},
    stdio: ['ignore', 'pipe', 'pipe']});
  exitPromise = new Promise(resolve => child.once('exit', (code, signal) => resolve({code, signal})));
  child.on('error', error => {processLogs += String(error);});
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {processLogs = (processLogs + chunk.toString()).slice(-12000);});
  let ready = false;
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) throw new Error('Isolated server exited: ' + processLogs);
    try {const response = await fetch(base + '/api/sessions', {signal: AbortSignal.timeout(1000)}); if (response.ok) {ready = true; break;}} catch {}
    await delay(100);
  }
  assert.equal(ready, true, 'Isolated server did not become ready: ' + processLogs);
  const fetchJson = async (url, init, expected = 200) => {
    const response = await fetch(base + url, {...init, signal: AbortSignal.timeout(10000)});
    const body = await response.json();
    assert.equal(response.status, expected, JSON.stringify(body));
    return body;
  };
  let exported, decoded, imported;
  await test('source memory has local verified QE provenance before export', async () => {
    const result = await fetchJson(`/api/sessions/${sourceId}/memory`);
    const fact = result.memory.facts.find(item => item.tool === 'relax_structure');
    assert.equal(fact.status, 'qe_converged');
    assert.equal(fact.fields.qe_verified, true);
    assert.equal(fact.local_verified, true);
    assert.equal(result.memory.files.find(file => file.path === relative).availability, 'present');
  });
  await test('HTTP export is a gzip attachment with no app secrets or settings', async () => {
    const response = await fetch(base + `/api/sessions/${sourceId}/export`, {signal: AbortSignal.timeout(10000)});
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /application\/gzip/);
    assert.match(response.headers.get('content-disposition'), /attachment;.*\.perfumer\.json\.gz/);
    exported = Buffer.from(await response.arrayBuffer());
    const raw = gunzipSync(exported).toString('utf8');
    decoded = JSON.parse(raw);
    assert.equal(decoded.format, 'perfumer-session');
    assert.equal(raw.includes('SECRET_MUST_NOT_EXPORT'), false);
    assert.equal(decoded.session.config, undefined);
    assert.equal(decoded.session.api_key, undefined);
    assert.equal(decoded.files.some(file => file.path === 'config.json'), false);
  });
  await test('HTTP import produces a new independent session with memory and historical provenance', async () => {
    imported = await fetchJson('/api/import', {method: 'POST', headers: {'Content-Type': 'application/gzip'}, body: exported}, 201);
    assert.notEqual(imported.id, sourceId);
    assert.equal(imported.file_count, 2);
    const result = await fetchJson(`/api/sessions/${imported.id}/memory`);
    const fact = result.memory.facts.find(item => item.tool === 'relax_structure');
    assert.equal(result.memory.notes, sourceSession.memory.notes);
    assert.equal(result.memory.imported_history, true);
    assert.equal(result.memory.geometry.monolayer, true);
    assert.equal(fact.status, 'historical_qe_converged');
    assert.equal(fact.imported, true);
    assert.equal(fact.local_verified, false);
    assert.equal(fact.fields.qe_verified, false);
    assert.equal(fact.fields.qe_recorded_verified, true);
    assert.equal(result.memory.files.find(file => file.path === relative).availability, 'present');
    const session = await fetchJson(`/api/sessions/${imported.id}`);
    assert.equal(session.imported_from.original_event_count, sourceSession.events.length);
    assert.equal(session.imported_from.requires_local_verification, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(workspaces, imported.id, 'relaxation-state.json'))).converged, false);
  });
  await test('rebased artifact link downloads exactly the source bytes with attachment disposition', async () => {
    const session = await fetchJson(`/api/sessions/${imported.id}`);
    const file = session.events[1].result.downloads[0];
    assert.equal(file.url, sourceUrl.replace(sourceId, imported.id));
    assert.equal(file.path, relative);
    assert.equal(path.resolve(session.events[1].result.structure_path), path.join(workspaces, imported.id, 'uploads', filename));
    assert.equal(session.messages[1].content[0].text.includes(file.url), true);
    const response = await fetch(base + file.url, {signal: AbortSignal.timeout(10000)});
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-disposition'), /attachment/);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), cifBytes);
  });
  await test('repeated HTTP imports preserve the source session, source file and prior import', async () => {
    const again = await fetchJson('/api/import', {method: 'POST', body: exported}, 201);
    assert.notEqual(again.id, imported.id);
    assert.deepEqual(fs.readFileSync(sourceSessionPath), savedSessionBytes);
    assert.deepEqual(fs.readFileSync(sourcePath), cifBytes);
    assert.deepEqual(fs.readFileSync(path.join(workspaces, imported.id, 'uploads', filename)), cifBytes);
    const list = await fetchJson('/api/sessions');
    assert.deepEqual(new Set(list.map(item => item.id)), new Set([sourceId, imported.id, again.id]));
  });
  await test('imported ZIP links target the new session and download after the source session is unavailable', async () => {
    const session=await fetchJson(`/api/sessions/${imported.id}`),zip='/api/sessions/'+imported.id+'/results.zip';
    for(const text of [session.messages[1].content[0].text,session.events[2].text]){
      assert(text.includes(']('+zip+')'));assert(text.includes(']('+zip+'?scope=latest)'));
      assert(!text.includes(sourceZip));assert(!text.includes('8261'));
    }
    const hidden=sourceSessionPath+'.source-unavailable';fs.renameSync(sourceSessionPath,hidden);
    try{
      assert.equal((await fetch(base+sourceZip)).status,404);
      for(const url of [zip,zip+'?scope=latest']){
        const response=await fetch(base+url,{signal:AbortSignal.timeout(10000)});
        assert.equal(response.status,200,response.ok?'':await response.clone().text());
        assert.match(response.headers.get('content-type'),/application\/zip/);assert.equal(response.headers.get('x-archive-files'),'1');
        const bytes=Buffer.from(await response.arrayBuffer());assert.equal(bytes.readUInt32LE(0),0x04034b50);
        const nameLength=bytes.readUInt16LE(26),extraLength=bytes.readUInt16LE(28),compressedSize=bytes.readUInt32LE(18);
        assert.equal(bytes.subarray(30,30+nameLength).toString('utf8'),relative,'The ZIP retains the original Unicode filename');
        assert.equal(bytes.readUInt16LE(8),8,'The result entry uses DEFLATE');
        const start=30+nameLength+extraLength;
        assert.deepEqual(inflateRawSync(bytes.subarray(start,start+compressedSize)),cifBytes,'The ZIP contains exactly the imported file bytes');
      }
    }finally{fs.renameSync(hidden,sourceSessionPath);}
  });
  await test('HTTP import rejects tampering without creating partial sessions or files', async () => {
    const beforeSessions = fs.readdirSync(sessions).sort();
    const beforeWorkspaces = fs.readdirSync(workspaces).sort();
    const tampered = structuredClone(decoded);
    tampered.files[0].sha256 = '0'.repeat(64);
    await fetchJson('/api/import', {method: 'POST', body: gzipSync(JSON.stringify(tampered))}, 400);
    await fetchJson('/api/import', {method: 'POST', body: 'invalid gzip'}, 400);
    assert.deepEqual(fs.readdirSync(sessions).sort(), beforeSessions);
    assert.deepEqual(fs.readdirSync(workspaces).sort(), beforeWorkspaces);
  });
  console.log(`${tests} portable HTTP tests passed; all files were isolated in a temporary data directory.`);
} catch (error) {
  if (processLogs) console.error(processLogs);
  throw error;
} finally {
  if (child && child.exitCode === null && child.signalCode === null) child.kill();
  if (exitPromise) await Promise.race([exitPromise, delay(5000)]);
  assert.equal(path.dirname(path.resolve(dataRoot)), path.resolve(os.tmpdir()));
  assert.equal(path.basename(dataRoot).startsWith('perfumer-portable-http-'), true);
  fs.rmSync(dataRoot, {recursive: true, force: true});
}
