import assert from 'node:assert/strict';
import {
  BUILTIN_BASE_MODEL, builtinModelName, ensureBuiltinContext, getBuiltinRuntimeStatus,
} from '../src/model-runtime.mjs';

const originalFetch = globalThis.fetch;
const response = (value, status = 200) => new Response(JSON.stringify(value), { status });
const parameters = length => ({ parameters: `temperature 0.3\nnum_ctx ${length}\nnum_thread 8` });
let checks = 0;
function pass(label) { checks++; console.log(`PASS ${label}`); }

try {
  for (const invalid of [0, 4096, 8193, 262145, 16384.5, '16384', null, NaN]) {
    assert.throws(() => builtinModelName(invalid), /integer multiple/);
    assert.throws(() => ensureBuiltinContext(invalid), /integer multiple/);
  }
  assert.equal(builtinModelName(16384), BUILTIN_BASE_MODEL);
  assert.equal(builtinModelName(32768), `${BUILTIN_BASE_MODEL}-ctx32768`);
  assert.equal(builtinModelName(262144), `${BUILTIN_BASE_MODEL}-ctx262144`);
  pass('context validation and stable model aliases');

  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, body: options.body && JSON.parse(options.body) });
    assert.ok(url.endsWith('/api/show'));
    return response(parameters(16384));
  };
  const existing = await ensureBuiltinContext(16384);
  assert.deepEqual(existing, { model: BUILTIN_BASE_MODEL, context_length: 16384, verified: true, created: false });
  assert.equal(calls.length, 2);
  pass('existing model is verified without changing or loading it');

  let created = false;
  let creates = 0;
  globalThis.fetch = async (url, options) => {
    const body = options.body && JSON.parse(options.body);
    if (url.endsWith('/api/create')) {
      creates++;
      assert.deepEqual(body, { model: builtinModelName(32768), from: BUILTIN_BASE_MODEL, parameters: { num_ctx: 32768 }, stream: false });
      created = true;
      return response({ status: 'success' });
    }
    assert.ok(url.endsWith('/api/show'));
    if (body.model === BUILTIN_BASE_MODEL) return response(parameters(16384));
    return created ? response(parameters(32768)) : response({ error: 'model not found' }, 404);
  };
  const first = ensureBuiltinContext(32768);
  const second = ensureBuiltinContext(32768);
  assert.equal(first, second);
  assert.equal((await first).created, true);
  assert.equal(creates, 1);
  pass('concurrent saves create one alias using only existing local weights');

  globalThis.fetch = async url => url.endsWith('/api/create')
    ? response({ status: 'success' }) : response(parameters(16384));
  await assert.rejects(ensureBuiltinContext(65536), /Context verification failed/);
  pass('silent engine mismatch fails instead of reporting successful settings');

  globalThis.fetch = async () => response({ error: 'model not found' }, 404);
  await assert.rejects(ensureBuiltinContext(65536), /model not found/);
  globalThis.fetch = async () => response(parameters(65536));
  assert.equal((await ensureBuiltinContext(65536)).verified, true);
  pass('failed verification can be retried and missing source is not downloaded');

  globalThis.fetch = async () => response({ models: [] });
  assert.deepEqual(await getBuiltinRuntimeStatus(), {
    available: true, loaded_model: null, context_length: null, models: [], error: null,
  });
  globalThis.fetch = async () => response({ models: [
    { model: 'unrelated:latest', context_length: 4096 },
    { model: builtinModelName(32768), context_length: 32768, size: 20, size_vram: 8 },
  ] });
  const status = await getBuiltinRuntimeStatus();
  assert.equal(status.loaded_model, builtinModelName(32768));
  assert.equal(status.context_length, 32768);
  assert.equal(status.models.length, 1);
  pass('runtime status distinguishes unloaded from actually allocated context');

  globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
  const unavailable = await getBuiltinRuntimeStatus();
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.context_length, null);
  assert.match(unavailable.error, /Cannot reach/);
  pass('unavailable runtime reports a clear error without invented context');
} finally {
  globalThis.fetch = originalFetch;
}

if (process.argv.includes('--live')) {
  const result = await ensureBuiltinContext(32768);
  assert.equal(result.context_length, 32768);
  assert.equal(result.verified, true);
  console.log(`PASS live Ollama alias ${JSON.stringify(result)}`);
  console.log(`RUNTIME ${JSON.stringify(await getBuiltinRuntimeStatus())}`);
}
console.log(`PASS ${checks} model-runtime checks`);
