/** External LLM protocols and a deliberately content-free connection probe. */
import {createModels, createProvider} from '@earendil-works/pi-ai';
import {openAICompletionsApi} from '@earendil-works/pi-ai/api/openai-completions.lazy';
import {anthropicMessagesApi} from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import {contextSettings} from './llm-context.mjs';

export const LLM_PRESETS = Object.freeze([
  {id:'custom',label:'Custom / OpenAI-compatible',base_url:'',model:'',max_tokens_field:'max_tokens'},
  {id:'openai',label:'OpenAI',base_url:'https://api.openai.com/v1',model:'gpt-5.4-mini',max_tokens_field:'max_completion_tokens'},
  {id:'anthropic',label:'Claude / Anthropic',base_url:'https://api.anthropic.com',model:'claude-sonnet-5-5',max_tokens_field:'max_tokens'},
  {id:'deepseek',label:'DeepSeek',base_url:'https://api.deepseek.com',model:'deepseek-flash',max_tokens_field:'max_tokens'},
  {id:'intern',label:'书生 / Shanghai AI Lab',base_url:'https://discovery-api.intern-ai.org.cn/v1',model:'Sage-A1.5',max_tokens_field:'max_tokens'},
]);
const providerIds = new Set(LLM_PRESETS.map(item=>item.id));
export const CONNECTION_TEST_TIMEOUT_MS = 20000;
export const CONNECTION_TEST_PROMPT = 'Reply with only OK. This is a connection test.';
const fail=(message,code='INVALID_LLM_CONNECTION',status=400)=>Object.assign(new Error(message),{code,status});

export function connectionProvider(config) {
  if(config.builtin)return 'custom';
  const value=config.provider??'custom';
  if(!providerIds.has(value))throw fail('Choose a supported LLM provider.');
  return value;
}

export function normalizeBaseURL(value,provider='custom') {
  if(typeof value!=='string'||value.length>2048)throw fail('Enter a valid API base URL.');
  let url;
  try{url=new URL(value.trim());}catch{throw fail('Enter a valid API base URL.');}
  if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)
    throw fail('Use an HTTP(S) API base URL without credentials, query parameters or a fragment.');
  url.pathname=url.pathname.replace(/\/+$/,'');
  // The Anthropic SDK appends /v1/messages itself. Accept the common /v1 entry.
  if(provider==='anthropic')url.pathname=url.pathname.replace(/\/v1$/,'');
  return url.href.replace(/\/$/,'');
}

/** Blank keys retain the saved key only when its destination is unchanged. */
export function resolveConnectionInput(input,saved={},{requireKey=false}={}) {
  if(!input||typeof input!=='object'||Array.isArray(input))throw fail('Connection settings must be an object.');
  const provider=connectionProvider({provider:input.provider??saved.provider??'custom'});
  const base_url=normalizeBaseURL(input.base_url??saved.base_url,provider);
  const model=input.model??saved.model;
  if(typeof model!=='string'||!model.trim()||model.length>200||/[\x00-\x1f\x7f]/.test(model))
    throw fail('Enter the model ID supplied by your provider.');
  if(input.api_key!==undefined&&(typeof input.api_key!=='string'||input.api_key.length>4096||/[\x00-\x1f\x7f]/.test(input.api_key)))
    throw fail('Enter a valid API key.');
  let sameDestination=false;
  try{sameDestination=provider===connectionProvider({...saved,builtin:false})&&base_url===normalizeBaseURL(saved.base_url,provider);}catch{}
  const api_key=input.api_key?.trim()||(sameDestination?saved.api_key||'':'');
  if(requireKey&&provider!=='custom'&&!api_key)throw fail('Enter an API key for the selected provider.','LLM_KEY_REQUIRED');
  const max_tokens_field=input.max_tokens_field??saved.max_tokens_field??(provider==='openai'?'max_completion_tokens':'max_tokens');
  if(!['max_tokens','max_completion_tokens'].includes(max_tokens_field))throw fail('Invalid output-token parameter.');
  return {provider,base_url,model:model.trim(),api_key,max_tokens_field};
}

export function createLlmRuntime(cfg) {
  const capacity=contextSettings(cfg);
  if(!capacity.usable)throw fail('The model context is too small for the agent instructions, tools and output reserve. Choose a larger-capacity model or endpoint.','LLM_CONTEXT_TOO_SMALL');
  const kind=connectionProvider(cfg),protocol=kind==='anthropic'?anthropicMessagesApi():openAICompletionsApi();
  const baseUrl=normalizeBaseURL(cfg.base_url,kind);
  // Enforce at the runtime boundary, including direct callers and injected local
  // transports. Provider SDK defaults must never select redirect behavior.
  const securedOptions=options=>({...options,fetch:createProviderFetch(baseUrl,options?.fetch)});
  const api={...protocol,
    stream:(model,context,options)=>protocol.stream(model,context,securedOptions(options)),
    streamSimple:(model,context,options)=>protocol.streamSimple(model,context,securedOptions(options)),
  };
  const provider=createProvider({
    id:'perfumer',name:kind==='anthropic'?'Perfumer (Claude Messages)':'Perfumer (OpenAI-compatible)',baseUrl,
    auth:{name:'Perfumer API key',resolve:async()=>({type:'api_key',key:cfg.api_key})},api,
    models:[{id:cfg.model,name:cfg.model,api:kind==='anthropic'?'anthropic-messages':'openai-completions',
      provider:'perfumer',baseUrl,reasoning:kind==='intern',input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},
      contextWindow:capacity.effective_context_length,maxTokens:capacity.max_output_tokens,
      compat:kind==='anthropic'?{supportsTemperature:false,supportsStrictTools:false}:
        {supportsDeveloperRole:false,supportsStore:false,supportsStrictMode:false,
          // Sage returns reasoning_content but does not advertise the OpenAI
          // reasoning_effort parameter. Preserve its native reasoning/tool flow.
          ...(kind==='intern'?{supportsReasoningEffort:false}:{}),
          supportsUsageInStreaming:cfg.stream_usage!==false,
          maxTokensField:kind==='openai'?'max_completion_tokens':cfg.max_tokens_field||'max_tokens'},
    }],
  });
  const models=createModels();models.setProvider(provider);
  return {api,model:models.getModel('perfumer',cfg.model),kind};
}

