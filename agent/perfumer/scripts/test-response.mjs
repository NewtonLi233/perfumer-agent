import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {cleanDuplicateReply,cleanAssistantReply} from '../src/response.mjs';
assert.equal(cleanDuplicateReply('已收到\n</think>\n\n已收到'),'已收到');
assert.equal(cleanDuplicateReply('OK\r\n</think>\r\n\r\nOK'),'OK');
for(const text of ['thinking\n</think>\nanswer','OK','A\n</think>\nA\n</think>\nA',
  '```\nOK\n</think>\nOK\n```','`OK`\n</think>\n`OK`','> OK\n</think>\n> OK','    OK\n</think>\n    OK'])
  assert.equal(cleanDuplicateReply(text),text);
assert.equal(cleanDuplicateReply('OK\n</think>\nOK',true),'OK\n</think>\nOK');
const message={role:'assistant',content:[{type:'text',text:'OK\n</think>\nOK'},{type:'toolCall',id:'1',name:'read',arguments:{path:'a.cif'}}]};
const clean=cleanAssistantReply(message);
assert.equal(message.content[0].text,'OK\n</think>\nOK');
assert.equal(clean.content[0].text,'OK');
assert.equal(clean.content[1],message.content[1]);
const html=fs.readFileSync('web/index.html','utf8');
const eventStart=html.indexOf('let agentEl=null'),eventEnd=html.indexOf('/* ---------- NDJSON stream consume',eventStart);
assert(eventStart>=0&&eventEnd>eventStart,'Find the event handler before the stream consumer, independently of optional demo UI');
const eventCode=html.slice(eventStart,eventEnd);
let shown='';
const scope=vm.createContext({window:{},replyLanguage:'en',addAgent:()=>({querySelector:()=>({classList:{add(){}}})}),
  setAgent:(_element,text)=>{shown=text;},stopStream(){},updateArchiveLabels(){},updateContext(){}});
vm.runInContext(eventCode,scope);
vm.runInContext('handleEvent({type:"llm_delta",text:"OK\\n</think>\\nOK"}); handleEvent({type:"llm_replace",text:"OK"}); handleEvent({type:"llm_delta",text:"\\nDownload"})',scope);
assert.equal(shown,'OK\nDownload');
console.log('PASS exact duplicate cleanup, literal/code protection, immutable transcript handling and intact tool calls.');

if(process.argv.includes('--live')){
  const base='http://127.0.0.1:8261', session='response_validation_'+Date.now();
  const response=await fetch(base+'/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({session,message:'Reply only with OK. Do not call any tools.'})});
  assert.equal(response.status,200);
  const events=(await response.text()).split('\n').filter(s=>s.startsWith('{')).map(s=>JSON.parse(s));
  assert(!events.some(e=>e.type==='error'||e.type==='tool_call'));
  let visible='';
  for(const event of events){ if(event.type==='llm_delta')visible+=event.text; if(event.type==='llm_replace')visible=event.text; }
  assert.equal(visible.trim(),'OK');
  const saved=await(await fetch(base+'/api/sessions/'+session)).json();
  assert.equal(saved.messages.findLast(m=>m.role==='assistant').content.find(c=>c.type==='text').text.trim(),'OK');
  assert.equal(saved.context.context_length,16384);
  assert.equal(saved.context.max_output_tokens,2048);
  assert.equal((await fetch(base+'/api/sessions/'+session,{method:'DELETE'})).status,200);
  console.log(JSON.stringify({visible,replaced:events.some(e=>e.type==='llm_replace'),context:saved.context,session,archived:true}));
  console.log('PASS live response rendering and persisted clean text, with original context/output settings.');
}
