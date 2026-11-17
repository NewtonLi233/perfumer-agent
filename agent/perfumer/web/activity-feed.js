/* Reversible groups of consecutive, already-public tool activity. */
(function(root){
  'use strict';
  const states=new WeakMap(),owners=new WeakMap();
  const words=(language,zh,en)=>language==='zh'?zh:en;
  const active=status=>['queued','running','cancelling'].includes(status);
  const search=new Set(['web_search','fetch_web_page','search_material_library','load_material_library_structure','search_materials_project','import_materials_project_structure','memory_search']);
  const calculation=new Set(['inspect_structure','prepare_structure','build_heterostructure','make_supercell','relax_structure','continue_relax','predict_band_structure','generate_material_candidates','screen_material_candidates']);
  const category=name=>search.has(name)?'search':calculation.has(name)?'calculation':'other';
  function node(tag,className,text){const value=document.createElement(tag);value.className=className;if(text)value.textContent=text;return value;}
  function state(container){
    let value=states.get(container);
    // Navigation replaces the children; saved events remain the source of truth.
    if(!value||(value.anchor&&value.anchor.parentNode!==container)){value={anchor:null,current:null,turns:[]};states.set(container,value);}
    return value;
  }
  function createTurn(container,user,language,runId){
    return {container,user,language,runId:runId?String(runId):null,groups:[],currentGroup:null,phase:'running',status:'running',answered:false,errorEvent:false};
  }
  function begin(container,user,event,language){
    const value=state(container),turn=createTurn(container,user,language,event?.run_id);
    if(value.current)collapseTurn(value.current,'complete');
    value.anchor=user;value.current=turn;value.turns.push(turn);return turn;
  }
  function current(container,event,language){
    const value=state(container),id=event?.run_id||event?.run?.id;
    let turn=id?value.turns.find(item=>item.runId===String(id)):null;
    if(!turn)turn=value.current;
    if(!turn){turn=createTurn(container,null,language,id);value.current=turn;value.turns.push(turn);}
    if(id&&!turn.runId)turn.runId=String(id);
    turn.language=language;return turn;
  }
  function createGroup(turn){
    const box=node('details','activity-process'),summary=node('summary','activity-summary');
    const heading=node('span','activity-heading'),label=node('span','activity-label'),count=node('span','activity-count'),chevron=node('span','activity-chevron','›');chevron.setAttribute('aria-hidden','true');
    heading.append(label,count,chevron);const latest=node('span','activity-latest');summary.append(heading,latest);
    const history=node('div','activity-history');box.append(summary,history);
    const group={turn,rows:[],phase:'running',status:'running',element:box,summary,label,count,latest,history};
    box.dataset.segment=String(turn.groups.length+1);
    turn.groups.push(group);turn.currentGroup=group;turn.container.appendChild(box);
    if(!turn.user&&!states.get(turn.container).anchor)states.get(turn.container).anchor=box;
    return group;
  }
  function paint(group){
    const {turn}=group,language=turn.language,compact=group.phase!=='running';
    group.element.dataset.phase=group.phase;group.element.dataset.status=group.status;
    if(turn.runId)group.element.dataset.runId=turn.runId;
    const failed=group.rows.filter(row=>['failed','interrupted'].includes(row.dataset.outcome)).length;
    // A turn the assistant answered is a completed turn; its steps say which of them did not succeed. Runs saved by
    // earlier versions were marked failed for any tool error, even when the assistant went on to answer.
    const stepFailed=turn.groups.some(item=>item.rows.some(row=>row.dataset.outcome==='failed'));
    const answered=turn.answered&&!turn.errorEvent&&stepFailed,status=group.status==='failed'&&answered?'completed':group.status;
    const finished=turn.status==='completed'||(turn.status==='failed'&&answered);
    const unsuccessful=failed?(finished?words(language,'已完成 · ','Completed · '):'')+words(language,`${failed} 项未成功 · `,`${failed} unsuccessful · `):'';
    const outcome={failed:words(language,'执行失败 · ','Failed · '),cancelled:words(language,'已取消 · ','Cancelled · '),interrupted:words(language,'运行中断 · ','Interrupted · '),budget_stopped:words(language,'预算已用完 · 已停止 · ','Budget reached · Stopped · ')}[status]||unsuccessful;
    group.element.dataset.attention=failed?'true':'false';
    group.label.textContent=outcome+(compact?words(language,'查看过程','View activity'):words(language,'运行过程','Activity'));
    group.count.textContent=group.rows.length?words(language,`${group.rows.length} 项`,`${group.rows.length} ${group.rows.length===1?'step':'steps'}`):'';
    group.latest.replaceChildren();
    if(compact)return;
    // While the turn runs, the newest step of each kind is one timeline row: its state, title, elapsed time and
    // live progress. Opening the group shows every step.
    for(const kind of ['search','calculation','other']){
      const rows=group.rows.filter(row=>category(row.dataset.tool)===kind),row=rows.at(-1);if(!row)continue;
      const item=node('span','activity-current');item.dataset.category=kind;item.dataset.latestCallId=row.dataset.callId;
      const unfinished=rows.filter(item=>item.querySelector('.stepline')?.classList.contains('working')).length;
      const label=kind==='search'?words(language,'搜索','Search'):kind==='calculation'?words(language,'计算','Calculation'):words(language,'操作','Actions');
      const name=row.querySelector('.tname')?.textContent||'',summary=row.querySelector('.tsum')?.textContent||'';
      const query=kind==='search'?(row.researchArgs?.query||row.researchArgs?.url||''):'';
      const title=node('span','activity-current-title',query||(kind==='search'?'':name)),time=node('span','activity-current-time',row.querySelector('.tdur')?.textContent||'');
      const status=node('span','activity-current-status',summary);status.title=summary;title.title=title.textContent;
      const mark=node('span','activity-mark',unfinished?'':row.dataset.outcome==='failed'?'×':row.dataset.outcome==='unconverged'?'!':row.dataset.outcome==='cancelled'?'−':'✓');mark.setAttribute('aria-hidden','true');
      item.classList.toggle('working',unfinished>0);if(!unfinished&&row.dataset.outcome)item.dataset.outcome=row.dataset.outcome;
      item.append(mark,node('span','activity-category',label),title,time,status);
      if(unfinished>1)item.append(node('span','activity-pending',words(language,`${unfinished} 项运行中`,`${unfinished} running`)));
      group.latest.append(item);
    }
  }
  // The reply itself, not the block of download links the service appends after it.
  const replyText=event=>typeof event?.text==='string'&&event.text.replace(/^\s*\[[^\]]*\]\(\/api\/sessions\/[^)]*results\.zip\)[\s\S]*$/,'').trim().length>0;
  function prepare(container,assistant,event,language){
    // Assistant content is part of the conversation. It is never moved into a
    // disclosure. A following tool starts a fresh group below that content.
    const turn=current(container,event,language);turn.phase='running';
  }
  function add(container,row,language,event){
    const turn=current(container,event,language),group=turn.currentGroup||createGroup(turn);
    group.history.appendChild(row);group.rows.push(row);owners.set(row,group);
    group.phase='running';turn.phase='running';turn.answered=false;paint(group);return row;
  }
  function refresh(row){const group=owners.get(row);if(group)paint(group);}
  function collapse(group,phase){
    if(group.history.contains(document.activeElement))group.summary.focus({preventScroll:true});
    group.phase=phase;group.element.open=false;
    group.history.querySelectorAll('details[open]').forEach(detail=>{detail.open=false;});paint(group);
  }
  function collapseTurn(turn,phase){
    for(const group of turn.groups)collapse(group,phase);
    turn.phase=phase;
  }
  function answer(container,event,language){
    const turn=current(container,event,language);
    if(replyText(event))turn.answered=true;
    // Only the first chunk closes the preceding tools, so an explicit user
    // expansion is respected while the answer continues to stream.
    if(turn.phase!=='answering'){
      if(turn.currentGroup)collapse(turn.currentGroup,'answering');
      turn.currentGroup=null;turn.phase='answering';
    }
  }
  function setStatus(turn,status){
    if(status)turn.status=status;
    const last=turn.groups.at(-1);
    if(last&&status&&!active(status))last.status=status;
    if(status&&!active(status))collapseTurn(turn,'complete');else turn.groups.forEach(paint);
  }
  function observe(container,event,language){
    if(!['run_status','done','error'].includes(event.type))return;
    const value=state(container),id=event.run_id||event.run?.id;
    // Replays emit run_status before the matching user message.
    if(event.type==='run_status'&&container.classList.contains('replay')&&!value.turns.some(turn=>turn.runId===String(id)))return;
    const turn=current(container,event,language),status=event.type==='error'?'failed':event.run?.status||event.status;
    if(event.type==='error')turn.errorEvent=true;
    setStatus(turn,status);
    if(event.type==='error'||event.type==='done')collapseTurn(turn,'complete');
  }
  function update(container,run,language){
    // A run that belongs to another turn (on replay its status arrives before its own user message) leaves the
    // current turn as it is.
    const value=state(container),bound=run?.id?value.turns.find(item=>item.runId===String(run.id)):null;
    const turn=bound||(run?.id&&value.current?.runId&&value.current.runId!==String(run.id)?null:value.current);
    if(!turn)return;
    turn.language=language;
    if(run?.id&&!turn.runId&&!container.classList.contains('replay'))turn.runId=String(run.id);
    if(run?.status&&run.status!==turn.status)setStatus(turn,run.status);else turn.groups.forEach(paint);
  }
  function replayed(container,run,language){
    const value=state(container);
    for(const turn of value.turns){turn.language=language;if(turn===value.current&&active(run?.status))continue;collapseTurn(turn,'complete');}
  }
  root.PerfumerActivity={begin,prepare,add,refresh,answer,observe,update,replayed};
  root.addEventListener('perfumer:language',event=>{
    const container=document.querySelector('#msgs');if(!container)return;
    for(const turn of state(container).turns){turn.language=event.detail?.language||turn.language;turn.groups.forEach(paint);}
  });
})(window);
