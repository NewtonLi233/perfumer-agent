/** Semantic task titles and legacy/custom preservation; no model inference. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {titleFrom, sessionDisplayTitle} from '../src/response.mjs';

const examples = [
  ['请预测 Al 的能带，使用 fermi 约定。', 'zh', 'Al 能带预测'],
  ['Please inspect silicon and explain the lattice and sites.', 'zh', 'Si 结构检查'],
  ['先对 GeSi 弛豫，再预测能带。', 'zh', 'GeSi 弛豫与能带'],
  ['请直接预测Al的能带，不做弛豫', 'zh', 'Al 能带预测'],
  ['Al quick band prediction, skip relaxation', 'en', 'Al Band prediction'],
  ['请inspect_structure检查内置Si，解释结构，不要进行松弛或预测能带', 'zh', 'Si 结构检查'],
  ['检查 Si，不需要弛豫或预测能带。', 'zh', 'Si 结构检查'],
  ['跳过松弛，请预测 Si 能带。', 'zh', 'Si 能带预测'],
  ['Only inspect Si, without relaxation or band prediction.', 'en', 'Si Structure inspection'],
  ['Inspect Si; no relaxation and band prediction.', 'en', 'Si Structure inspection'],
  ['Inspect Si; do not relax or predict bands.', 'en', 'Si Structure inspection'],
  ['Inspect Si; don\'t relax or predict bands.', 'en', 'Si Structure inspection'],
  ['请检查 Si 金刚石结构。', 'zh', 'Si 结构检查'],
  ['Inspect the silicon diamond structure.', 'en', 'Si Structure inspection'],
  ['Inspect diamond.', 'en', 'C Structure inspection'],
  ["Predict Al bands, but don't run relaxation.", 'en', 'Al Band prediction'],
  ['Relax Si only, do not predict bands.', 'en', 'Si Structure relaxation'],
  ['Predict bands using the already QE-relaxed Si structure.', 'en', 'Si Band prediction'],
  ['将二硒化钨提取成单层，增加真空间隙。', 'zh', 'WSe2 单层制备'],
  ['Predict bands for silicon carbide.', 'en', 'SiC Band prediction'],
  ['请检查 La0.5Sr0.5MnO3 的结构。', 'zh', 'La0.5Sr0.5MnO3 结构检查'],
  ['Inspect Fe2(SO4)3.', 'en', 'Fe2(SO4)3 Structure inspection'],
  ['Compare Si and Al bands.', 'en', 'Si / Al Band comparison'],
  ['Compare Si, Al and Ge bands.', 'zh', '多材料 能带比较'],
  ['Please inspect "D:\\relax_band\\中文 空格\\Cs2AgBiBr6.cif".', 'en', 'Cs2AgBiBr6 Structure inspection'],
  ['Please inspect D:/relax_band/my files/Si.vasp', 'en', 'Si Structure inspection'],
  ['请检查 "D:\\relax_band\\中文 空格\\POSCAR"', 'zh', '结构检查'],
  ['请解释这些结果，以及下一步应如何验证。', 'zh', '结果分析'],
  ['Could you help me understand what comes next? '.repeat(20), 'en', 'Materials discussion'],
  ['', 'zh', '新会话'],
];
for (const [message, language, expected] of examples) assert.equal(titleFrom(message, language), expected, message);
assert.equal(titleFrom('中文 长文件名 Si_cell.cif', 'zh', {uploaded: true}), 'Si 上传结构');
const prompt = 'Please predict the band structure of Al with the fermi convention, use the supplied structure without relaxation, and explain the output and download links.';
const legacy = {id: 'legacy', title: prompt.slice(0, 60), language: 'en', created: 1, updated: 2,
  messages: [], events: [{type: 'user', text: prompt}], memory: {enabled: true, notes: ''}};
const original = structuredClone(legacy);
assert.equal(sessionDisplayTitle(legacy, 'zh'), 'Al 能带预测');
assert.equal(sessionDisplayTitle({...legacy, title: prompt}, 'en'), 'Al Band prediction');
assert.equal(sessionDisplayTitle({...legacy, title: prompt, title_source: 'custom'}, 'zh'), prompt);
assert.equal(sessionDisplayTitle({...legacy, title: 'Manually chosen title'}, 'zh'), 'Manually chosen title');
assert.deepEqual(legacy, original, 'Read-only display must preserve stored messages and titles');
const uploaded = {...legacy, title: 'Si.cif', events: [{type: 'upload', filename: 'Si.cif'},
  {type: 'user', source: 'upload', text: 'I uploaded the structure file "uploads/Si.cif" to the workspace. Read it.'},
  {type: 'user', text: 'Predict Si bands without relaxation.'}]};
assert.equal(sessionDisplayTitle(uploaded, 'en'), 'Si Band prediction');

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'perfumer-title-summary-'));
const sessions = path.join(temp, 'sessions'); fs.mkdirSync(sessions);
fs.writeFileSync(path.join(sessions, 'legacy.json'), JSON.stringify(legacy));
fs.writeFileSync(path.join(sessions, 'custom.json'), JSON.stringify({...legacy, id: 'custom', title: prompt, title_source: 'custom'}));
const probe = http.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
const base = `http://127.0.0.1:${port}`;
let child, log = '';
const api = async (route, body, status = 200) => {
  const response = await fetch(base + route, {signal: AbortSignal.timeout(10000), ...(body === undefined ? {} : {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})});
  const result = await response.json(); assert.equal(response.status, status, JSON.stringify(result)); return result;
};
try {
  child = spawn(process.execPath, ['src/server.mjs'], {cwd: app, windowsHide: true,
    env: {...process.env, PERFUMER_DATA_DIR: temp, PERFUMER_PORT: String(port), PERFUMER_HOST: '127.0.0.1'},
    stdio: ['ignore', 'pipe', 'pipe']});
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk; });
  let ready = false;
  for (let i = 0; i < 100; i++) { try { await api('/api/meta'); ready = true; break; } catch { await delay(50); } }
  assert(ready, log);
  const before = fs.readFileSync(path.join(sessions, 'legacy.json'), 'utf8');
  assert.equal((await api('/api/sessions')).find(item => item.id === 'legacy').title, 'Al 能带预测');
  assert.equal((await api('/api/sessions/legacy')).title, 'Al 能带预测');
  assert.equal(fs.readFileSync(path.join(sessions, 'legacy.json'), 'utf8'), before);
  assert.equal((await api('/api/sessions/custom')).title, prompt);
  await api('/api/sessions/legacy/memory', {notes: 'A harmless normal save.'});
  const saved = JSON.parse(fs.readFileSync(path.join(sessions, 'legacy.json')));
  assert.equal(saved.title, 'Al 能带预测'); assert.equal(saved.title_source, 'auto');
  assert.deepEqual(saved.events, legacy.events);
  await api('/api/config', {ui_language: 'en'});
  assert.equal((await api('/api/sessions/legacy')).title, 'Al Band prediction');
  const custom = await api('/api/sessions', {title: prompt}, 201);
  assert.equal(custom.title, prompt);
  assert.equal((await api('/api/sessions', {}, 201)).title, 'New conversation');
  const out = path.join(process.env.PERFUMER_REPAIR_TEST_ROOT||path.join(os.tmpdir(),'perfumer-validation'), 'short-titles'); fs.mkdirSync(out, {recursive: true});
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify({passed: true, no_LLM_requests: true,
    examples: examples.map(([message, language, expected]) => ({message, language, title: expected})),
    preserved_custom_titles: true, preserved_user_messages: true,
    legacy_read_only_display_and_normal_save_verified: true}, null, 2));
  console.log(`PASS: ${examples.length} semantic title cases, full formulas, named compounds, negation, path handling, current language, custom titles and legacy save behavior.`);
} finally {
  if (child && child.exitCode === null) { child.kill(); await Promise.race([new Promise(resolve => child.once('exit', resolve)), delay(5000)]); }
  assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir()));
  assert(path.basename(temp).startsWith('perfumer-title-summary-'));
  fs.rmSync(temp, {recursive: true, force: true});
}
