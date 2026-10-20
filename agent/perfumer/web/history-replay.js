/* Render saved assistant text once per consecutive segment. Live events are untouched. */
(function(root){
  const textEvent=event=>event&&['llm_delta','llm_replace'].includes(event.type)&&typeof event.text==='string';
  const sameAnswer=(left,right)=>['run_id','message_id','response_id','answer_id','turn_id','language'].every(key=>left[key]===right[key])&&left.run?.id===right.run?.id;
  function compact(events,after=0){
    const output=[];let cursor=after,pending=null,chunks=[];
    const flush=()=>{if(pending){output.push({...pending,text:chunks.join('')});pending=null;chunks=[];}};
    for(const event of events){
      // Match handleEvent's cursor before merging, so a duplicate chunk cannot
      // become part of a later, otherwise valid combined event.
      if(Number.isSafeInteger(event?.seq)){
        if(event.seq<=cursor)continue;
        cursor=event.seq;
      }
      if(!textEvent(event)){flush();output.push(event);continue;}
      // Keep append/replace transitions: the last event type also controls the
      // restored streaming indicator for an unfinished answer.
      if(pending&&(pending.type!==event.type||!sameAnswer(pending,event)))flush();
      if(!pending)pending={...event};
      else if(Number.isSafeInteger(event.seq))pending.seq=event.seq;
      if(event.type==='llm_replace'){
        pending.type='llm_replace';chunks=[];
      }
      chunks.push(event.text);
    }
    flush();return output;
  }
  root.PerfumerHistoryReplay={compact};
  if(typeof module==='object')module.exports=root.PerfumerHistoryReplay;
})(typeof window==='object'?window:globalThis);
