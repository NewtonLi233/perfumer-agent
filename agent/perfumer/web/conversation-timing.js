(function(global){
  'use strict';
  const runs=new Map();
  const active=run=>['queued','running','cancelling'].includes(run?.status);
  const validTime=value=>Number.isFinite(Number(value))&&Number(value)>0?Number(value):null;
  const rows=container=>[...container.querySelectorAll('.conversation-divider')];
  const latest=container=>rows(container).at(-1);
  const words=(language,zh,en)=>language==='zh'?zh:en;
  function duration(run){
    if(!run)return null;
    const start=validTime(run.started_at),end=validTime(run.ended_at);
    const ms=active(run)&&start!==null?Math.max(0,Date.now()-start):
      Number.isFinite(run.elapsed_ms)&&run.elapsed_ms>=0?run.elapsed_ms:
      start!==null&&end!==null?Math.max(0,end-start):null;
    if(ms===null)return null;
    const seconds=Math.floor(ms/1000);
    return `${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}`;
  }
  function paint(row,language){
    const run=runs.get(row.dataset.runId),time=duration(run);
    const statuses={queued:['等待执行','Queued'],running:['正在执行','Running'],cancelling:['正在停止','Stopping'],
      completed:['用时','Worked for'],failed:['执行失败','Failed'],cancelled:['已取消','Cancelled'],interrupted:['运行中断','Interrupted'],budget_stopped:['预算已用完 · 已停止','Budget reached · Stopped']};
    const recorded=run?.status||row.dataset.outcome;
    // A turn the assistant answered is a completed turn. Runs saved by earlier versions were marked failed for any
    // tool error; their steps still show which of them did not succeed.
    const status=recorded==='failed'&&row.dataset.stepFailed&&row.dataset.answered&&!row.dataset.errorEvent?'completed':recorded;
    const label=time===null?words(language,'回复','Response'):
      words(language,...(statuses[status]||statuses.completed))+' '+time;
    const fallback=time===null&&status&&status!=='completed'?words(language,...(statuses[status]||['回复','Response'])):label;
    row.querySelector('.conversation-time').textContent=fallback;
    row.dataset.status=status||'unknown';
    row.setAttribute('aria-label',fallback);
    const end=validTime(run?.ended_at);
    row.title=end?words(language,'结束于 ','Ended at ')+new Date(end).toLocaleString(language==='zh'?'zh-CN':'en-US'):
      time===null?words(language,'此回复没有已记录的运行时间','No recorded duration for this response'):'';
  }
  function bind(container,id){
    if(!id)return null;
    id=String(id);
    let row=rows(container).find(item=>item.dataset.runId===id);
    if(!row){row=latest(container);if(!row||row.dataset.runId)return null;row.dataset.runId=id;}
    return row;
  }
  function add(container,user,event,language){
    const row=document.createElement('div');row.className='conversation-divider';row.setAttribute('role','separator');
    const label=document.createElement('span');label.className='conversation-time';
    const line=document.createElement('span');line.className='conversation-rule';line.setAttribute('aria-hidden','true');
    row.append(label,line);user.after(row);
    if(event?.run_id)row.dataset.runId=String(event.run_id);
    paint(row,language);return row;
  }
  function observe(container,event,language){
    // Replayed runs start before their user event. Keep that status pending until
    // the matching user row exists; never attach it to the previous turn.
    if(event.type!=='run_status'){
      const id=event.run_id||event.run?.id;
      const row=bind(container,id)||(!id?latest(container):null);
      if(row&&event.type==='done')row.dataset.outcome=event.status||event.run?.status||'completed';
      if(row&&event.type==='error'){row.dataset.outcome='failed';row.dataset.errorEvent='true';}
      // Answered: reply text arrived after the turn's last tool call (the appended download links are not a reply).
      if(row&&event.type==='tool_call')delete row.dataset.answered;
      if(row&&event.type==='tool_result'&&(event.isError||event.status==='failed'))row.dataset.stepFailed='true';
      if(row&&['llm_delta','llm_replace'].includes(event.type)&&typeof event.text==='string'
        &&event.text.replace(/^\s*\[[^\]]*\]\(\/api\/sessions\/[^)]*results\.zip\)[\s\S]*$/,'').trim())row.dataset.answered='true';
      if(row)paint(row,language);
    }
  }
  function update(container,run,language){
    if(run?.id){
      runs.set(String(run.id),{...run});
      if(!container.classList.contains('replay'))bind(container,run.id);
    }
    for(const row of rows(container))paint(row,language);
  }
  global.PerfumerConversation={add,observe,update};
})(window);
