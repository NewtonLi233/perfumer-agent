import assert from 'node:assert/strict';
import {test} from 'node:test';
import '../web/history-replay.js';
const {compact}=globalThis.PerfumerHistoryReplay;

test('17k saved deltas render once while retaining exact text and the last cursor',()=>{
  const events=Array.from({length:17461},(_,i)=>Object.freeze({type:'llm_delta',run_id:'run',seq:i+1,text:i%2?'中':'a'}));
  Object.freeze(events);const result=compact(events);
  assert.equal(result.length,1);assert.equal(result[0].text,events.map(event=>event.text).join(''));assert.equal(result[0].seq,17461);assert.equal(events[0].text,'a');
});

test('replace overwrites preceding text and keeps following delta streaming semantics',()=>{
  const input=[{type:'llm_delta',text:'wrong',seq:1},{type:'llm_delta',text:' answer',seq:2},
    {type:'llm_replace',text:'intermediate',seq:3},{type:'llm_replace',text:'correct',seq:4},
    {type:'llm_delta',text:' suffix',seq:5},{type:'llm_delta',text:'!',seq:6}];
  const output=compact(input);assert.deepEqual(output.map(event=>event.type),['llm_delta','llm_replace','llm_delta']);
  const replay=events=>events.reduce((text,event)=>event.type==='llm_replace'?event.text:text+event.text,'');
  assert.equal(replay(output),replay(input));assert.equal(replay(output),'correct suffix!');assert.equal(output.at(-1).seq,6);
  assert.deepEqual(compact([{type:'llm_replace',text:'discard',seq:1},{type:'llm_replace',text:'',seq:2}]),[{type:'llm_replace',text:'',seq:2}]);
});

test('every non-text event remains an ordered boundary and is never mutated',()=>{
  const boundaries=['user','tool_call','tool_result','error','done','status','context','language','run_status','session_title','upload'];
  for(const type of boundaries){const middle=Object.freeze({type,seq:2});const input=[{type:'llm_delta',text:'before',seq:1},middle,{type:'llm_delta',text:'after',seq:3}];const output=compact(input);assert.deepEqual(output,input,type);assert.equal(output[1],middle);}
  for(const key of ['run_id','message_id','response_id','answer_id','turn_id','language']){
    const input=[{type:'llm_delta',text:'one',[key]:'a'},{type:'llm_delta',text:'two',[key]:'b'}];assert.equal(compact(input).length,2,key);
  }
});

test('duplicate and backward sequences are discarded before concatenation including user duplicates',()=>{
  const events=[{type:'user',text:'question',seq:4},{type:'llm_delta',text:'A',seq:5},
    {type:'llm_delta',text:'DUPLICATE',seq:5},{type:'user',text:'duplicate question',seq:4},
    {type:'llm_delta',text:'B',seq:7},{type:'llm_replace',text:'STALE',seq:6},{type:'done',seq:8}];
  assert.deepEqual(compact(events),[events[0],{type:'llm_delta',text:'AB',seq:7},events.at(-1)]);
  assert.deepEqual(compact(events,7),[events.at(-1)]);
});

test('legacy unnumbered events remain visible around numbered chunks and empty deltas advance the cursor',()=>{
  const events=[{type:'llm_delta',text:'legacy'}, {type:'llm_delta',text:' A',seq:8},
    {type:'llm_delta',text:' tail'},{type:'status',text:'boundary'}, {type:'llm_delta',text:'stale',seq:7},
    {type:'llm_delta',text:'B'},{type:'llm_delta',text:'',seq:9}];
  assert.deepEqual(compact(events,7),[{type:'llm_delta',text:'legacy A tail',seq:8},events[3],{type:'llm_delta',text:'B',seq:9}]);
  assert.deepEqual(compact([{type:'llm_delta',text:'',seq:10}]),[{type:'llm_delta',text:'',seq:10}]);
});

test('malformed historical entries remain bounded and do not join separate answers',()=>{
  const events=[{type:'llm_delta',text:'A',seq:1},null,{type:'llm_delta',text:'B',seq:2},{type:'llm_delta',text:{bad:true},seq:3}];
  assert.deepEqual(compact(events),events);
});
