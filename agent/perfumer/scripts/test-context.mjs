import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'perfumer-context-fixture-'));
process.env.PERFUMER_DATA_DIR = fixtureRoot;
process.on('exit', () => fs.rmSync(fixtureRoot, {recursive:true, force:true}));
const { createPerfumerAgent } = await import('../src/agent.mjs');
const { createMaterialTools } = await import('../src/tools.mjs');

import { createContextManager } from '../src/context.mjs';



const usage = { input: 19000, output: 300, cacheRead: 2, cacheWrite: 0, totalTokens: 19302,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const user = content => ({ role: 'user', content, timestamp: 1 });
const assistant = (text, id) => ({ role: 'assistant', content: [
  { type: 'text', text }, ...(id ? [{ type: 'toolCall', id, name: 'inspect_structure', arguments: { structure_spec: 'uploads/WSe2.cif' } }] : []),
], usage: structuredClone(usage), timestamp: 2 });
const result = (id, text = 'Inspected WSe2, six atoms, two layers.') => ({
  role: 'toolResult', toolCallId: id, toolName: 'inspect_structure', content: [{ type: 'text', text }], timestamp: 3,
});
let report;
const manager = options => createContextManager({ contextLength: 16384, maxOutputTokens: 2048,
  systemPrompt: 'Materials computation', onReport: value => { report = value; }, ...options }).transform;

const session = 'synthetic_context_fixture';
const agent = createPerfumerAgent({ builtin: true, base_url: 'http://127.0.0.1:8262/v1', api_key: 'local',
  model: 'perfumer-qwen3.8:27b-q4', temperature: 0.3, ai_steps: 100, ai_step_mode: 'fixed',
  context_length: 16384, max_output_tokens: 2048 }, session);
const fixedInstructions={systemPrompt:agent.state.systemPrompt,tools:agent.state.tools};
await assert.rejects(manager(fixedInstructions)([user('Inspect uploads/WSe2.cif.')]),{code:'LLM_CONTEXT_TOO_SMALL'});
const baseline = manager({ ...fixedInstructions,contextLength:32768 });
await baseline([user('Inspect uploads/WSe2.cif, extract a monolayer and calculate its bands after relaxation.')]);
assert.ok(report.input_tokens_estimate < 32768 - 2048 - 4096);
assert.equal(report.compacted, false);
assert.ok(createMaterialTools(session).length > 0);
console.log(`PASS unknown-tokenizer baseline refuses cramped 16K and fits 32K: ${report.input_tokens_estimate} estimated input tokens`);
await manager({...fixedInstructions,model:'gpt-4o-mini',provider:'openai'})([user('Inspect uploads/WSe2.cif.')]);
assert.equal(report.token_count_method,'o200k_base');
assert.ok(report.input_tokens_estimate<16384-2048-4096);
console.log('PASS recognized OpenAI tokenizer counts actual instructions/tools within 16K');

const ordinary = [user('Hello'), assistant('Hello.')];
const ordinaryCopy = structuredClone(ordinary);
assert.equal(await manager({})(ordinary), ordinary);
assert.deepEqual(ordinary, ordinaryCopy);
assert.equal(report.dropped_messages, 0);
console.log('PASS short conversation and original transcript remain untouched');

const history = [
  user('Prepare monolayer WSe2 from uploads/WSe2.cif with vacuum 20 Angstrom.'),
  assistant('Old output. '.repeat(4500), 'old-call'),
  result('old-call', JSON.stringify({ formula: 'WSe2', n_atoms: 6, layer_count: 2,
    structure_path: 'prepared/monolayer_test.json', structure: { sites: Array(100).fill({ frac: [0.123, 0.456, 0.789] }) } })),
  user('Continue with the prepared monolayer.'),
  assistant('Inspecting the prepared file.', 'current-call'),
  result('current-call'),
];
const snapshot = structuredClone(history);
const compacted = await manager({})(history);
assert.equal(report.compacted, true);
assert.equal(report.dropped_messages, 3);
assert.equal(report.remaining_messages, compacted.length);
assert.deepEqual(history, snapshot);
assert.equal(compacted[1].content, 'Continue with the prepared monolayer.');
assert.equal(compacted[2].content.at(-1).id, 'current-call');
assert.equal(compacted[3].toolCallId, 'current-call');
assert.equal(compacted[2].usage.totalTokens, 0);
assert.equal(history[4].usage.totalTokens, 19302);
assert.match(compacted[0].content, /Historical reference data/);
assert.match(compacted[0].content, /monolayer WSe2/);
assert.match(compacted[0].content, /uploads\/WSe2.cif/);
assert.match(compacted[0].content, /"n_atoms":6/);
assert.doesNotMatch(compacted[0].content, /0\.123|"sites"|"frac"/);
console.log('PASS whole-turn compaction preserves active tool pairs and bounded factual memory without coordinates');

const spacedPaths = [
  user('Inspect the uploaded file "uploads/中文 WSe2 (2).cif". Keep the monolayer request.'),
  { ...assistant('Old output. '.repeat(4500)), content: [
    { type: 'text', text: 'Old output. '.repeat(4500) },
    { type: 'toolCall', id: 'spaced-structure', name: 'prepare_structure', arguments: { structure_spec: 'prepared/单层 WSe2 (2).json' } },
    { type: 'toolCall', id: 'spaced-read', name: 'read', arguments: { path: 'exports/中文 WSe2 (2).cif' } },
    { type: 'toolCall', id: 'unsafe-read', name: 'read', arguments: { path: 'uploads/../../external.cif' } },
  ] },
  result('spaced-structure'), result('spaced-read'), result('unsafe-read'),
  user('Continue with the same structure.'),
];
const spacedOutput = await manager({})(spacedPaths);
const memoryRecords = JSON.parse(spacedOutput[0].content.split('\n').slice(1).join('\n'));
const recordedPaths = memoryRecords.filter(record => record.source === 'recorded_file').map(record => record.path);
assert.ok(recordedPaths.includes('uploads/中文 WSe2 (2).cif'));
assert.ok(recordedPaths.includes('prepared/单层 WSe2 (2).json'));
assert.ok(recordedPaths.includes('exports/中文 WSe2 (2).cif'));
assert.ok(recordedPaths.every(path => !path.includes('..')));
console.log('PASS quoted uploads and structured tool arguments preserve exact Chinese/space/parenthesis filenames');

await manager({})([user('a'.repeat(1000))]);
const asciiEstimate = report.input_tokens_estimate;
await manager({})([user('中'.repeat(1000))]);
assert.ok(report.input_tokens_estimate > asciiEstimate * 2.5);
console.log('PASS conservative Chinese token estimate');

await assert.rejects(manager({ autoCompact: false })(history), error => error.code === 'CONTEXT_LIMIT' && /disabled/.test(error.message));
const hugeCurrent = [user('old'), assistant('old'), user('中'.repeat(30000))];
const hugeCopy = structuredClone(hugeCurrent);
await assert.rejects(manager({ language: 'zh' })(hugeCurrent), error => error.code === 'CONTEXT_LIMIT' && /当前请求/.test(error.message));
assert.deepEqual(hugeCurrent, hugeCopy);
const largeRead = [user('Prepare monolayer WSe2'), assistant('Earlier result'),
  user('Read the uploaded CIF and continue'), assistant('Reading current input', 'read-cif'),
  { ...result('read-cif', 'data_WSe2\nloop_\n_atom_site_label\n_atom_site_fract_x\n' + 'W 0.123 0.456 0.789\n'.repeat(8000)), toolName: 'read' }];
const largeReadCopy = structuredClone(largeRead);
await assert.rejects(manager({})(largeRead), error => error.code === 'CONTEXT_LIMIT');
assert.deepEqual(largeRead, largeReadCopy);
console.log('PASS disabled compaction and oversized current turn fail locally without truncating the request');

const interleaved = [user('Old request'), assistant('Large old data. '.repeat(7000), 'spanning-call'),
  user('Updated request during a tool run'), result('spanning-call')];
await assert.rejects(manager({})(interleaved), error => error.code === 'CONTEXT_LIMIT');
const controller = new AbortController(); controller.abort();
await assert.rejects(manager({})(history, controller.signal), error => error.name === 'AbortError');
console.log('PASS cross-turn tool pairs are never orphaned and cancellation is honored');

console.log('PASS all context management checks');
