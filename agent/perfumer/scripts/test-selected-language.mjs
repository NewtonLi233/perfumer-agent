/** Per-question language regression. Uses an isolated fake OpenAI stream, never an LLM/QE/model. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {selectedLanguage, detectLanguage, replyLanguage, conversationLanguage, languageInstruction, localizeProgress, localizedError,
  localizedToolSummary, localizeDownload} from '../src/language.mjs';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'perfumer-selected-language-'));
const requests = [];
let child, logs = '', base;
const plain = content => typeof content === 'string' ? content
  : (content || []).filter(item => item.type === 'text').map(item => item.text).join('\n');
const mock = http.createServer(async (req, res) => {
  try {
    const chunks = []; for await (const part of req) chunks.push(part);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.equal(req.url, '/v1/chat/completions');
    const system = body.messages.filter(item => ['system', 'developer'].includes(item.role))
      .map(item => plain(item.content)).join('\n');
    assert(!system.includes('当前应用已保存的语言设置'));
    assert(!system.includes('Never switch automatically based on prompt language'));
    const language = system.includes('本轮回答语言：简体中文。') ? 'zh' : 'en';
    assert(system.includes(languageInstruction(language)));
    requests.push({language, system_instruction: languageInstruction(language),
      user: plain(body.messages.findLast(item => item.role === 'user')?.content)});
    res.writeHead(200, {'Content-Type': 'text/event-stream'});
    const frame = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
      id: 'mock-language', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000),
      model: body.model, choices: [{index: 0, delta, finish_reason}]}) + '\n\n');
    frame({role: 'assistant'});
    frame({content: language === 'zh' ? '已按照本轮提问的语言提供计算说明。' : 'The explanation follows the current question language.'});
    frame({}, 'stop'); res.end('data: [DONE]\n\n');
  } catch (error) {
    res.writeHead(500, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({error: {message: String(error)}}));
  }
});
async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}
async function api(route, body, expected = 200) {
  const response = await fetch(base + route, {signal: AbortSignal.timeout(15000),
    ...(body === undefined ? {} : {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})});
  const value = await response.json(); assert.equal(response.status, expected, JSON.stringify(value)); return value;
}
try {
  assert.equal(selectedLanguage({ui_language: 'zh'}), 'zh');
  assert.equal(selectedLanguage({ui_language: 'en'}), 'en');
  assert.equal(selectedLanguage({}), 'en');
  assert.match(languageInstruction('zh'), /界面中英设置只控制界面，不控制回答/);
  assert.match(languageInstruction('en'), /interface language setting controls the UI only/);
  const detectorCases = [
    ['请解释 Si 的 band gap。', 'zh'], ['帮我检查 GeSi structure', 'zh'],
    ['Predict the band structure of Al.', 'en'], ['What does 单层 mean?', 'en'],
    ['What does "计算文件下载" mean?', 'en'],
    ['Please explain the Chinese label "准备" in English.', 'en'],
    ['Can you explain 准备 in English?', 'en'],
    ['请解释 "Prepare structure" 的含义。', 'zh'], ['“请检查 Si”', 'zh'],
    ['Please explain Si and QE.', 'en'], ['请检查Si.cif', 'zh'],
    ['Please read "D:\\中文路径\\计算结果.cif".', 'en'],
    ['请读取 "D:\\English path\\Si.cif"。', 'zh'],
    ['Si', null], ['Si.', null], ['GeSi Al2O3 Fe2(SO4)3', null],
    ['QE DFT PBE MACE eV', null], ['1 2 3 -0.51', null],
    ['D:\\Structures with spaces\\中文结果.cif', null], ['/tmp/English file.cif', null],
    ['uploads/Si.cif', null], ['计算结果.cif', null], ['https://example.com/Chinese.cif', null],
    ['{"name":"中文结构","elements":["Si"]}', null], ['[[0,0,0],[0.25,0.25,0.25]]', null],
    ['```python\nprint("hello 中文")\n```', null], ['`const structure = "Si"`', null],
    ['print("hello")', null], ['const structure = "Si";', null], ['inspect_structure', null],
  ];
  for (const [input, expected] of detectorCases) assert.equal(detectLanguage(input, null), expected, input);
  const history = {language: 'zh', events: [
    {type: 'user', text: '请先解释结构。'}, {type: 'assistant', text: 'English answer'},
    {type: 'user', text: 'Explain the next step.'},
    {type: 'user', text: '中文上传提示', source: 'upload'}, {type: 'user', text: 'Si'}]};
  assert.equal(conversationLanguage(history), 'en');
  assert.equal(replyLanguage('Si', history), 'en');
  assert.equal(replyLanguage('请检查 Si', history), 'zh');
  assert.equal(replyLanguage('Explain this.', {language: 'zh'}), 'en');
  assert.equal(replyLanguage('中文上传提示', history, {source: 'upload'}), 'en');
  assert.equal(replyLanguage('Si', {language: 'en'}), 'zh', 'No UI or stale session locale fallback');
  assert.equal(conversationLanguage({messages: [{role: 'user', content: [{type: 'text', text: 'Please explain.'}]}]}), 'en');
  assert.equal(conversationLanguage({events: [{type: 'user', text: '中文上传提示', source: 'upload'}],
    messages: [{role: 'user', content: '中文上传提示'}]}), 'zh');
  assert(!/\p{Script=Han}/u.test(localizedError('计算失败', 'en')));
  assert(!/\p{Script=Han}/u.test(localizeProgress('正在计算', 'en')));
  assert.match(localizedToolSummary('unknown_tool', {}, 'en', '工具完成'), /The tool completed/);
  const names = ['prepared_monolayer.cif', 'prepared_monolayer.vasp', 'prepared_monolayer.json',
    'qe_relaxed_structure.cif', 'qe_relaxed_structure.vasp', 'qe_relaxed_structure.json',
    'unverified_candidate_structure.cif', 'unverified_candidate_structure.vasp', 'unverified_candidate_structure.json',
    'relaxation_trajectory.csv', 'relaxation_result.json', 'atomic_displacements.csv', 'atomic_displacements.json',
    'atomic_motion_trajectory.csv', 'atomic_motion_trajectory.json', 'qe.in', 'qe.out', 'run-settings.json',
    'ml_bands.csv', 'ml_bands.json', 'reused_model_input.json', 'other.dat'];
  for (const filename of names) {
    const en = localizeDownload({filename, label: '中文', description: '中文描述'}, 'en');
    assert(!/\p{Script=Han}/u.test(en.label + en.description));
    const zh = localizeDownload({filename, label: 'English label', description: 'English description'}, 'zh');
    assert.match(zh.description, /\p{Script=Han}/u);
    assert(!zh.description.includes('English'));
  }
  for(const language of ['en','zh']){
    for(const filename of ['ml_bands.csv','ml_bands.json','reused_model_input.json','atomic_displacements.json','atomic_motion_trajectory.json']){
      const file=localizeDownload({filename},language);
      assert.doesNotMatch(file.description,/not a QE|not molecular|not a dynamics|no reference|no explicit SOC|不是 QE|不是分子动力学|不含参考答案|不含显式 SOC/);
    }
    const incomplete=localizeDownload({filename:'unverified_candidate_structure.json'},language);
    assert.match(incomplete.label,language==='zh'?/收敛未验证/:/convergence unverified/);
    assert.match(localizedToolSummary('predict_band_structure',{},language,'',true),language==='zh'?/执行失败/:/failed/);
  }
  const mockPort = await listen(mock);
  const probe = http.createServer(), port = await listen(probe);
  await new Promise(resolve => probe.close(resolve));
  base = `http://127.0.0.1:${port}`;
  fs.mkdirSync(path.join(temporary, 'sessions'));
  fs.writeFileSync(path.join(temporary, 'sessions/language_fixture.json'), JSON.stringify({
    id: 'language_fixture', title: 'Original title', language: 'en', created: 1, updated: 2,
    messages: [], events: [{type: 'user', text: 'Historical request', language: 'en'},
      {type: 'tool_result', name: 'predict_band_structure', result: {downloads: [{
        filename: 'ml_bands.csv', path: 'ml_bands.csv', label: '历史能带', description: '历史说明', bytes: 42,
        url: '/artifacts/language_fixture/ml_bands.csv?download=1'}]}}]}));
  child = spawn(process.execPath, ['src/server.mjs'], {cwd: app, windowsHide: true,
    env: {...process.env, PERFUMER_DATA_DIR: temporary, PERFUMER_PORT: String(port), PERFUMER_HOST: '127.0.0.1'},
    stdio: ['ignore', 'pipe', 'pipe']});
  for (const stream of [child.stdout, child.stderr]) stream.on('data', part => { logs = (logs + part).slice(-16000); });
  let ready = false;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(logs);
    try { await api('/api/meta'); ready = true; break; } catch { await delay(100); }
  }
  assert(ready, logs);
  const evidence = [];
  for (const test of [
    {ui: 'zh', language: 'en', message: 'Please explain and download previous results.', downloads: true},
    {ui: 'en', language: 'zh', message: '请解释并下载此前结果。', downloads: true},
    {ui: 'en', language: 'zh', message: 'I uploaded the structure file "uploads/Si.cif" to the workspace. Read it, describe the structure.', source: 'upload'},
    {ui: 'zh', language: 'en', message: 'Explain the next calculation step.'},
    {ui: 'zh', language: 'en', message: '我上传了结构，请用中文解释。', source: 'upload'},
    {ui: 'zh', language: 'en', message: 'Si.'},
    {ui: 'zh', language: 'en', message: '{"name":"中文结构","elements":["Si"]}'},
    {ui: 'zh', language: 'en', message: 'D:\\中文结构\\Si.cif'},
    {ui: 'en', language: 'zh', message: '请检查 GeSi structure。'},
    {ui: 'en', language: 'zh', message: '```python\nprint("English comment")\n```'},
    {session: 'no_language_history', ui: 'en', language: 'zh', message: 'Al2O3'},
    {session: 'upload_without_history', ui: 'en', language: 'zh', source: 'upload', message: 'I uploaded the structure file "uploads/Si.cif" to the workspace. Read it, describe the structure.'},
  ]) {
    const session = test.session || 'language_fixture';
    await api('/api/config', {builtin: false, base_url: `http://127.0.0.1:${mockPort}/v1`, model: 'mock-language',
      api_key: 'test-only', ui_language: test.ui});
    const response = await fetch(base + '/api/chat', {method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({session, message: test.message, source: test.source || 'user',
        language: test.language === 'zh' ? 'en' : 'zh'}), signal: AbortSignal.timeout(15000)});
    assert.equal(response.status, 200);
    const events = (await response.text()).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    assert.equal(events.find(item => item.type === 'language')?.language, test.language);
    assert(!events.some(item => item.type === 'error'), JSON.stringify(events));
    assert.equal(requests.at(-1).language, test.language);
    const reply = events.filter(item => item.type === 'llm_delta').map(item => item.text).join('');
    const statuses = events.filter(item => item.type === 'status').map(item => item.text).join('');
    if (test.language === 'en') assert(!/\p{Script=Han}/u.test(reply + statuses), reply + statuses);
    else { assert.match(reply, /本轮提问的语言/); assert.match(statuses, /正在处理请求/); }
    if (test.downloads) assert.match(reply, test.language === 'zh' ? /下载本会话全部结果/ : /Download all conversation results/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(temporary, 'sessions', session + '.json'))).language, test.language);
    assert.equal((await api('/api/config')).ui_language, test.ui, 'Answer language must not mutate UI settings');
    evidence.push({...test, replied_language: requests.at(-1).language, status: statuses, reply});
  }
  await api('/api/config', {ui_language: 'zh'});
  const errorZh = await api('/api/chat', {message: ''}, 400);
  assert.match(errorZh.error, /请输入消息/); assert.equal(errorZh.raw_error, 'A message is required.');
  await api('/api/config', {ui_language: 'en'});
  const errorEn = await api('/api/chat', {message: ''}, 400);
  assert.equal(errorEn.error, 'A message is required.');
  const out = path.join(process.env.PERFUMER_REPAIR_TEST_ROOT||path.join(os.tmpdir(),'perfumer-validation'), 'reply-language'); fs.mkdirSync(out, {recursive: true});
  fs.writeFileSync(path.join(out, 'mock-report.json'), JSON.stringify({passed: true,
    scope: 'mock OpenAI transport; current human question selects replies independently of UI; no real LLM inference',
    detector_cases: detectorCases.length, checked_download_types: names.length, evidence}, null, 2));
  console.log(`PASS: ${detectorCases.length} prose/data detection cases, 12 HTTP language turns, history/upload fallback, reply-localized status/downloads and independent UI errors.`);
} finally {
  if (child && child.exitCode === null) {
    child.kill(); await Promise.race([new Promise(resolve => child.once('exit', resolve)), delay(5000)]);
  }
  mock.closeAllConnections(); await new Promise(resolve => mock.close(resolve));
  assert.equal(path.dirname(path.resolve(temporary)), path.resolve(os.tmpdir()));
  assert(path.basename(temporary).startsWith('perfumer-selected-language-'));
  fs.rmSync(temporary, {recursive: true, force: true});
}
