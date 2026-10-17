/* Context parameters are model settings in Ollama's OpenAI-compatible API.
 * New capacities use application-owned aliases of already installed weights;
 * never overwrite shared models, pull weights, or silently reduce capacity. */
import {createLocalModelFetch} from './local-model-transport.mjs';
export const BUILTIN_OLLAMA_URL = 'http://127.0.0.1:8262';
export const BUILTIN_BASE_MODEL = 'perfumer-qwen3.8:27b-q4';
export const BUILTIN_CONTEXT_PREFIX = 'perfumer-lr1e4-qwen3.8:27b-q4-ctx';
const pending = new Map();

function validateContextLength(value) {
  if (!Number.isInteger(value) || value < 8192 || value > 262144 || value % 1024 !== 0) {
    throw new RangeError('Context length must be an integer multiple of 1024 between 8192 and 262144 tokens.');
  }
  return value;
}

export function builtinModelName(contextLength) {
  validateContextLength(contextLength);
  return contextLength === 16384 ? BUILTIN_BASE_MODEL : `${BUILTIN_CONTEXT_PREFIX}${contextLength}`;
}

async function ollamaRequest(endpoint, body, timeoutMs = 10000, signal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const localFetch=createLocalModelFetch({baseUrl:BUILTIN_OLLAMA_URL,headerTimeoutMs:timeoutMs,
      idleTimeoutMs:timeoutMs,totalTimeoutMs:timeoutMs});
    const response = await localFetch(`${BUILTIN_OLLAMA_URL}${endpoint}`, {
      method: body === undefined ? 'GET' : 'POST',
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    });
    const content = await response.text();
    let data;
    try { data = JSON.parse(content); }
    catch { throw new Error(`Ollama ${endpoint} returned an invalid JSON response (HTTP ${response.status}).`); }
    if (!response.ok || data?.error) {
      const error = new Error(`Ollama ${endpoint} failed (HTTP ${response.status}): ${data?.error || response.statusText}`);
      error.status = response.status;
      throw error;
    }
    return data;
  } catch (error) {
    if (signal?.aborted) throw signal.reason || error;
    if (controller.signal.aborted) throw Object.assign(new Error(`Ollama ${endpoint} timed out after ${timeoutMs / 1000} seconds.`, {cause:error}),
      {code:'LOCAL_LLM_TIMEOUT',phase:'local_model_preparation',endpoint:BUILTIN_OLLAMA_URL+endpoint});
    if (error instanceof TypeError || error.code==='LLM_CONNECTION_ERROR') throw Object.assign(new Error(`Cannot reach the local Ollama service at ${BUILTIN_OLLAMA_URL}: ${error.message}`, {cause:error}),
      {code:error.cause?.code||'LOCAL_LLM_UNAVAILABLE',phase:'local_model_preparation',endpoint:BUILTIN_OLLAMA_URL+endpoint});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function readContextLength(show) {
  if (typeof show?.parameters === 'object' && show.parameters !== null) {
    return Number(show.parameters.num_ctx) || null;
  }
  const match = String(show?.parameters || '').match(/^\s*num_ctx\s+(\d+)\s*$/m);
  return match ? Number(match[1]) : null;
}

export function nativeContextLength(show) {
  const info = show?.model_info || {}, architecture = info['general.architecture'];
  const value = info[`${architecture}.context_length`] ?? show?.details?.context_length;
  return Number.isInteger(value) && value > 0 ? value : null;
}

async function ensureContext(contextLength) {
  const model = builtinModelName(contextLength);
  const base = await ollamaRequest('/api/show', { model: BUILTIN_BASE_MODEL });
  const native = nativeContextLength(base);
  if (!native) throw new Error('The installed local model does not report a native context limit; requested capacity cannot be verified.');
  if (contextLength > native) throw new Error(`Requested context ${contextLength} exceeds the installed model native limit of ${native} tokens.`);
  let verified = model === BUILTIN_BASE_MODEL ? base : null, created = false;
  if (!verified) {
    try { verified = await ollamaRequest('/api/show', { model }); }
    catch (error) {
      if (error.status !== 404) throw error;
      // The source was verified locally above. No pull/import/quantization is used.
      await ollamaRequest('/api/create', { model, from: BUILTIN_BASE_MODEL,
        parameters: { num_ctx: contextLength }, stream: false }, 60000);
      created = true;
      verified = await ollamaRequest('/api/show', { model });
    }
    if (verified?.details?.parent_model !== BUILTIN_BASE_MODEL) {
      throw new Error(`Context alias ${model} does not reference the installed base model. It was not overwritten.`);
    }
  }
  const actual = readContextLength(verified);
  if (actual !== contextLength) {
    throw new Error(`Context verification failed for ${model}: requested ${contextLength}, received ${actual ?? 'no num_ctx parameter'} tokens.`);
  }
  return { model, context_length: contextLength, native_context_length: native,
    verified: true, verification: 'model_parameters', created };
}

/** Allocate before an agent request, then verify the actual runner independently
 * of alias metadata. An empty generate prompt loads without generating text. */
export async function ensureBuiltinLoaded(contextLength, {signal} = {}) {
  const configured = await ensureBuiltinContext(contextLength);
  signal?.throwIfAborted();
  let status = await getBuiltinRuntimeStatus();
  let loaded = status.models.find(item => item.model === configured.model);
  if (loaded?.context_length !== contextLength) {
    await ollamaRequest('/api/generate', {model: configured.model, prompt: '', stream: false,
      keep_alive: '30m', options: {num_ctx: contextLength}}, 600000, signal);
    status = await getBuiltinRuntimeStatus();
    loaded = status.models.find(item => item.model === configured.model);
  }
  if (!status.available || loaded?.context_length !== contextLength) {
    throw new Error(`Actual context allocation failed for ${configured.model}: requested ${contextLength}, reported ${loaded?.context_length ?? 'unavailable'} tokens. No smaller context was substituted.`);
  }
  return {...configured, verification: 'loaded_runner', allocated_context_length: loaded.context_length,
    size: loaded.size, size_vram: loaded.size_vram};
}

export function ensureBuiltinContext(contextLength) {
  validateContextLength(contextLength);
  if (!pending.has(contextLength)) {
    const request = ensureContext(contextLength).finally(() => pending.delete(contextLength));
    pending.set(contextLength, request);
  }
  return pending.get(contextLength);
}

export async function getBuiltinRuntimeStatus() {
  try {
    const result = await ollamaRequest('/api/ps', undefined, 3000);
    if (!Array.isArray(result?.models)) throw new Error('Ollama /api/ps returned no models array.');
    const models = result.models
      .filter(item => item.model === BUILTIN_BASE_MODEL || item.name === BUILTIN_BASE_MODEL
        || String(item.model || item.name || '').startsWith(`${BUILTIN_BASE_MODEL}-ctx`)
        || String(item.model || item.name || '').startsWith(BUILTIN_CONTEXT_PREFIX))
      .map(item => ({
        model: item.model || item.name,
        context_length: Number.isInteger(item.context_length) && item.context_length > 0 ? item.context_length : null,
        size: item.size ?? null,
        size_vram: item.size_vram ?? null,
        expires_at: item.expires_at ?? null,
      }));
    return {
      available: true,
      loaded_model: models[0]?.model ?? null,
      context_length: models[0]?.context_length ?? null,
      models,
      error: null,
    };
  } catch (error) {
    return { available: false, loaded_model: null, context_length: null, models: [], error: error.message };
  }
}
