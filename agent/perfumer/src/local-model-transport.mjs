import http from 'node:http';

export const LOCAL_MODEL_WAIT_MS = 15 * 60 * 1000;
export const LOCAL_MODEL_TOTAL_MS = 60 * 60 * 1000;
let injectedFactory=null;

// Explicit process-local injection for isolated tests. No environment variable,
// HTTP setting or global-fetch heuristic can redirect the production client.
export function setLocalModelFetchFactoryForTests(factory) {
  if(factory!==null&&typeof factory!=='function')throw new TypeError('A transport factory or null is required.');
  const previous=injectedFactory;injectedFactory=factory;
  return ()=>{injectedFactory=previous;};
}
export function createLocalModelFetch(options) {
  return injectedFactory?injectedFactory(options):createNativeLocalModelFetch(options);
}

// The built-in model can prefill a 252K context before emitting HTTP headers.
// Node's global fetch has a separate ~300s headers limit; an SDK timeout alone
// does not change it. Use the native HTTP client, with explicit phase timers.
function createNativeLocalModelFetch({baseUrl, headerTimeoutMs=LOCAL_MODEL_WAIT_MS,
  idleTimeoutMs=LOCAL_MODEL_WAIT_MS, totalTimeoutMs=LOCAL_MODEL_TOTAL_MS,
  onDiagnostic=()=>{}}) {
  const allowed = new URL(baseUrl);
  if (allowed.protocol !== 'http:' || !['127.0.0.1','localhost','[::1]'].includes(allowed.hostname)
      || allowed.username || allowed.password) throw new Error('Local model transport requires a loopback HTTP endpoint.');
  for (const value of [headerTimeoutMs,idleTimeoutMs,totalTimeoutMs]) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error('Invalid local model transport timeout.');
  }
  return async function localModelFetch(input, options={}) {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (url.origin !== allowed.origin || url.username || url.password) throw new Error('Local model transport cannot access another origin.');
    const method = options.method || 'GET', signal = options.signal;
    const body = options.body;
    if (body != null && typeof body !== 'string' && !(body instanceof Uint8Array)) throw new Error('Unsupported local model request body.');
    const headers = Object.fromEntries(new Headers(options.headers).entries());
    // No redirects, proxy lookup, or ambient credentials: requests stay on the
    // configured loopback origin. The caller supplies its explicit headers.
    return new Promise((resolve,reject)=>{
      let request, response, controller, finished=false, phase='waiting_for_headers';
      let headerTimer, idleTimer, totalTimer;
      const started=Date.now();
      const cleanup=()=>{
        clearTimeout(headerTimer);clearTimeout(idleTimer);clearTimeout(totalTimer);
        signal?.removeEventListener('abort',abort);
      };
      const fail=(code,message,cause)=>{
        if(finished)return;
        finished=true;cleanup();
        const error=new Error(message,{cause});error.code=code;error.phase=phase;
        if(code==='LLM_REQUEST_CANCELLED')error.name='AbortError';
        const diagnostic={code,phase,endpoint:url.origin+url.pathname,method,
          message,elapsed_ms:Date.now()-started,...(cause?{cause:{
            name:String(cause.name||'Error'),code:cause.code||null,message:String(cause.message||cause),
          }}:{})};
        onDiagnostic(diagnostic);
        if(controller){try{controller.error(error);}catch{}}else reject(error);
        request?.destroy();response?.destroy();
      };
      const abort=()=>fail('LLM_REQUEST_CANCELLED','Local model request was cancelled.',signal?.reason);
      const idle=()=>{
        clearTimeout(idleTimer);
        idleTimer=setTimeout(()=>fail('LLM_STREAM_IDLE_TIMEOUT',`Local model stream produced no data for ${idleTimeoutMs/1000} seconds.`),idleTimeoutMs);
      };
      if(signal?.aborted){abort();return;}
      signal?.addEventListener('abort',abort,{once:true});
      headerTimer=setTimeout(()=>fail('LLM_HEADERS_TIMEOUT',`Local model returned no HTTP headers within ${headerTimeoutMs/1000} seconds.`),headerTimeoutMs);
      totalTimer=setTimeout(()=>fail('LLM_TOTAL_TIMEOUT',`Local model request exceeded ${totalTimeoutMs/1000} seconds.`),totalTimeoutMs);
      request=http.request(url,{method,headers,agent:false},incoming=>{
        if(finished){incoming.destroy();return;}
        response=incoming;clearTimeout(headerTimer);phase='waiting_for_body';idle();
        const responseHeaders=new Headers();
        for(let i=0;i<incoming.rawHeaders.length;i+=2)responseHeaders.append(incoming.rawHeaders[i],incoming.rawHeaders[i+1]);
        const stream=new ReadableStream({
          start(ctrl){
            controller=ctrl;
            incoming.on('data',chunk=>{
              if(finished)return;
              phase='reading_stream';idle();ctrl.enqueue(new Uint8Array(chunk));
              if(ctrl.desiredSize<=0)incoming.pause();
            });
            incoming.on('end',()=>{if(!finished){finished=true;cleanup();ctrl.close();}});
            incoming.on('error',error=>fail('LLM_STREAM_ERROR','Local model connection failed while reading its response.',error));
            incoming.on('aborted',()=>fail('LLM_STREAM_TRUNCATED','Local model closed the response before it completed.'));
          },
          pull(){incoming.resume();},
          cancel(reason){fail('LLM_REQUEST_CANCELLED','Local model response was cancelled.',reason);},
        });
        const noBody=method==='HEAD'||[204,205,304].includes(incoming.statusCode);
        const result=new Response(noBody?null:stream,{status:incoming.statusCode,statusText:incoming.statusMessage,headers:responseHeaders});
        Object.defineProperty(result,'url',{value:url.href});
        resolve(result);
        if(noBody){finished=true;cleanup();incoming.resume();}
      });
      request.on('error',error=>fail('LLM_CONNECTION_ERROR','Cannot reach the local model HTTP service.',error));
      request.end(body);
    });
  };
}
