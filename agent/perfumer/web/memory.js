/* Memory belongs to the application and the selected conversation, not the LLM. */
(() => {
  let generation=0, panel=null;
  const label=(view,zh,en)=>view.language==='zh'?zh:en;
  const isCurrent=view=>!!view&&panel===view&&view.generation===generation&&view.id===curSession;
  function actions(view=panel){
    const ready=isCurrent(view)&&view.loaded;
    $('#memorySave').disabled=!ready||view.saving||view.exporting||runActive();
    $('#memoryExport').disabled=!ready||view.saving||view.exporting||runActive();
    $('#memorySearch').disabled=!ready||view.searching;
    $('#memoryNotes').disabled=!ready||view.saving;
    $('#memoryEnabled').disabled=!ready||view.saving;
  }
  window.perfumerMemoryRunChanged=()=>actions();
  function showError(view,error){
    if(!isCurrent(view))return;
    $('#jsonview').textContent=JSON.stringify({error:String(error?.message||error)},null,2);
    $('#memoryError').textContent=label(view,'操作未完成，详细原因见结果数据。','The operation did not finish. See Raw data for the error details.');
    if(!view.loaded)$('#memoryPreview').textContent=label(view,'未能载入本会话记忆。请关闭面板后重试。','This conversation’s memory could not be loaded. Close the panel and try again.');
  }
  async function api(url,options){
    const response=await fetch(url,options);
    if(!response.ok) throw new Error((await response.json()).error||response.statusText);
    return response;
  }
  function labels(view){
    $('#memoryTitle').textContent=label(view,'会话记忆与文件','Conversation memory and files');
    $('#memoryHelp').textContent=label(view,'记忆仅属于本会话，可跨模型、重启和迁移继续使用。模型会收到有限摘要，需要时可检索旧记录；当前要求优先。迁移包包含本会话聊天及文件，不包含应用接口配置、模型或 QE 运行环境。',
      'Memory stays within this conversation and survives model changes, restarts and migration. Models receive a bounded summary and can search older records; current requests take precedence. Export includes this conversation and files, but excludes application endpoint settings, models and the QE runtime.');
    $('#memoryEnabledLabel').textContent=label(view,'本会话使用持久记忆','Use persistent memory in this conversation');
    $('#memoryNotesLabel').textContent=label(view,'固定备注（可编辑，最多 6,000 字符）','Pinned notes (editable, up to 6,000 characters)');
    $('#memorySave').textContent=label(view,'保存记忆','Save memory');
    $('#memoryExport').textContent=label(view,'导出会话迁移包','Export conversation bundle');
    $('#memoryClose').textContent=label(view,'关闭','Close');
    $('#memoryPreviewLabel').textContent=label(view,'记忆摘要预览','Memory summary preview');
    $('#memoryQueryLabel').textContent=label(view,'检索完整历史','Search complete history');
    $('#memorySearch').textContent=label(view,'搜索','Search');
    $('#memoryFilesLabel').textContent=label(view,'已记录文件','Recorded files');
  }
  async function readMemory(view){
    const data=await(await api('/api/sessions/'+encodeURIComponent(view.id)+'/memory?ui_language='+encodeURIComponent(view.language))).json();
    if(!isCurrent(view))return;
    $('#memoryNotes').value=data.memory.notes||'';
    $('#memoryEnabled').checked=data.memory.enabled!==false;
    $('#memoryPreview').textContent=data.preview||label(view,'本会话记忆已关闭，完整聊天和文件仍保留。','Memory is disabled for this conversation; the full transcript and files remain saved.');
    if(currentConfig.memory_enabled===false) $('#memoryPreview').textContent=label(view,'全局设置已关闭记忆注入。以下仅为保存内容预览。\n','Global settings disable memory injection. The following is a saved-content preview only.\n')+$('#memoryPreview').textContent;
    const box=$('#memoryFiles');box.replaceChildren();
    for(const file of data.memory.files||[]){
      const element=document.createElement(file.availability==='present'?'a':'div');
      element.textContent=file.path+(file.availability==='present'?'':label(view,'（文件不可用）',' (file unavailable)'));
      if(element.tagName==='A'){
        element.href='/artifacts/'+encodeURIComponent(view.id)+'/'+file.path.replaceAll('\\','/').split('/').map(encodeURIComponent).join('/')+'?download=1';
        element.download='';
      }
      box.appendChild(element);
    }
    if(!box.children.length)box.textContent=label(view,'暂无已记录文件。','No recorded files.');
    view.loaded=true;actions(view);
  }
  async function openMemory(){
    if(uploading||sessionAction)return;
    const view={id:curSession,language:uiLanguage,generation:++generation,loaded:false,saving:false,searching:false,exporting:false};
    panel=view;labels(view);$('#memoryError').textContent='';$('#memoryResults').textContent='';
    $('#memoryNotes').value='';$('#memoryEnabled').checked=true;$('#memoryFiles').replaceChildren();
    $('#memoryPreview').textContent=label(view,'正在载入本会话记忆…','Loading this conversation’s memory…');
    window.PerfumerDialogs?.remember('memoryModal',$('#btnMemory'));$('#memoryModal').style.display='flex';actions(view);
    let ownsSessionAction=false;
    try{
      if(!curSession){
        ownsSessionAction=true;sessionAction=true;syncInteractionState();
        const created=await(await api('/api/sessions',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({title:label(view,'新对话','New conversation'),language:replyLanguage})})).json();
        if(!isCurrent(view))return;
        curSession=created.id;view.id=created.id;rememberSelection();await refreshChatlist();
      }
      if(isCurrent(view))await readMemory(view);
    }catch(error){showError(view,error);}
    finally{if(ownsSessionAction){sessionAction=false;syncInteractionState();}if(isCurrent(view))actions(view);}
  }
  window.perfumerMemoryLanguageChanged=()=>{
    const view=panel;if(!isCurrent(view))return;view.language=uiLanguage;labels(view);
    if(view.loaded){
      const language=view.language;
      api('/api/sessions/'+encodeURIComponent(view.id)+'/memory?ui_language='+encodeURIComponent(language)).then(response=>response.json()).then(data=>{
        if(isCurrent(view)&&view.language===language)$('#memoryPreview').textContent=data.preview||label(view,'本会话记忆已关闭，完整聊天和文件仍保留。','Memory is disabled for this conversation; the full transcript and files remain saved.');
      }).catch(error=>showError(view,error));
    }
  };
  $('#btnMemory').onclick=openMemory;
  $('#memoryDismiss').onclick=()=>$('#memoryClose').click();
  $('#memoryClose').onclick=()=>{generation++;panel=null;$('#memoryModal').style.display='none';actions();};
  window.perfumerMemorySessionDeleted=id=>{
    if(panel&&panel.id!==id)return;
    // Invalidate pending reads/searches/exports before removing their DOM data.
    generation++;panel=null;
    $('#memoryModal').style.display='none';
    $('#memoryNotes').value='';$('#memoryQuery').value='';$('#memoryEnabled').checked=true;
    for(const selector of ['#memoryPreview','#memoryResults','#memoryFiles','#memoryError'])$(selector).replaceChildren();
    actions();
  };
  $('#memorySave').onclick=async()=>{
    const view=panel;
    if(!isCurrent(view)||!view.loaded||view.saving||view.exporting||runActive())return;
    view.saving=true;actions(view);$('#memoryError').textContent='';
    try{
      await api('/api/sessions/'+encodeURIComponent(view.id)+'/memory',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({notes:$('#memoryNotes').value,enabled:$('#memoryEnabled').checked})});
      if(!isCurrent(view))return;
      await readMemory(view);
      if(isCurrent(view))$('#memoryError').textContent=label(view,'已保存，下轮对话生效。','Saved; applies to the next request.');
    }catch(error){showError(view,error);}
    finally{if(isCurrent(view)){view.saving=false;actions(view);}}
  };
  $('#memorySearch').onclick=async()=>{
    const view=panel;
    if(!isCurrent(view)||!view.loaded||view.searching)return;
    view.searching=true;actions(view);
    try{
      const data=await(await api('/api/sessions/'+encodeURIComponent(view.id)+'/memory?ui_language='+encodeURIComponent(view.language)+'&q='+encodeURIComponent($('#memoryQuery').value))).json();
      if(!isCurrent(view))return;
      $('#memoryResults').textContent=(data.results||[]).map(item=>{
        const source=({user:label(view,'用户要求','User request'),manual_note:label(view,'固定备注','Pinned note'),tool:label(view,'工具记录','Tool record'),assistant:label(view,'助手历史陈述','Assistant statement'),upload_reference:label(view,'上传文件','Uploaded file')})[item.source]||item.source;
        return `[${source} · #${item.event_index??'—'}]\n${item.excerpt}`;
      }).join('\n\n')||label(view,'没有找到匹配记录。','No matching records.');
    }catch(error){showError(view,error);}
    finally{if(isCurrent(view)){view.searching=false;actions(view);}}
  };
  $('#memoryQuery').addEventListener('keydown',event=>{if(event.key==='Enter'&&!event.isComposing&&event.keyCode!==229){event.preventDefault();$('#memorySearch').click();}});
  $('#memoryExport').onclick=async()=>{
    const view=panel;
    if(!isCurrent(view)||!view.loaded||view.exporting||view.saving||runActive())return;
    view.exporting=true;actions(view);
    try{
      const response=await api('/api/sessions/'+encodeURIComponent(view.id)+'/export');
      const blob=await response.blob();if(!isCurrent(view))return;
      const url=URL.createObjectURL(blob), link=document.createElement('a');
      link.href=url;link.download=view.id+'.perfumer.json.gz';document.body.appendChild(link);link.click();link.remove();
      setTimeout(()=>URL.revokeObjectURL(url),10000);
    }catch(error){showError(view,error);}
    finally{if(isCurrent(view)){view.exporting=false;actions(view);}}
  };
  $('#btnImport').onclick=()=>{if(!interactionLocked())$('#bundleInput').click();};
  $('#bundleInput').onchange=async event=>{
    const file=event.target.files[0];event.target.value='';if(!file||interactionLocked())return;
    sessionAction=true;syncInteractionState();let imported;
    try{
      const response=await api('/api/import',{method:'POST',headers:{'Content-Type':'application/gzip'},body:await file.arrayBuffer()});
      imported=await response.json();
    }catch(error){addStatus(uiError('导入失败，原有会话及文件保留。详细原因见结果数据。','Import failed; existing conversations and files are preserved.',error));}
    finally{sessionAction=false;syncInteractionState();}
    if(imported){
      const note=window.PerfumerSettingsWindow?.imported(imported);
      if(window.PerfumerSettingsWindow?.active)return;
      showingArchives=false;await refreshChatlist();await loadSession(imported.id);
      addStatus(note||(uiLanguage==='zh'?`已导入会话及 ${imported.file_count} 个文件。模型接口和 QE 环境需在本机另行配置。`:
        `Imported the conversation and ${imported.file_count} files. Set up the model endpoint and QE environment on this computer.`));
      if(imported.warnings?.some(item=>item.code==='EXCLUDED_FILES'))addStatus(uiLanguage==='zh'?'迁移包已排除配置、凭证或模型文件。':'Configuration, credential or model files were excluded from the bundle.');
    }
  };
})();
