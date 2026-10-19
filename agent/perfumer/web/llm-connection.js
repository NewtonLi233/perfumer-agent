/* Provider presets and an explicit, content-free test of the current form. */
(() => {
  const el=id=>document.getElementById(id);
  let request=null,metadataRequest=null,metadataTimer=null,revision=0,capacity=null;
  function form(){return {builtin:el('cfBuiltin').classList.contains('on'),provider:el('cf_provider').value,
    base_url:el('cf_base').value,model:el('cf_model').value,api_key:el('cf_key').value,
    max_tokens_field:el('cf_token_field').value,context_mode:el('cf_context_mode').value,
    context_length:Number(el('cf_context').value),max_output_tokens:Number(el('cf_output').value)};}
  function renderCapacity(){
    const builtin=el('cfBuiltin').classList.contains('on'),automatic=el('cf_context_mode').value==='auto'&&!builtin;
    el('cf_context_mode').disabled=builtin;el('cf_context').disabled=automatic;
    const target=el('cf_context_status');target.hidden=builtin;if(builtin)return;
    const c=capacity,limit=c?.model_context_limit,source=c?.source;
    const n=value=>Number(value).toLocaleString();
    const configured=automatic?(c?.effective_context_length||131072):Number(el('cf_context').value)||131072;
    const effective=Math.min(configured,limit||2097152),requestedOutput=Number(el('cf_output').value)||8192,output=Math.min(requestedOutput,c?.model_output_limit||262144,Math.max(512,effective-10240));
    const origin=source==='api'?(c.cached?ui('上次接口报告','Previous API metadata'):ui('接口报告','API metadata')):source==='provider_docs'?ui('官方文档','Official documentation'):ui('未核实的默认值','Unverified fallback');
    target.textContent=(limit?ui(`模型容量：${n(limit)} 词元（${origin}）。`,`Model capacity: ${n(limit)} tokens (${origin}).`):
      ui('接口未提供容量，自动模式暂用 128K；请核实服务容量或选择手动预算。','Capacity was not advertised. Auto uses 128K until verified; check the service capacity or choose a manual budget.'))+
      ui(` 实际总预算 ${n(effective)}，输出上限 ${n(output)}，安全预留 4,096；可用输入约 ${n(Math.max(0,effective-output-4096))}。`,
        ` Effective total ${n(effective)}; output limit ${n(output)}; safety reserve 4,096; input budget about ${n(Math.max(0,effective-output-4096))}.`);
    if(!automatic&&effective<configured)target.textContent+=ui(' 已保留手动设置；实际预算受模型容量限制。',' Your manual setting is preserved; the effective budget is capped by model capacity.');
    if(!c?.model_output_limit)target.textContent+=ui(' 接口未声明输出能力；采用所选输出预算。',' The provider has not advertised an output limit; the selected output budget is used.');
    if(output<requestedOutput)target.textContent+=ui(' 已保留所选输出值；有效输出受已知模型能力或输入预留空间限制。',' The selected output value is preserved; effective output is limited by known model capacity or reserved input space.');
    if(effective-output-4096<6144)target.textContent+=ui(' 当前容量不足以运行本助手。',' This capacity is too small for this agent.');
    if(c?.metadata_status==='authentication_failed')target.textContent+=ui(' 元数据请求验证失败，请检查密钥。',' Metadata authentication failed; check the key.');
    else if(['timeout','unavailable','invalid_response'].includes(c?.metadata_status))target.textContent+=ui(' 实时容量查询未成功。',' Live metadata lookup did not succeed.');
  }
  function applyCapacity(value){capacity=value;if(el('cf_context_mode').value==='auto')el('cf_context').value=value.effective_context_length;renderCapacity();}
  function invalidateCapacity(){capacity=null;if(el('cf_context_mode').value==='auto')el('cf_context').value=131072;renderCapacity();}
  async function discover(){
    const body=form();if(body.builtin||!body.base_url.trim()||!body.model.trim())return;
    const own=revision,controller=new AbortController();metadataRequest=controller;
    el('cf_context_status').textContent=ui('正在读取模型容量元数据…','Reading model capacity metadata…');
    try{
      const response=await fetch('/api/connection/context',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:controller.signal});
      const result=await response.json();if(own!==revision)return;
      if(!response.ok){renderCapacity();el('cf_context_status').textContent+=' '+failure(result);return;}
      applyCapacity(result.context);
    }catch(error){if(own===revision&&error.name!=='AbortError')renderCapacity();}
    finally{if(own===revision)metadataRequest=null;}
  }
  function schedule(){clearTimeout(metadataTimer);metadataTimer=setTimeout(discover,650);}
  function failure(result){
    const chinese={LLM_KEY_REQUIRED:'请输入所选服务商的 API 密钥。',INVALID_LLM_CONNECTION:'请检查服务商、接口地址、模型名称和密钥格式。',
      LLM_TEST_HTTP_400:'服务商拒绝了请求。请检查模型名称和接口协议。',LLM_TEST_HTTP_422:'服务商拒绝了请求。请检查模型名称和接口协议。',
      LLM_TEST_HTTP_401:'身份验证失败。请检查 API 密钥。',LLM_TEST_HTTP_403:'服务商拒绝访问。请检查密钥权限和模型使用权限。',
      LLM_TEST_HTTP_402:'服务商账户余额或额度不足。',LLM_TEST_HTTP_404:'接口或模型不存在。请检查接口地址和模型名称。',
      LLM_TEST_HTTP_429:'已达到服务商速率限制或额度上限。请稍后重试或检查账户余额。',
      LLM_TEST_TIMEOUT:'连接测试超时。请检查接口地址和网络。',LLM_TEST_NETWORK:'无法连接服务商。请检查接口地址、网络、代理和 TLS 证书。',
      LLM_TEST_INVALID_RESPONSE:'接口没有返回有效的模型响应。请检查接口地址和协议。'};
    const english={LLM_KEY_REQUIRED:'Enter an API key for this provider.',INVALID_LLM_CONNECTION:'Check the provider, base URL, model ID and API key format.',
      LLM_TEST_HTTP_400:'The provider rejected the request. Check the model ID and endpoint protocol.',LLM_TEST_HTTP_422:'The provider rejected the request. Check the model ID and endpoint protocol.',
      LLM_TEST_HTTP_401:'Authentication failed. Check the API key.',LLM_TEST_HTTP_403:'Access denied. Check the key permissions and model access.',
      LLM_TEST_HTTP_402:'The provider account has insufficient balance or quota.',LLM_TEST_HTTP_404:'Endpoint or model not found. Check the base URL and model ID.',
      LLM_TEST_HTTP_429:'Provider rate or quota limit reached. Retry later or check the account balance.',
      LLM_TEST_TIMEOUT:'Connection test timed out. Check the endpoint and network.',LLM_TEST_NETWORK:'Could not reach the provider. Check the endpoint, network, proxy and TLS certificate.',
      LLM_TEST_INVALID_RESPONSE:'The endpoint returned no valid model response. Check the URL and protocol.'};
    const message=(uiLanguage==='zh'?chinese:english)[result.code];if(message)return message;
    if(/^LLM_TEST_HTTP_5/.test(result.code||''))return ui('服务商暂时不可用，请稍后重试。','The provider is temporarily unavailable. Retry later.');
    return ui('连接未成功，请检查设置后重试。','Connection failed. Check the settings and try again.')+(result.code?' ('+result.code+')':'');
  }
  function clear(){revision++;clearTimeout(metadataTimer);request?.abort();metadataRequest?.abort();request=null;metadataRequest=null;el('cfTest').disabled=false;el('cf_test_status').textContent='';}
  function refresh(){
    const desktop=currentConfig.builtin_supported===false;
    el('cfBuiltin').hidden=desktop;el('cfEndpointToggle').hidden=desktop;
    const native=el('cf_provider').value==='anthropic';
    el('cf_compatible_options').hidden=native;
    const same=el('cf_provider').value===(currentConfig.provider||'custom')&&
      el('cf_base').value.trim().replace(/\/+$/,'')===String(currentConfig.custom_base_url||currentConfig.base_url||'').replace(/\/+$/,'');
    el('cf_key').placeholder=currentConfig.api_key_set&&same?
      ui('已保存密钥；留空继续使用','Saved key; leave blank to keep it'):ui('输入此服务的 API 密钥','Enter this provider’s API key');
    renderCapacity();
  }
  el('cf_provider').addEventListener('change',()=>{
    const preset=(currentConfig.providers||[]).find(item=>item.id===el('cf_provider').value);
    if(preset&&preset.id!=='custom'){
      el('cf_base').value=preset.base_url;el('cf_model').value=preset.model;
      el('cf_token_field').value=preset.max_tokens_field;
    }
    el('cf_key').value='';clear();invalidateCapacity();refresh();schedule();
  });
  el('cfLocalService').addEventListener('click',()=>{
    el('cf_provider').value='custom';el('cf_base').value='http://127.0.0.1:11434/v1';
    el('cf_model').value='';el('cf_key').value='';el('cf_token_field').value='max_tokens';
    clear();invalidateCapacity();refresh();window.PerfumerDialogs?.focusWithin('modal',el('cf_model'));
  });
  for(const id of ['cf_base','cf_key','cf_model'])el(id).addEventListener('input',()=>{clear();invalidateCapacity();refresh();schedule();});
  el('cf_token_field').addEventListener('input',()=>{clear();refresh();});
  el('cf_context_mode').addEventListener('change',()=>{clear();invalidateCapacity();schedule();});
  el('cf_context').addEventListener('input',()=>{el('cf_context_mode').value='manual';clear();renderCapacity();});
  el('cf_output').addEventListener('change',()=>{clear();renderCapacity();});
  el('cfBuiltin').addEventListener('click',()=>{clear();refresh();});
  el('cfCancel').addEventListener('click',clear);
  el('cf_ui_language').addEventListener('change',()=>{clear();refresh();});
  el('cfTest').addEventListener('click',async()=>{
    clear();const own=revision,controller=new AbortController();request=controller;
    el('cfTest').disabled=true;el('cf_test_status').textContent=ui('正在向模型发送简短测试…','Sending a short test to the model…');
    const body=form();
    const timer=setTimeout(()=>controller.abort(),30000);
    try{
      const response=await fetch('/api/connection/test',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:controller.signal});
      const result=await response.json();
      if(!response.ok)throw new Error(failure(result));
      if(own===revision){if(result.context)applyCapacity(result.context);
        el('cf_test_status').textContent=ui(`连接成功。模型已响应（${result.latency_ms} 毫秒）。上下文预算已更新，点击保存以应用设置。`,
          `Connected. The model responded in ${result.latency_ms} ms. Context budget updated; save to apply these settings.`);}
    }catch(error){if(own===revision)el('cf_test_status').textContent=error.name==='AbortError'?
      ui('连接测试超时。请检查接口地址和网络。','Connection test timed out. Check the endpoint and network.'):error.name==='TypeError'?
      ui('无法连接服务商。请检查接口地址和网络。','Could not reach the provider. Check the endpoint and network.'):error.message;
    }finally{clearTimeout(timer);if(own===revision){request=null;el('cfTest').disabled=false;window.PerfumerDialogs?.revealWithin?.('modal',el('cf_test_status'));}}
  });
  window.PerfumerConnection={refresh,cancelTest:clear,load(config){clear();capacity=config.context||null;
    if(config.context_mode==='auto'&&capacity)el('cf_context').value=capacity.effective_context_length;refresh();}};refresh();
})();
