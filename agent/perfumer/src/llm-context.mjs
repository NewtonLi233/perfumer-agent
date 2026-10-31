/** Model capacity is distinct from the app's total input/output budget. */
export const DEFAULT_CONTEXT_LENGTH = 131072;
export const MAX_CONTEXT_LENGTH = 2097152;
export const CONTEXT_RESERVE = 4096;
export const DEFAULT_MAX_OUTPUT_TOKENS = 8192;
export const MAX_OUTPUT_TOKENS = 262144;
export const CONTEXT_DISCOVERY_TIMEOUT_MS = 4000;
const tokens=value=>Number.isSafeInteger(value)&&value>0&&value<=100000000?value:null;
export const contextIdentity=cfg=>JSON.stringify([cfg.provider||'custom',String(cfg.base_url||'').replace(/\/+$/,''),cfg.model||'']);

// Exact IDs/endpoints only: a proxy with the same model name may have a smaller
// deployment limit. Sources checked 2026-10-16; API metadata takes precedence.
const documented=[
  ['openai','https://api.openai.com/v1',['gpt-5.4-mini','gpt-5.4-mini-2026-03-17'],400000,128000,'https://developers.openai.com/api/docs/models/gpt-5.4-mini'],
  ['openai','https://api.openai.com/v1',['gpt-4o-mini','gpt-4o-mini-2024-07-18'],128000,16384,'https://developers.openai.com/api/docs/models/gpt-4o-mini'],
  ['anthropic','https://api.anthropic.com',['claude-fable-5-1','claude-opus-5-5','claude-sonnet-5-5','claude-haiku-5-5'],1000000,128000,'https://platform.claude.com/docs/en/models/overview'],
  ['deepseek','https://api.deepseek.com',['deepseek-flash','deepseek-v4-pro'],1000000,384000,'https://api-docs.deepseek.com/quick_start/pricing/'],
  ['deepseek','https://api.deepseek.com/v1',['deepseek-flash','deepseek-v4-pro'],1000000,384000,'https://api-docs.deepseek.com/quick_start/pricing/'],
  ['intern','https://discovery-api.intern-ai.org.cn/v1',['Sage-A1.5'],262144,null,'https://cdn-static.openxlab.org.cn/magic-maker/action-static/tokenplan-doc/quick-start/04-model-limits-and-pricing.md','2026-10-31'],
];
export function documentedContext(cfg){
  const match=documented.find(([provider,base,models])=>provider===cfg.provider&&base===String(cfg.base_url).replace(/\/+$/,'')&&models.includes(cfg.model));
  return match?{model_context_limit:match[3],model_output_limit:match[4],source:'provider_docs',source_url:match[5],checked_at:match[6]||'2026-10-16',identity:contextIdentity(cfg)}:null;
}

export function contextSettings(cfg){
  const mode=cfg.builtin?'manual':cfg.context_mode==='auto'?'auto':'manual';
  const saved=cfg.context_limits,limit=saved?.identity===contextIdentity(cfg)&&['api','provider_docs'].includes(saved.source)&&tokens(saved.model_context_limit)?saved:documentedContext(cfg);
  const configured=tokens(cfg.context_length)||DEFAULT_CONTEXT_LENGTH;
  const modelLimit=cfg.builtin?null:tokens(limit?.model_context_limit);
  const requestedOutput=tokens(cfg.max_output_tokens)||DEFAULT_MAX_OUTPUT_TOKENS;
  const effective=Math.min(mode==='auto'?(modelLimit||DEFAULT_CONTEXT_LENGTH):configured,modelLimit||MAX_CONTEXT_LENGTH,MAX_CONTEXT_LENGTH);
  const contextOutputLimit=Math.max(1,effective-CONTEXT_RESERVE-6144);
  const output=Math.min(requestedOutput,tokens(limit?.model_output_limit)||MAX_OUTPUT_TOKENS,MAX_OUTPUT_TOKENS,contextOutputLimit);
  return {mode,configured_context_length:configured,effective_context_length:effective,
    model_context_limit:modelLimit,model_output_limit:tokens(limit?.model_output_limit),
    max_output_tokens:output,configured_max_output_tokens:requestedOutput,output_clamped:output<requestedOutput,
    output_limit_source:tokens(limit?.model_output_limit)?limit.source:'not_advertised',
    application_output_limit:MAX_OUTPUT_TOKENS,context_output_limit:contextOutputLimit,
    reserved_tokens:CONTEXT_RESERVE,input_budget:Math.max(0,effective-output-CONTEXT_RESERVE),
    source:cfg.builtin?'builtin':limit?.source||'fallback',source_url:limit?.source_url||null,
    cached:!!limit?.cached,
    checked_at:limit?.checked_at||null,metadata_status:cfg.context_limits?.identity===contextIdentity(cfg)?cfg.context_limits.metadata_status||null:null,
    clamped:mode==='manual'&&effective<configured,usable:effective-output-CONTEXT_RESERVE>=6144};
}