export function createProviderFetch(baseUrl, fetchImpl=globalThis.fetch) {
  const origin=new URL(baseUrl).origin;
  return (input,init={})=>{
    const url=new URL(input instanceof Request?input.url:String(input));
    if(url.origin!==origin) throw fail('Provider requests must stay at the configured origin.','LLM_ORIGIN_BOUNDARY',502);
    return fetchImpl(input,{...init,redirect:'error'});
  };
}

/** Do not forward temperature to providers/models that reject the parameter. */
export function llmPayload(cfg,payload) {
  if(cfg.builtin)return {...payload,reasoning_effort:'none'};
  const kind=connectionProvider(cfg),out={...payload};
  if(kind==='openai'||kind==='anthropic')delete out.temperature;
  if(kind==='deepseek')out.thinking={type:'disabled'};
  return out;
}

function upstreamFailure(status,data) {
  const quota=['insufficient_quota','billing_hard_limit_reached','insufficient_balance'].includes(data?.error?.code);
  const message=status===401?'Authentication failed. Check the API key.':
    status===403?'The provider denied access. Check the key permissions and model access.':
    status===402||quota?'The provider account has insufficient credit or quota.':
    status===404?'API endpoint or model not found. Check the base URL and model ID.':
    status===429?'The provider rate limit or quota was reached. Try again later or check billing.':
    status===400||status===422?'The provider rejected the request. Check the model ID and API protocol.':
    status>=500?'The provider is temporarily unavailable. Try again later.':'The provider rejected the connection test.';
  return fail(message,'LLM_TEST_HTTP_'+status,502);
}

export async function testLlmConnection(config,{fetchImpl=globalThis.fetch,timeoutMs=CONNECTION_TEST_TIMEOUT_MS,signal}={}) {
  const cfg=resolveConnectionInput(config,{}, {requireKey:true}),native=cfg.provider==='anthropic';
  const url=cfg.base_url+(native?'/v1/messages':'/chat/completions');
  const headers={'content-type':'application/json'};
  if(native){headers['x-api-key']=cfg.api_key;headers['anthropic-version']='2023-06-01';}
  else if(cfg.api_key)headers.authorization='Bearer '+cfg.api_key;
  const tokens=cfg.provider==='openai'?'max_completion_tokens':native?'max_tokens':cfg.max_tokens_field;
  const body=llmPayload(cfg,{model:cfg.model,messages:[{role:'user',content:CONNECTION_TEST_PROMPT}],stream:false,[tokens]:512});
  const controller=new AbortController(),started=Date.now();
  const timer=setTimeout(()=>controller.abort(),Math.min(Math.max(timeoutMs,1),CONNECTION_TEST_TIMEOUT_MS));
  const combined=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
  try{
    // Do not follow a provider redirect with credentials to a new destination.
    const response=await createProviderFetch(cfg.base_url,fetchImpl)(url,{method:'POST',headers,body:JSON.stringify(body),signal:combined});
    let text='',bytes=0;
    for await(const chunk of response.body||[]){
      bytes+=chunk.byteLength;
      if(bytes>65536){controller.abort();throw fail('The provider returned an oversized response. Check the API endpoint.','LLM_TEST_INVALID_RESPONSE',502);}
      text+=Buffer.from(chunk).toString('utf8');
    }
    let data;
    try{data=JSON.parse(text);}catch{if(response.ok)throw fail('The endpoint did not return a valid model response. Check the API base URL.','LLM_TEST_INVALID_RESPONSE',502);}
    if(!response.ok)throw upstreamFailure(response.status,data);
    const valid=native?data?.type==='message'&&data.role==='assistant'&&Array.isArray(data.content):
      Array.isArray(data?.choices)&&data.choices.some(choice=>choice.message?.role==='assistant');
    if(!valid||data.error)throw fail('The endpoint did not return a valid model response. Check the model and API protocol.','LLM_TEST_INVALID_RESPONSE',502);
    // Never return upstream body text: a proxy may echo credentials in it.
    return {ok:true,provider:cfg.provider,model:cfg.model,latency_ms:Date.now()-started};
  }catch(error){
    if(typeof error.code==='string'&&error.code.startsWith('LLM_TEST_'))throw error;
    if(combined.aborted)throw fail(signal?.aborted?'Connection test cancelled.':'Connection test timed out after 20 seconds. Check the endpoint and network.','LLM_TEST_TIMEOUT',504);
    throw fail('Could not reach the provider. Check the API URL, network, proxy and TLS certificate.','LLM_TEST_NETWORK',502);
  }finally{clearTimeout(timer);}
}
