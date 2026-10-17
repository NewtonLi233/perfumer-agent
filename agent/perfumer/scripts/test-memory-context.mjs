/* Exercise the actual SDK/request builder with a fake fetch: no inference or network. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'perfumer-context-fixture-'));
process.env.PERFUMER_DATA_DIR = fixtureRoot;
process.on('exit', () => fs.rmSync(fixtureRoot, {recursive:true, force:true}));
const { createPerfumerAgent } = await import('../src/agent.mjs');
const { createMaterialTools } = await import('../src/tools.mjs');


import { buildSessionMemory, renderSessionMemory, searchSessionMemory } from '../src/memory.mjs';

const workspace = 'synthetic_context_fixture';
const config = { builtin: false, base_url: 'http://memory-test.invalid/v1', api_key: 'test-only',
  model: 'original-model', temperature: 0.3, ai_steps: 100, ai_step_mode: 'fixed',
  context_length: 32768, max_output_tokens: 2048, auto_compact: true };
const usage = { input: 800, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 820,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const prior = [
  { role: 'user', content: 'Prepare monolayer WSe2 with 20 Angstrom vacuum.', timestamp: 1 },
  { role: 'assistant', content: [{ type: 'text', text: 'The request is recorded.' }], api: 'old-provider-api',
    provider: 'old-provider', model: 'old-model', usage: structuredClone(usage), stopReason: 'stop', timestamp: 2 },
];
const session = { id: workspace, memory: { enabled: true, notes: 'Prefer monolayer WSe2. Use fixed 100 AI steps.' }, events: [
  { type: 'user', text: prior[0].content, timestamp: 1 },
  { type: 'user', source: 'upload', text: 'I uploaded the structure file "uploads/bulk 中文 WSe2 (2).cif" to the workspace. Read it, tell me what it contains.', timestamp: 2 },
  { type: 'tool_result', name: 'inspect_structure', result: { formula: 'WSe2', n_atoms: 6, layer_count: 2 }, timestamp: 3 },
] };
const latest = 'Switch to bulk WSe2 for this calculation. Please recall the earlier file.';
session.events.push({ type: 'user', text: latest, source: 'user', timestamp: 4 });
const originalSession = structuredClone(session), originalPrior = structuredClone(prior);
const makeOptions = () => ({
  render: () => renderSessionMemory(buildSessionMemory(session), { query: latest, maxTokens: 1600 }),
  search: query => searchSessionMemory(session, query),
});
const geometry = buildSessionMemory(session).geometry;
assert.equal(geometry.monolayer, false);
const asText = value => typeof value === 'string' ? value : JSON.stringify(value);
const memoryPrefix = 'Session-local persistent memory';

function sse(model, toolCall = false) {
  const base = { id: 'local-test', object: 'chat.completion.chunk', created: 1, model };
  const delta = toolCall ? { role: 'assistant', tool_calls: [{ index: 0, id: 'memory-call', type: 'function',
    function: { name: 'memory_search', arguments: '{"query":"monolayer WSe2 file"}' } }] }
    : { role: 'assistant', content: 'Acknowledged.' };
  return [
    { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: toolCall ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 1234, completion_tokens: 5, total_tokens: 1239 } },
  ].map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n';
}

async function exercise(modelName, memoryEnabled, useSearch = false) {
  const reports = [], payloads = [], events = [], snapshots = [];
  const agent = createPerfumerAgent({ ...config, model: modelName }, workspace, prior, geometry, 'en',
    report => reports.push(report), memoryEnabled ? makeOptions() : {});
  const actualStream = agent.streamFunction;
  agent.streamFunction = (model, context, options) => actualStream(model, context, {
    ...options,
    fetch: async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      assert.equal(new URL(request.url).hostname, 'memory-test.invalid');
      const payload = JSON.parse(await request.text()); payloads.push(payload);
      return new Response(sse(modelName, useSearch && payloads.length === 1), {
        status: 200, headers: { 'Content-Type': 'text/event-stream' },
      });
    },
  });
  agent.subscribe(event => {
    events.push(event.type);
    if (event.type === 'message_end') snapshots.push(structuredClone(agent.state.messages));
  });
  await agent.prompt(latest);
  assert.ok(payloads.length > 0, 'the actual SDK uses the intercepted fetch');
  assert.equal(agent.state.messages.at(-1).stopReason, 'stop');
  for (const payload of payloads) {
    assert.equal(payload.model, modelName);
    assert.equal(payload.max_tokens, 2048);
    const memories = payload.messages.filter(message => asText(message.content).includes(memoryPrefix));
    assert.equal(memories.length, memoryEnabled ? 1 : 0);
    if (memoryEnabled) {
      assert.match(asText(memories[0].content), /Active geometry requirement: not monolayer/);
      assert.match(asText(memories[0].content), /uploads\/bulk 中文 WSe2 \(2\)\.cif/);
      assert.match(asText(memories[0].content), /Current user requests take precedence/);
      assert.ok(payload.messages.some(message => message.role === 'user' && asText(message.content).includes(latest)));
    }
    assert.equal(payload.tools.some(tool => tool.function.name === 'memory_search'), memoryEnabled);
  }
  assert.ok(reports.every(report => report.memory_injected === memoryEnabled));
  assert.equal(agent.state.messages.filter(message => message.role === 'user' && asText(message.content).includes(latest)).length, 1);
  assert.ok(!agent.state.messages.some(message => asText(message.content).includes(memoryPrefix)), 'injected memory never pollutes persisted messages');
  assert.deepEqual(prior, originalPrior);
  assert.deepEqual(session, originalSession);
  assert.equal(snapshots[0].length, prior.length + 1, 'user message exists before first model request');
  if (useSearch) {
    assert.equal(payloads.length, 2);
    const call = agent.state.messages.find(message => message.role === 'assistant' && message.content.some(block => block.type === 'toolCall'));
    const tool = agent.state.messages.find(message => message.role === 'toolResult');
    assert.equal(call.content.find(block => block.type === 'toolCall').id, tool.toolCallId);
    assert.equal(tool.toolName, 'memory_search');
    assert.ok(payloads[1].messages.some(message => message.role === 'tool' && message.tool_call_id === tool.toolCallId));
    assert.ok(events.indexOf('tool_execution_end') < events.lastIndexOf('message_end'));
    assert.equal(snapshots.at(-1).length, prior.length + 4, 'one user, assistant tool call, tool result and final assistant persisted');
  }
  return agent;
}

await exercise('replacement-model-a', true, true);
await exercise('replacement-model-b', true, false);
await exercise('replacement-model-disabled', false, false);
console.log('PASS actual SDK payloads inject sourced memory across model changes, preserve tool pairs and exclude injected memory from persisted history');
console.log('PASS disabled memory removes both the injected block and memory_search; current bulk request overrides notes and earlier monolayer preference');

const disabledSession = { ...session, memory: { ...session.memory, enabled: false } };
assert.equal(renderSessionMemory(buildSessionMemory(disabledSession)), '');
const noChangeUpload = buildSessionMemory({ ...session, events: session.events.slice(0, -1) });
assert.equal(noChangeUpload.geometry.monolayer, true);
assert.ok(!noChangeUpload.requirements.some(item => item.excerpt.includes('I uploaded')));
const sourceScript = fs.readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
assert.match(sourceScript, /cfg\.memory_enabled!==false&&sess\.memory\?\.enabled!==false/);
assert.match(sourceScript, /const initialCount=sess\.messages\.length/);
const portable = fs.readFileSync(new URL('../src/portable.mjs', import.meta.url), 'utf8');
assert.match(portable, /original_event_count:\s*session\.events\.length/);
console.log('PASS upload notices stay out of user requirements and imported history threshold matches the original event count');

const savedNotesFixture = { id: workspace, memory: { enabled: true, notes: '单层，层间总空隙为 20 Å。',
  notes_updated_at: 2000, notes_event_index: 0 }, events: [
    { type: 'user', source: 'user', text: '计算体相 WSe2，真空30 Å。', timestamp: 1000 },
    { type: 'user', source: 'user', text: '继续', timestamp: 3000 },
  ] };
const laterUserFixture = { ...savedNotesFixture, events: [...savedNotesFixture.events,
  { type: 'user', source: 'user', text: '改为体相，层间空隙25 Å。', timestamp: 4000 },
  { type: 'user', source: 'user', text: '继续', timestamp: 5000 },
] };
for (const [fixture, expectedMono, expectedVacuum] of [[savedNotesFixture, true, 20], [laterUserFixture, false, 25]]) {
  const memory = buildSessionMemory(fixture);
  assert.equal(memory.geometry.monolayer, expectedMono);
  assert.equal(memory.geometry.vacuum_A, expectedVacuum);
  const effective = { monolayer: memory.geometry.monolayer, vacuum_A: memory.geometry.vacuum_A };
  const agent = createPerfumerAgent({ ...config, model: 'note-priority-test-model' }, workspace, [], effective, 'en', () => {}, {
    render: () => renderSessionMemory(buildSessionMemory(fixture), { query: '继续', language: 'en' }),
    search: query => searchSessionMemory(fixture, query),
  });
  const actualStream = agent.streamFunction;
  let captured;
  agent.streamFunction = (model, context, options) => actualStream(model, context, { ...options,
    fetch: async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      assert.equal(new URL(request.url).hostname, 'memory-test.invalid');
      captured = JSON.parse(await request.text());
      return new Response(sse(model.id), { headers: { 'Content-Type': 'text/event-stream' } });
    },
  });
  await agent.prompt('继续');
  assert.ok(captured);
  const system = asText(captured.messages.find(message => message.role === 'system').content);
  assert.ok(system.includes('Active user geometry request: ' + JSON.stringify(effective)));
  const injected = asText(captured.messages.find(message => asText(message.content).includes(memoryPrefix)).content);
  assert.ok(injected.includes(expectedMono ? 'Active geometry requirement: monolayer' : 'Active geometry requirement: not monolayer'));
  assert.match(injected, new RegExp(`Requested vacuum gap.*${expectedVacuum} Å`));
}
console.log('PASS real SDK payload and injected memory agree on newer notes and subsequent explicit user geometry overrides');
