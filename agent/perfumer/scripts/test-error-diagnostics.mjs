import {test} from 'node:test';
import assert from 'node:assert/strict';
import {errorDiagnostics} from '../src/error-diagnostics.mjs';
import {localizedError} from '../src/language.mjs';

test('local service failure is actionable and nested transport codes survive without secrets',()=>{
  const cause=Object.assign(new Error('private request body'),{code:'ECONNREFUSED'});
  const error=Object.assign(new Error('fetch failed',{cause}),{code:'LOCAL_LLM_UNAVAILABLE',
    phase:'local_model_preparation',endpoint:'http://user:secret@127.0.0.1:8262/api/show?key=secret'});
  const detail=errorDiagnostics(error,'request');
  assert.equal(detail.endpoint,'http://127.0.0.1:8262/api/show');
  assert.equal(detail.causes[0].code,'ECONNREFUSED');
  assert(!JSON.stringify(detail).includes('secret'));
  assert(!JSON.stringify(detail).includes('private request body'));
  assert.match(localizedError('Cannot reach the local Ollama service at http://127.0.0.1:8262: fetch failed','zh'),/本地 LLM.*8262/);
  assert.match(localizedError('Cannot reach local model HTTP service.','zh'),/本地 LLM.*8262/);
});

test('repeated tool results are reported separately from timeouts',()=>{
  assert.match(localizedError('Repeated tool result: no progress.','zh'),/停止重复/);
  assert.match(localizedError('Request timed out.','zh'),/超时/);
  assert.match(localizedError('本轮用户没有明确要求联网，已阻止此网络操作。 连续尝试已被停止。','zh'),/联网操作已停止/);
  assert.equal(errorDiagnostics(new Error('failed'),'tool_execution:read').phase,'tool_execution:read');
});
