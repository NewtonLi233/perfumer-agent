import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {gzipSync, gunzipSync} from 'node:zlib';
import {exportSessionBundle, importSessionBundle, MAX_BUNDLE_FILES, MAX_BUNDLE_BYTES} from '../src/portable.mjs';

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'perfumer-portable-'));
let tests = 0;
function test(name, callback) { callback(); tests++; console.log('ok', name); }
const source = path.join(temporary, '来源 空间', 'original_session');
const destination = {sessionsRoot: path.join(temporary, '迁移 目标', 'sessions'),
  workspacesRoot: path.join(temporary, '迁移 目标', 'workspaces')};
fs.mkdirSync(path.join(source, 'uploads'), {recursive: true});
fs.mkdirSync(path.join(source, 'exports', 'result-1'), {recursive: true});
const originalCif = Buffer.from('data_WSe2\n# 中文原始数据\n');
const originalState = Buffer.from(JSON.stringify({converged: true, engine: 'Quantum ESPRESSO pw.x',
  input_hash: 'claimed input hash', output_hash: 'claimed output hash', qe_artifacts: {input: path.join(source, 'qe', 'pw.in')}}));
const originalResult = Buffer.from(JSON.stringify({energy: -2734.562, structure_path: path.join(source, 'relaxed_structure.json')}));
fs.writeFileSync(path.join(source, 'uploads', '二硒化钨 WSe2.cif'), originalCif);
fs.writeFileSync(path.join(source, 'exports', 'result-1', 'result.json'), originalResult);
fs.writeFileSync(path.join(source, 'relaxation-state.json'), originalState);
fs.writeFileSync(path.join(source, 'ai-state.json'), '{"converged":true,"input_hash":"claimed"}');
fs.writeFileSync(path.join(source, 'config.json'), '{"api_key":"secret-not-exported"}');
fs.writeFileSync(path.join(source, '.env'), 'API_KEY=secret-not-exported');
fs.writeFileSync(path.join(source, 'weights.gguf'), 'model-not-exported');
const sourcePath = path.join(source, 'uploads', '二硒化钨 WSe2.cif');
const sourceUrl = '/artifacts/original_session/uploads/' + encodeURIComponent('二硒化钨 WSe2.cif') + '?download=1';
const session = {id: 'original_session', title: '中文 WSe2 memory', title_source:'custom', language: 'zh', created: 123, updated: 456,
  api_key: 'top-secret-not-exported', config: {api_key: 'config-secret-not-exported'},
  memory: {version: 1, notes: '请保持单层，100 次优化', facts: [{path: sourcePath}]},
  messages: [{role: 'user', content: [{type: 'text', text: '请计算单层 WSe2'}]},
    {role: 'assistant', content: [{type: 'text', text: `[下载](${sourceUrl})\n${sourcePath}\n[历史绝对链接](http://old-computer:8261${sourceUrl})`} ]},
    {role: 'toolResult', toolName: 'inspect_structure', content: [{type: 'text', text: JSON.stringify({path: sourcePath})}]}],
  events: [{type: 'user', text: '请计算单层 WSe2'}, {type: 'tool_result', result: {structure_path: sourcePath,
    api_key: 'nested-secret-not-exported', downloads: [{path: sourcePath, url: sourceUrl}]}}],
  run: {status: 'running', pid: 12345, cancelPath: 'unsafe source cancel path'}, context: {input_tokens: 4000}};
