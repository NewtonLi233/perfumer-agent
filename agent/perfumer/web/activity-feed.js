/* Per-turn, reversible presentation of already-public tool activity. */
(function(root){
  'use strict';
  const states=new WeakMap(),owners=new WeakMap();
  const words=(language,zh,en)=>language==='zh'?zh:en;
  const active=status=>['queued','running','cancelling'].includes(status);
  const search=new Set(['web_search','fetch_web_page','search_material_library','load_material_library_structure','search_materials_project','import_materials_project_structure','memory_search']);
  const calculation=new Set(['inspect_structure','prepare_structure','relax_structure','continue_relax','predict_band_structure','generate_material_candidates','screen_material_candidates']);
  const category=name=>search.has(name)?'search':calculation.has(name)?'calculation':'other';
  function node(tag,className,text){const value=document.createElement(tag);value.className=className;if(text)value.textContent=text;return value;}
  function state(container){
    let value=states.get(container);
    // A navigation/replay replaces the container children. Discard only DOM
    // presentation references; the saved events remain the source of truth.
    if(!value||value.anchor?.parentNode!==container){value={anchor:null,current:null,turns:[]};states.set(container,value);}
    return value;
  }
  function begin(container,user,event,language){
    const value=state(container),turn={container,user,language,runId:event?.run_id?String(event.run_id):null,rows:[],phase:'running',status:'running',element:null};
    if(value.current)collapse(value.current,'complete');
    value.anchor=user;value.current=turn;value.turns.push(turn);return turn;
  }
  function current(container,event,language){
    const value=state(container),id=event?.run_id||event?.run?.id;
    let turn=id?value.turns.find(item=>item.runId===String(id)):null;
    if(!turn)turn=value.current;
    if(!turn){turn={container,user:null,language,runId:null,rows:[],phase:'running',status:'running',element:null};value.current=turn;value.turns.push(turn);}
    if(id&&!turn.runId)turn.runId=String(id);
    turn.language=language;return turn;
  }
  function ensure(turn,before){
    if(turn.element)return;
    const box=node('details','activity-process'),summary=node('summary','activity-summary');
    const heading=node('span','activity-heading'),label=node('span','activity-label'),count=node('span','activity-count'),chevron=node('span','activity-chevron','›');chevron.setAttribute('aria-hidden','true');
    heading.append(label,count,chevron);const latest=node('span','activity-latest');summary.append(heading,latest);
    const history=node('div','activity-history');box.append(summary,history);
    turn.element=box;turn.summary=summary;turn.label=label;turn.count=count;turn.latest=latest;turn.history=history;
    if(before?.parentNode===turn.container)turn.container.insertBefore(box,before);else turn.container.appendChild(box);
    if(!turn.user)states.get(turn.container).anchor=box;
    paint(turn);
  }
  function paint(turn){
    if(!turn.element)return;
    const language=turn.language,compact=turn.phase!=='running';
    turn.element.dataset.phase=turn.phase;turn.element.dataset.status=turn.status;
    if(turn.runId)turn.element.dataset.runId=turn.runId;
    const outcome={failed:words(language,'执行失败 · ','Failed · '),cancelled:words(language,'已取消 · ','Cancelled · '),interrupted:words(language,'运行中断 · ','Interrupted · ')}[turn.status]||'';
    turn.label.textContent=compact?outcome+words(language,'查看过程','View activity'):words(language,'运行过程','Activity');
    turn.count.textContent=turn.rows.length?words(language,`${turn.rows.length} 项`,`${turn.rows.length} ${turn.rows.length===1?'step':'steps'}`):'';
    turn.latest.replaceChildren();
    if(compact)return;
    for(const kind of ['search','calculation','other']){
      const rows=turn.rows.filter(row=>category(row.dataset.tool)===kind),row=rows.at(-1);if(!row)continue;
      const item=node('span','activity-current');item.dataset.category=kind;item.dataset.latestCallId=row.dataset.callId;
      const unfinished=rows.filter(item=>item.querySelector('.stepline')?.classList.contains('working')).length;
      const label=kind==='search'?words(language,'搜索','Search'):kind==='calculation'?words(language,'计算','Calculation'):words(language,'操作','Actions');
      const title=node('span','activity-category',label),status=node('span','activity-current-status');
      const name=row.querySelector('.tname')?.textContent||'',summary=row.querySelector('.tsum')?.textContent||'';
      const query=kind==='search'?(row.researchArgs?.query||row.researchArgs?.url||''):'';
      status.textContent=[query||(kind==='search'?'':name),summary].filter(Boolean).join(' · ');status.title=status.textContent;
      const mark=node('span','activity-mark',unfinished?'':row.dataset.outcome==='failed'?'×':row.dataset.outcome==='cancelled'?'−':'✓');mark.setAttribute('aria-hidden','true');
      item.classList.toggle('working',unfinished>0);item.append(mark,title,status);
      if(unfinished>1)item.append(node('span','activity-pending',words(language,`${unfinished} 项运行中`,`${unfinished} running`)));
      turn.latest.append(item);
    }
  }
  function prepare(container,assistant,event,language){
    const turn=current(container,event,language);ensure(turn,assistant);
    // A following tool call proves this assistant block was an intermediate
    // explanation. The last answer is never moved merely because a run ends.
    if(assistant&&assistant.parentNode===container)turn.history.appendChild(assistant);
    turn.phase='running';turn.status='running';paint(turn);
  }
  function add(container,row,language){
    const turn=current(container,null,language);ensure(turn);turn.history.appendChild(row);
    turn.rows.push(row);owners.set(row,turn);turn.phase='running';paint(turn);return row;
  }
  function refresh(row){const turn=owners.get(row);if(turn)paint(turn);}
  function collapse(turn,phase){
    if(!turn.element)return;
    if(turn.history.contains(document.activeElement))turn.summary.focus({preventScroll:true});
    turn.phase=phase;turn.element.open=false;
    turn.history.querySelectorAll('details[open]').forEach(detail=>{detail.open=false;});paint(turn);
  }
  function answer(container,event,language){
    const turn=current(container,event,language);
    // Collapse once per assistant block, so a user may inspect the process
    // while the rest of the final response streams without it closing again.
    if(turn.phase!=='answering')collapse(turn,'answering');
  }
  function observe(container,event,language){
    if(!['run_status','done','error'].includes(event.type))return;
    const value=state(container),id=event.run_id||event.run?.id;
    // Replays emit run_status before the matching user message.
    if(event.type==='run_status'&&container.classList.contains('replay')&&!value.turns.some(turn=>turn.runId===String(id)))return;
    const turn=current(container,event,language),status=event.type==='error'?'failed':event.run?.status||event.status;
    if(status)turn.status=status;
    if(event.type==='error'||event.type==='done'||(status&&!active(status)))collapse(turn,'complete');else paint(turn);
  }
  function update(container,run,language){
    const value=state(container),turn=run?.id?value.turns.find(item=>item.runId===String(run.id))||value.current:value.current;
    if(!turn)return;
    turn.language=language;
    if(run?.id&&!turn.runId&&!container.classList.contains('replay'))turn.runId=String(run.id);
    if(run?.status){turn.status=run.status;if(!active(run.status)&&turn.phase!=='complete')collapse(turn,'complete');else paint(turn);}
  }
  function replayed(container,run,language){
    const value=state(container);
    for(const turn of value.turns){turn.language=language;if(turn===value.current&&active(run?.status))continue;collapse(turn,'complete');}
  }
  root.PerfumerActivity={begin,prepare,add,refresh,answer,observe,update,replayed};
  root.addEventListener('perfumer:language',event=>{
    const container=document.querySelector('#msgs');if(!container)return;
    for(const turn of state(container).turns){turn.language=event.detail?.language||turn.language;paint(turn);}
  });
})(window);