function advertised(model){
  if(!model||typeof model!=='object')return null;
  // vLLM max_model_len, compatible model-card extensions, and Claude's Models API.
  const values=[model.max_model_len,model.context_window,model.context_length,model.max_input_tokens].map(tokens).filter(Boolean);
  if(!values.length)return null;
  return {model_context_limit:Math.min(...values),model_output_limit:tokens(model.max_output_tokens)||tokens(model.max_tokens)};
}

/** GET-only metadata; no model loading, reconfiguration, inference or conversation. */
export async function discoverModelContext(cfg,{fetchImpl=globalThis.fetch,signal,timeoutMs=CONTEXT_DISCOVERY_TIMEOUT_MS}={}){
  const identity=contextIdentity(cfg),controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),Math.min(Math.max(timeoutMs,1),CONTEXT_DISCOVERY_TIMEOUT_MS));
  const combined=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
  let metadata_status='not_advertised';
  const headers=cfg.provider==='anthropic'?{'x-api-key':cfg.api_key,'anthropic-version':'2023-06-01'}:
    cfg.api_key?{authorization:'Bearer '+cfg.api_key}:{};
  const get=async url=>{
    try{
      const response=await fetchImpl(url,{method:'GET',headers,signal:combined,redirect:'error'});
      if(!response.ok){metadata_status=response.status===401||response.status===403?'authentication_failed':'unavailable';await response.body?.cancel();return null;}
      const chunks=[];let bytes=0;
      for await(const chunk of response.body||[]){bytes+=chunk.byteLength;if(bytes>1048576){controller.abort();metadata_status='invalid_response';return null;}chunks.push(Buffer.from(chunk));}
      const value=JSON.parse(Buffer.concat(chunks).toString('utf8'));return value;
    }catch{if(metadata_status!=='invalid_response')metadata_status=combined.aborted?'timeout':'unavailable';return null;}
  };
  const found=limits=>({...limits,source:'api',source_url:null,identity,checked_at:new Date().toISOString(),metadata_status:'detected'});
  try{
    const prefix=cfg.base_url+(cfg.provider==='anthropic'?'/v1':'');
    const detail=await get(prefix+'/models/'+encodeURIComponent(cfg.model));
    // Claude resolves aliases to canonical IDs; compatible APIs must identify the requested model.
    const direct=detail&&(detail.id===cfg.model||(cfg.provider==='anthropic'&&detail.type==='model'))?advertised(detail):null;
    if(direct)return found(direct);
    if(!combined.aborted&&metadata_status!=='authentication_failed'){
      const list=await get(prefix+'/models');
      const selected=Array.isArray(list?.data)?list.data.find(model=>model.id===cfg.model):null;
      const limits=advertised(selected);if(limits)return found(limits);
    }
    // Ollama's running-model endpoint reports the allocated window, unlike the
    // training maximum in /api/show. Never start a model just to discover it.
    const base=new URL(cfg.base_url);
    if(cfg.provider==='custom'&&base.pathname==='/v1'&&!combined.aborted&&metadata_status!=='authentication_failed'){
      const running=await get(base.origin+'/api/ps');
      const selected=Array.isArray(running?.models)?running.models.find(model=>model.model===cfg.model||model.name===cfg.model):null;
      const limit=tokens(selected?.context_length);if(limit)return found({model_context_limit:limit,model_output_limit:null});
    }
    return {...(documentedContext(cfg)||{model_context_limit:null,model_output_limit:null,source:'fallback',source_url:null}),identity,
      checked_at:new Date().toISOString(),metadata_status};
  }finally{clearTimeout(timer);}
}

export function applyContextLimits(cfg,limits){
  const previous=cfg.context_limits;
  // A transient metadata failure must not enlarge a known smaller deployment.
  // This cache is keyed by the exact provider, destination and model, never name alone.
  if(limits.source!=='api'&&previous?.source==='api'&&previous.identity===limits.identity&&tokens(previous.model_context_limit))
    limits={...previous,cached:true,metadata_status:limits.metadata_status};
  cfg.context_limits=limits;
  if(cfg.context_mode==='auto')cfg.context_length=contextSettings(cfg).effective_context_length;
  return contextSettings(cfg);
}