const bundle = exportSessionBundle(session, source);
const decoded = JSON.parse(gunzipSync(bundle));
function altered(change) { const copy = structuredClone(decoded); change(copy); return gzipSync(JSON.stringify(copy)); }
function fileEntry(name, bytes = Buffer.from('inert')) {
  return {path: name, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), data: bytes.toString('base64')};
}
function rejectBundle(bytes, code, customDestination = destination) {
  const before = fs.existsSync(customDestination.sessionsRoot) ? fs.readdirSync(customDestination.sessionsRoot) : [];
  const workBefore = fs.existsSync(customDestination.workspacesRoot) ? fs.readdirSync(customDestination.workspacesRoot) : [];
  assert.throws(() => importSessionBundle(bytes, customDestination), error => error.code === code);
  assert.deepEqual(fs.existsSync(customDestination.sessionsRoot) ? fs.readdirSync(customDestination.sessionsRoot) : [], before);
  assert.deepEqual(fs.existsSync(customDestination.workspacesRoot) ? fs.readdirSync(customDestination.workspacesRoot) : [], workBefore);
}
try {
  test('export excludes application settings, credentials and model weights', () => {
    const raw = gunzipSync(bundle).toString('utf8');
    assert.equal(raw.includes('secret-not-exported'), false);
    assert.equal(raw.includes('model-not-exported'), false);
    assert.equal(decoded.files.length, 4);
    assert.equal(decoded.omitted.length, 3);
    assert.equal(decoded.session.config, undefined);
    assert.equal(decoded.session.events[1].result.api_key, undefined);
  });
  let first;
  test('roundtrip relocates Unicode file references and preserves file bytes', () => {
    first = importSessionBundle(bundle, destination);
    assert.notEqual(first.id, session.id);
    assert.equal(first.file_count, 4);
    const restored = JSON.parse(fs.readFileSync(path.join(destination.sessionsRoot, first.id + '.json')));
    const newRoot = path.join(destination.workspacesRoot, first.id);
    assert.deepEqual(fs.readFileSync(path.join(newRoot, 'uploads', '二硒化钨 WSe2.cif')), originalCif);
    assert.deepEqual(fs.readFileSync(path.join(newRoot, 'exports', 'result-1', 'result.json')), originalResult);
    assert.equal(restored.memory.notes, session.memory.notes);
    assert.equal(restored.title_source, 'custom', 'Preserve custom-title provenance during migration');
    assert.equal(path.resolve(restored.memory.facts[0].path), path.join(newRoot, 'uploads', '二硒化钨 WSe2.cif'));
    const download = restored.events[1].result.downloads[0];
    assert.equal(download.url, sourceUrl.replace('original_session', first.id));
    assert.equal(path.resolve(download.path), path.join(newRoot, 'uploads', '二硒化钨 WSe2.cif'));
    assert.equal(path.resolve(JSON.parse(restored.messages[2].content[0].text).path), path.join(newRoot, 'uploads', '二硒化钨 WSe2.cif'));
    assert.equal(restored.messages[1].content[0].text.includes('/artifacts/' + first.id + '/'), true);
    assert.equal(restored.messages[1].content[0].text.includes('old-computer'), false);
    assert.equal(restored.context, undefined);
  });
  test('import never resumes processes or accepts unverified optimizer/QE state', () => {
    const restored = JSON.parse(fs.readFileSync(path.join(destination.sessionsRoot, first.id + '.json')));
    assert.equal(restored.run.status, 'interrupted');
    assert.equal(restored.run.pid, undefined);
    assert.equal(restored.run.cancelPath, undefined);
    assert.equal(restored.imported_from.requires_local_verification, true);
    assert.equal(restored.imported_from.original_event_count, session.events.length);
    const newRoot = path.join(destination.workspacesRoot, first.id);
    assert.equal(JSON.parse(fs.readFileSync(path.join(newRoot, 'relaxation-state.json'))).converged, false);
    assert.equal(fs.existsSync(path.join(newRoot, 'ai-state.json')), false);
    const provenance = fs.readdirSync(newRoot).find(name => name.startsWith('.perfumer-import-'));
    assert.deepEqual(fs.readFileSync(path.join(newRoot, provenance, 'relaxation-state.json')), originalState);
    assert.equal(first.warnings.some(warning => warning.code === 'COMPUTATION_STATE_QUARANTINED'), true);
  });
  test('repeated imports use new IDs and never overwrite previous files', () => {
    const second = importSessionBundle(bundle, destination);
    assert.notEqual(second.id, first.id);
    assert.equal(fs.existsSync(path.join(destination.sessionsRoot, first.id + '.json')), true);
    assert.equal(fs.existsSync(path.join(destination.sessionsRoot, second.id + '.json')), true);
  });
  test('generated result ZIP links rebase across messages, events and serialized tool data without changing user inputs', () => {
    const zip='/api/sessions/original_session/results.zip';
    const generated=[zip,zip+'?scope=all',zip+'?scope=latest','http://127.0.0.1:8261'+zip,
      'http://localhost:5000'+zip+'?scope=latest','https://old-computer:8261'+zip+'?scope=all'];
    const preserved=[zip+'?scope=latest&file=private',zip+'?scope=all&scope=latest',zip+'?scope=%6catest',zip+'#section',zip+'?',zip+'#',
      zip+'.exe',zip+'/extra',zip.replace('original_session','original_session_backup'),zip.replace('original_session','other_session'),
      'https://example.test/other'+zip,'https://example.test/?return='+zip,'https://user:password@old-computer'+zip,'//old-computer'+zip];
    const text=generated.map((url,index)=>`[ZIP ${index}](${url})`).join('\n')+'\n'+preserved.map(url=>`[Keep](${url})`).join('\n');
    const bytes=altered(copy=>{
      copy.session.title=zip;copy.session.memory.notes=zip;
      copy.session.messages=[{role:'user',content:[{type:'text',text:zip}]},{role:'assistant',content:[{type:'text',text},
        {type:'toolCall',name:'read',arguments:{url:zip}}]},{role:'toolResult',content:[{type:'text',text:JSON.stringify({url:generated[4],filename:zip})}]}];
      copy.session.events=[{type:'user',text:zip,attachments:[zip]},{type:'upload',original_name:zip,filename:zip},
        {type:'assistant',text},{type:'tool_result',result:{url:generated[0],nested:{url:generated[5]},filename:zip}}];
    });
    const result=importSessionBundle(bytes,destination),restored=JSON.parse(fs.readFileSync(path.join(destination.sessionsRoot,result.id+'.json'))),next=zip.replace('original_session',result.id);
    const expected=generated.map((url,index)=>`[ZIP ${index}](${next+(url.includes('?')?'?'+url.split('?')[1]:'')})`).join('\n')+'\n'+preserved.map(url=>`[Keep](${url})`).join('\n');
    assert.equal(restored.messages[1].content[0].text,expected);assert.equal(restored.events[2].text,expected);
    assert.equal(JSON.parse(restored.messages[2].content[0].text).url,next+'?scope=latest');
    assert.equal(restored.events[3].result.url,next);assert.equal(restored.events[3].result.nested.url,next+'?scope=all');
    assert.equal(restored.messages[0].content[0].text,zip);assert.equal(restored.messages[1].content[1].arguments.url,zip);
    assert.equal(restored.events[0].text,zip);assert.deepEqual(restored.events[0].attachments,[zip]);
    assert.equal(restored.events[1].original_name,zip);assert.equal(restored.events[1].filename,zip);
    assert.equal(JSON.parse(restored.messages[2].content[0].text).filename,zip);assert.equal(restored.events[3].result.filename,zip);
    assert.equal(restored.title,zip);assert.equal(restored.memory.notes,zip);
  });
  test('serialized UI replay events and cleaned replacement replies rebase generated ZIP links', () => {
    // Production export shape: llm_delta contains the appended download block;
    // llm_replace contains a cleaned local-model reply. Neither is "assistant".
    const fixture=JSON.parse('[{"timestamp":1792214657473,"type":"llm_delta","text":"Recorded results.","seq":15,"run_id":"fixture-run"},{"timestamp":1792214657474,"type":"llm_delta","text":"\\n\\n[Download all conversation results (ZIP)](/api/sessions/original_session/results.zip)","seq":16,"run_id":"fixture-run"},{"type":"run_status","run":{"status":"completed"},"seq":17,"run_id":"fixture-run"},{"type":"done","status":"completed","seq":18,"run_id":"fixture-run"}]');
    fixture.push({type:'user',text:'/api/sessions/original_session/results.zip'},
      {type:'llm_delta',text:'Uncleaned reply'},
      {type:'llm_replace',text:'[Latest](http://localhost:8261/api/sessions/original_session/results.zip?scope=latest)'},
      {type:'llm_delta',text:' Complete.'},{type:'done'});
    const result=importSessionBundle(altered(copy=>{copy.session.events=fixture;}),destination);
    const restored=JSON.parse(fs.readFileSync(path.join(destination.sessionsRoot,result.id+'.json')));
    assert.equal(restored.events.length,fixture.length);
    assert.equal(restored.events[0].text+restored.events[1].text,fixture[0].text+fixture[1].text.replace('original_session',result.id));
    assert.equal(restored.events[6].text+restored.events[7].text,`[Latest](/api/sessions/${result.id}/results.zip?scope=latest) Complete.`);
    assert.deepEqual(restored.events[4],fixture[4]);
    for(let i=0;i<fixture.length;i++){
      const {text:oldText,...before}=fixture[i],{text:newText,...after}=restored.events[i];assert.deepEqual(after,before);
    }
  });
  test('streamed URLs rebase at every split position and validate the whole query across chunks', () => {
    const zip='/api/sessions/original_session/results.zip',events=[],groups=[];
    for(const url of [zip,zip+'?scope=latest','http://127.0.0.1:8261'+zip+'?scope=all',
      zip+'?scope=all&private=1',zip+'#fragment',zip+'.exe','https://example.test/?return='+zip]){
      const valid=[zip,zip+'?scope=latest','http://127.0.0.1:8261'+zip+'?scope=all'].includes(url),text='[ZIP]('+url+')';
      for(let split=1;split<text.length;split++){
        const first=events.length;
        events.push({type:'llm_delta',text:text.slice(0,split),seq:first+1},
          {type:'context',input_tokens_estimate:42,seq:first+2},
          {type:'llm_delta',text:text.slice(split),seq:first+3},{type:'done',seq:first+4});
        groups.push({first,text,valid});
      }
    }
    const result=importSessionBundle(altered(copy=>{copy.session.events=events;}),destination);
    const restored=JSON.parse(fs.readFileSync(path.join(destination.sessionsRoot,result.id+'.json')));
    assert.equal(restored.events.length,events.length);
    for(const {first,text,valid} of groups){
      const expected=valid?text.replace('http://127.0.0.1:8261','').replace('original_session',result.id):text;
      assert.equal(restored.events[first].text+restored.events[first+2].text,expected);
      assert.deepEqual(restored.events[first+1],events[first+1]);assert.deepEqual(restored.events[first+3],events[first+3]);
      assert.equal(restored.events[first].seq,events[first].seq);assert.equal(restored.events[first+2].seq,events[first+2].seq);
    }
  });
  test('stream migration never joins separate users, tools, replacements or runs', () => {
    const start='[ZIP](/api/sessions/original_',end='session/results.zip)',events=[];
    for(const type of ['user','tool_call','tool_result','done','error','upload','llm_replace']){
      events.push({type:'llm_delta',text:start},{type,text:'Boundary text',arguments:{url:start},original_name:end},
        {type:'llm_delta',text:end},{type:'done'});
    }
    events.push({type:'llm_delta',text:start,run_id:'one'},{type:'llm_delta',text:end,run_id:'two'});
    const result=importSessionBundle(altered(copy=>{copy.session.events=events;}),destination);
    const restored=JSON.parse(fs.readFileSync(path.join(destination.sessionsRoot,result.id+'.json')));
    assert.deepEqual(restored.events,events);
  });
  test('Windows source paths rebase after cross-platform relocation', () => {
    const oldRoot = 'D:\\Old machine\\workspaces\\original_session';
    const bytes = altered(copy => {
      copy.source.workspace = oldRoot;
      copy.session.events = [{type: 'tool_result', result: {structure_path: oldRoot + '\\uploads\\二硒化钨 WSe2.cif',
        forward: oldRoot.replaceAll('\\', '/') + '/exports/result-1/result.json',
        sibling: oldRoot + '-backup/uploads/keep.cif'}}];
      copy.session.messages = [{role: 'toolResult', content: [{type: 'text', text: JSON.stringify({path: oldRoot + '\\uploads\\二硒化钨 WSe2.cif'})}]}];
    });
    const result = importSessionBundle(bytes, destination);
    const restored = JSON.parse(fs.readFileSync(path.join(destination.sessionsRoot, result.id + '.json')));
    const expected = path.join(destination.workspacesRoot, result.id, 'uploads', '二硒化钨 WSe2.cif');
    assert.equal(path.resolve(restored.events[0].result.structure_path), expected);
    assert.equal(path.resolve(JSON.parse(restored.messages[0].content[0].text).path), expected);
    assert.equal(restored.events[0].result.sibling, oldRoot + '-backup/uploads/keep.cif');
  });
  test('POSIX source paths rebase on Windows', () => {
    const bytes = altered(copy => { copy.source.workspace = '/home/user/perfumer/workspaces/original_session';
      copy.session.events = [{type: 'tool_result', result: {path: copy.source.workspace + '/uploads/二硒化钨 WSe2.cif'}}]; });
    const result = importSessionBundle(bytes, destination);
    const restored = JSON.parse(fs.readFileSync(path.join(destination.sessionsRoot, result.id + '.json')));
    assert.equal(path.resolve(restored.events[0].result.path), path.join(destination.workspacesRoot, result.id, 'uploads', '二硒化钨 WSe2.cif'));
  });
  test('tampered file content and wrong hashes fail before writes', () => {
    rejectBundle(altered(copy => {copy.files[0].sha256 = '0'.repeat(64);}), 'BUNDLE_HASH_MISMATCH');
    rejectBundle(altered(copy => {copy.files[0].data = Buffer.from('tampered').toString('base64');}), 'BUNDLE_HASH_MISMATCH');
  });
  test('traversal, Windows ADS, drive paths and reserved filenames are rejected', () => {
    for (const name of ['../escape', '/absolute', 'C:/absolute', 'safe/../../escape', 'safe\\escape',
      'safe/file:stream', 'CON', 'foo/NUL.txt', 'foo/COM¹.log', 'foo/ trailing.', 'safe//x'])
      rejectBundle(altered(copy => {copy.files = [fileEntry(name)];}), 'INVALID_BUNDLE_PATH');
  });
  test('case-insensitive, Unicode and file/directory collisions are rejected', () => {
    for (const names of [['A.txt', 'a.txt'], ['a', 'a/b'], ['é.txt', 'e\u0301.txt']])
      rejectBundle(altered(copy => {copy.files = names.map(name => fileEntry(name));}), 'BUNDLE_PATH_COLLISION');
  });
  test('schema version, unsupported roles and oversized file count are rejected', () => {
    rejectBundle(altered(copy => {copy.version = 999;}), 'INVALID_BUNDLE_SCHEMA');
    rejectBundle(altered(copy => {copy.session.messages.push({role: 'system', content: 'untrusted override'});}), 'INVALID_SESSION_SCHEMA');
    rejectBundle(altered(copy => {copy.files = Array.from({length: MAX_BUNDLE_FILES + 1}, (_, i) => fileEntry('f' + i));}), 'BUNDLE_TOO_LARGE');
    rejectBundle(Buffer.from('not gzip'), 'INVALID_BUNDLE');
  });
  test('gzip decompression is bounded against compressed oversized payloads', () => {
    rejectBundle(gzipSync(Buffer.alloc(MAX_BUNDLE_BYTES + 1, 32)), 'BUNDLE_TOO_LARGE');
  });
  test('injected configuration and model entries are rejected', () => {
    for (const name of ['config.json', '.env.secret', 'uploads/model.gguf', 'models/data'])
      rejectBundle(altered(copy => {copy.files = [fileEntry(name)];}), 'EXCLUDED_BUNDLE_FILE');
  });
  test('export rejects linked folders and import rejects redirected ancestors', () => {
    const linked = path.join(temporary, 'linked');
    fs.symlinkSync(source, linked, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => exportSessionBundle(session, linked), error => error.code === 'LINKED_BUNDLE_PATH');
    const childLink = path.join(source, 'linked-child');
    fs.symlinkSync(destination.workspacesRoot, childLink, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => exportSessionBundle(session, source), error => error.code === 'LINKED_BUNDLE_PATH');
    fs.unlinkSync(childLink);
    rejectBundle(bundle, 'LINKED_BUNDLE_PATH', {sessionsRoot: path.join(temporary, 'uncreated-sessions'), workspacesRoot: linked});
    fs.unlinkSync(linked);
  });
  test('missing workspace still exports a chat-only session', () => {
    const empty = exportSessionBundle({...session, run: {status: 'complete'}}, path.join(temporary, 'missing-workspace'));
    const result = importSessionBundle(empty, destination);
    assert.equal(result.file_count, 0);
  });
  test('publication failure rolls back only the new workspace and staging file', () => {
    const link = fs.linkSync;
    fs.linkSync = () => { const error = new Error('Injected publication failure'); error.code = 'EIO'; throw error; };
    try { rejectBundle(bundle, 'EIO'); }
    finally { fs.linkSync = link; }
    assert.equal(fs.existsSync(path.join(destination.sessionsRoot, first.id + '.json')), true);
    assert.deepEqual(fs.readFileSync(path.join(source, 'uploads', '二硒化钨 WSe2.cif')), originalCif);
  });
  console.log(`${tests} portable bundle tests passed.`);
} finally {
  // Every test artifact lives under this single freshly-created temporary root.
  const root = path.resolve(temporary);
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.equal(path.basename(root).startsWith('perfumer-portable-'), true);
  fs.rmSync(root, {recursive: true, force: true});
}
