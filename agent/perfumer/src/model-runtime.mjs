/* Ollama OpenAI endpoints cannot set num_ctx per request. Verified model aliases
 * make the selected context size an engine setting without duplicating weights. */
export const BUILTIN_OLLAMA_URL = 'http://127.0.0.1:8262';
export const BUILTIN_BASE_MODEL = 'perfumer-qwen3.8:27b-q4';
const pending = new Map();

function validateContextLength(value) {
  if (!Number.isInteger(value) || value < 8192 || value > 262144 || value % 1024 !== 0) {
    throw new RangeError('Context length must be an integer multiple of 1024 between 8192 and 262144 tokens.');
  }
  return value;
}

export function builtinModelName(contextLength) {
  validateContextLength(contextLength);
  return contextLength === 16384 ? BUILTIN_BASE_MODEL : `${BUILTIN_BASE_MODEL}-ctx${contextLength}`;
}

async function ollamaRequest(endpoint, body, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${BUILTIN_OLLAMA_URL}${endpoint}`, {
      method: body === undefined ? 'GET' : 'POST',
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      signal: controller.signal,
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
    if (controller.signal.aborted) throw new Error(`Ollama ${endpoint} timed out after ${timeoutMs / 1000} seconds.`);
    if (error instanceof TypeError) throw new Error(`Cannot reach the local Ollama service at ${BUILTIN_OLLAMA_URL}: ${error.message}`);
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

async function ensureContext(contextLength) {
  const model = builtinModelName(contextLength);
  let details;
  try { details = await ollamaRequest('/api/show', { model }); }
  catch (error) { if (error.status !== 404) throw error; }
  let created = false;
  if (readContextLength(details) !== contextLength) {
    // Ensure the source is local. Never turn a settings change into a download.
    if (model !== BUILTIN_BASE_MODEL || !details) {
      await ollamaRequest('/api/show', { model: BUILTIN_BASE_MODEL });
    }
    const result = await ollamaRequest('/api/create', {
      model,
      from: BUILTIN_BASE_MODEL,
      parameters: { num_ctx: contextLength },
      stream: false,
    }, 120000);
    if (result?.status !== 'success') {
      throw new Error(`Ollama did not confirm creation of ${model}: ${result?.status || 'missing status'}.`);
    }
    created = true;
  }
  // Read back even when the alias existed: save only a verified engine setting.
  const verified = await ollamaRequest('/api/show', { model });
  const actual = readContextLength(verified);
  if (actual !== contextLength) {
    throw new Error(`Context verification failed for ${model}: requested ${contextLength}, received ${actual ?? 'no num_ctx parameter'} tokens.`);
  }
  return { model, context_length: contextLength, verified: true, created };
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
        || String(item.model || item.name || '').startsWith(`${BUILTIN_BASE_MODEL}-ctx`))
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
