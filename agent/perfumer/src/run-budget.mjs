/** A task's cumulative spend guard, separate from the model's context window.
 * Reservations are persisted before dispatch. A crash, missing usage or failed
 * request cannot erase a request or silently refund an uncertain token charge.
 */
import {randomUUID} from 'node:crypto';
import {conservativeTextTokens} from './token-counting.mjs';

export const DEFAULT_RUN_REQUEST_LIMIT = 256;
export const DEFAULT_RUN_TOKEN_LIMIT = 800_000_000;
const resumable = new Set(['failed', 'cancelled', 'interrupted', 'budget_stopped']);
const integer = value => Number.isSafeInteger(value) && value >= 0;
const fail = (message, code, status = 409) => Object.assign(new Error(message), {code, status});

export function newRunBudget({requestLimit = DEFAULT_RUN_REQUEST_LIMIT, tokenLimit = DEFAULT_RUN_TOKEN_LIMIT} = {}) {
  if (!integer(requestLimit) || requestLimit < 1 || !integer(tokenLimit) || tokenLimit < 1)
    throw new TypeError('A run budget requires positive integer limits.');
  return {version:1, task_id:randomUUID(), grants:1, request_limit:requestLimit, token_limit:tokenLimit,
    requests_started:0, tokens_charged:0, actual_requests:0, estimated_requests:0,
    input_tokens_actual:0, output_tokens_actual:0, cache_read_tokens_actual:0, cache_write_tokens_actual:0,
    pending:[], stopped_reason:null, stopped_at:null};
}

function validateBudget(state) {
  const counters = ['request_limit','token_limit','requests_started','tokens_charged','actual_requests',
    'estimated_requests','input_tokens_actual','output_tokens_actual','cache_read_tokens_actual','cache_write_tokens_actual'];
  if (state?.version !== 1 || typeof state.task_id !== 'string' || !integer(state.grants) || state.grants < 1 ||
      counters.some(key => !integer(state[key])) || state.request_limit < 1 || state.token_limit < 1 ||
      !Array.isArray(state.pending) || state.pending.some(item => typeof item?.id !== 'string' ||
        !integer(item.reserved_tokens) || !integer(item.input_estimate) || !integer(item.max_output_tokens)))
    throw fail('The saved task budget is invalid. Start a new conversation to protect its recorded results.',
      'RUN_BUDGET_INVALID');
  return state;
}

/** Retry/restart/cancel retain the same task ledger; only a completed task ends it.
 * An explicit continue grants one bounded allowance and must name the latest run.
 */
export function prepareRunBudget(previousRun, continueRunId) {
  if (continueRunId !== undefined && (typeof continueRunId !== 'string' ||
      continueRunId !== previousRun?.id || previousRun?.status !== 'budget_stopped'))
    throw fail('The stopped task changed. Refresh its status before continuing.', 'RUN_CHANGED');
  const previous = previousRun?.budget && resumable.has(previousRun.status)
    ? validateBudget(structuredClone(previousRun.budget)) : null;
  if (previousRun?.status === 'budget_stopped' && continueRunId === undefined)
    throw fail('This task reached its budget. Use Continue with another allowance to proceed.',
      'RUN_BUDGET_CONTINUE_REQUIRED');
  if (continueRunId !== undefined) {
    if (!previous) throw fail('This task has no resumable budget.', 'RUN_BUDGET_INVALID');
    previous.grants += 1;
    // Grant one fresh allowance, not an unlimited reset of lifetime counters.
    previous.request_limit = previous.requests_started + DEFAULT_RUN_REQUEST_LIMIT;
    previous.token_limit = previous.tokens_charged + DEFAULT_RUN_TOKEN_LIMIT;
    previous.stopped_reason = null; previous.stopped_at = null;
  }
  return previous || newRunBudget();
}

export function estimateRequestTokens(context) {
  // Count only the model-visible fields, not saved usage/details/artifact metadata.
  const messages = (context?.messages || []).map(message => ({
    role:message.role, content:message.content, toolCallId:message.toolCallId, toolName:message.toolName,
  }));
  const tools = (context?.tools || []).map(tool => ({
    name:tool.name, description:tool.description, parameters:tool.parameters,
  }));
  return conservativeTextTokens(JSON.stringify({systemPrompt:context?.systemPrompt || '', messages, tools})) + 1024;
}

export function budgetStopMessage(language, state) {
  return language === 'zh'
    ? `任务已达到本次预算并停止新增模型请求（累计 ${state.requests_started} 次请求，${state.tokens_charged.toLocaleString('en-US')} 个预算 token）。已完成的结果已保留。点击“继续任务”可明确追加最多 ${DEFAULT_RUN_REQUEST_LIMIT} 次请求和 ${DEFAULT_RUN_TOKEN_LIMIT.toLocaleString('en-US')} 个预算 token；不会自动继续。`
    : `Stopped new model requests at this task's budget (${state.requests_started} requests; ${state.tokens_charged.toLocaleString('en-US')} budget tokens used). Completed results are preserved. Continue task explicitly adds up to ${DEFAULT_RUN_REQUEST_LIMIT} requests and ${DEFAULT_RUN_TOKEN_LIMIT.toLocaleString('en-US')} budget tokens; it never continues automatically.`;
}

export function createRunBudget({state = newRunBudget(), language = 'en', onChange = () => {}, onStop = () => {}} = {}) {
  validateBudget(state);
  let stopped = null;
  const change = () => onChange(structuredClone(state));
  function stop(reason) {
    state.stopped_reason = reason; state.stopped_at ||= Date.now();
    stopped = fail(budgetStopMessage(language, state), 'RUN_BUDGET_EXHAUSTED');
    stopped.phase = 'run_budget'; stopped.budget = structuredClone(state);
    change(); onStop(stopped);
    throw stopped;
  }
  function reserve(context, maxOutputTokens) {
    if (stopped || state.stopped_reason) return stop(state.stopped_reason || 'requests');
    if (!integer(maxOutputTokens) || maxOutputTokens < 1) throw new TypeError('Invalid output token reserve.');
    if (state.requests_started >= state.request_limit) return stop('requests');
    const input = estimateRequestTokens(context), reserved = input + maxOutputTokens;
    if (state.tokens_charged + reserved > state.token_limit) return stop('tokens');
    const ticket = {id:randomUUID(), input_estimate:input, max_output_tokens:maxOutputTokens, reserved_tokens:reserved};
    state.requests_started += 1; state.tokens_charged += reserved;
    state.pending.push(ticket);
    change(); // Synchronous durable save must succeed before any provider call.
    return ticket;
  }
  function settle(ticket, message) {
    const index = state.pending.findIndex(item => item.id === ticket.id);
    if (index < 0) return; // Duplicate provider terminal events do not count twice.
    const usage = message?.usage;
    const input = usage?.input, output = usage?.output;
    const cacheRead = usage?.cacheRead ?? 0, cacheWrite = usage?.cacheWrite ?? 0;
    const components=[input, output, cacheRead, cacheWrite];
    const componentTokens=components.reduce((sum,value)=>sum+(integer(value)?value:0),0);
    const knownTokens=Math.max(componentTokens,integer(usage?.totalTokens)?usage.totalTokens:0);
    // SDKs normalize absent usage fields to zero. In particular, input-only
    // usage must not silently refund all output on a nonempty response.
    const actual = components.every(integer) && input + cacheRead + cacheWrite > 0 &&
      output > 0 && knownTokens === componentTokens;
    const complete = message && !['error','aborted'].includes(message.stopReason);
    if (actual && complete) {
      state.tokens_charged += input + output + cacheRead + cacheWrite - ticket.reserved_tokens;
      state.input_tokens_actual += input; state.output_tokens_actual += output;
      state.cache_read_tokens_actual += cacheRead; state.cache_write_tokens_actual += cacheWrite;
      state.actual_requests += 1;
    } else {
      // Provider usage is absent/incomplete, or a partial failure may have hidden
      // generation. Retain input estimate + the full output allowance.
      state.estimated_requests += 1;
      state.tokens_charged += Math.max(0, knownTokens - ticket.reserved_tokens);
    }
    state.pending.splice(index, 1); change();
  }
  return {
    get state() { return structuredClone(state); },
    get failure() { return stopped; },
    reserve, settle,
    stream({streamSimple, model, context, options = {}, fetchImpl = globalThis.fetch}) {
      let ticket = reserve(context, options.maxTokens || model.maxTokens), dispatched = 0, source;
      // SDK retries are disabled, and every unexpected repeat dispatch is still
      // separately reserved. Previous uncertain attempts are never refunded.
      const fetch = (input, init) => {
        if (dispatched++) ticket = reserve(context, options.maxTokens || model.maxTokens);
        return fetchImpl(input, init);
      };
      try { source = streamSimple(model, context, {...options, maxRetries:0, fetch}); }
      catch (error) { settle(ticket, null); throw error; }
      let final;
      const finish = async () => {
        if (!final) final = Promise.resolve(source.result()).then(message => {
          settle(ticket, message); return message;
        }, error => { settle(ticket, null); throw error; });
        return final;
      };
      return {
        async *[Symbol.asyncIterator]() {
          try {
            for await (const event of source) {
              if (event.type === 'done' || event.type === 'error') await finish();
              yield event;
            }
            await finish();
          } catch (error) { settle(ticket, null); throw error; }
        },
        result:finish,
      };
    },
  };
}
