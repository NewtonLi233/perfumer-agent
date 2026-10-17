/** Isolated attachment-send HTTP checks; no actual LLM, structure tools or QE. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';

const app=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'perfumer-attachments-test-'));
const requests=[];
let child,base,logs='';
const textOf=value=>typeof value==='string'?value:(value||[]).filter(item=>item.type==='text').map(item=>item.text).join('\n');
const fake=http.createServer(async(req,res)=>{
  try{
    const chunks=[];for await(const part of req)chunks.push(part);
    const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.equal(req.url,'/v1/chat/completions');
    const system=body.messages.filter(item=>['system','developer'].includes(item.role)).map(item=>textOf(item.content)).join('\n');
    const language=system.includes('本轮回答语言：简体中文。')?'zh':'en';
    requests.push({language,user:textOf(body.messages.findLast(item=>item.role==='user')?.content)});
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const frame=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'attachment-test',object:'chat.completion.chunk',created:1,
      model:body.model,choices:[{index:0,delta,finish_reason}]})+'\n\n');
    frame({role:'assistant'});frame({content:language==='zh'?'已接收本轮附件。':'Attachments received for this turn.'});frame({},'stop');
    res.end('data: [DONE]\n\n');
  }catch(error){res.writeHead(500);res.end(JSON.stringify({error:{message:String(error)}}));}
});
async function listen(server){await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));return server.address().port;}
async function api(route,body,expected=200){
  const response=await fetch(base+route,{signal:AbortSignal.timeout(8000),...(body===undefined?{}:{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})});
  const value=await response.json();assert.equal(response.status,expected,JSON.stringify(value));return value;
}
async function upload(session,name,content='FILE_CONTENT_MUST_NOT_BE_INSERTED_IN_PROMPT'){
  const response=await fetch(base+`/api/upload?session=${session}&name=${encodeURIComponent(name)}`,{method:'POST',body:content,
    signal:AbortSignal.timeout(8000)});const value=await response.json();assert.equal(response.status,200,JSON.stringify(value));return value;
}
async function chat(body){
  const response=await fetch(base+'/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
    signal:AbortSignal.timeout(8000)});assert.equal(response.status,200);
  const events=(await response.text()).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
  assert(!events.some(event=>event.type==='error'),JSON.stringify(events));assert.equal(events.at(-1).status,'completed');return events;
}
try{
  const fakePort=await listen(fake),probe=http.createServer(),port=await listen(probe);await new Promise(resolve=>probe.close(resolve));
  base=`http://127.0.0.1:${port}`;
  child=spawn(process.execPath,['src/server.mjs'],{cwd:app,windowsHide:true,stdio:['ignore','pipe','pipe'],
    env:{...process.env,PERFUMER_DATA_DIR:temporary,PERFUMER_HOST:'127.0.0.1',PERFUMER_PORT:String(port)}});
  for(const stream of [child.stdout,child.stderr])stream.on('data',part=>{logs=(logs+part).slice(-16000);});
  let ready=false;
  for(let i=0;i<100;i++){try{await api('/api/meta');ready=true;break;}catch{if(child.exitCode!==null)throw new Error(logs);await delay(50);}}
  assert(ready,logs);
  await api('/api/config',{builtin:false,base_url:`http://127.0.0.1:${fakePort}/v1`,model:'fake-attachments',api_key:'',ui_language:'en'});
  const chinese=await upload('attachment_main','中文结构.cif');
  let saved=await api('/api/sessions/attachment_main');
  assert.equal(saved.title,'New conversation');assert.equal(chinese.filename,'中文结构.cif');assert.equal(saved.events.find(event=>event.type==='upload').filename,'中文结构.cif');assert.equal(requests.length,0);assert.equal(saved.messages.length,0);assert.equal(saved.events.filter(event=>event.type==='upload').length,1);
  assert.equal(saved.events.filter(event=>event.type==='user').length,0);assert(!saved.run);
  console.log('PASS upload only saves file/event; no chat message, run, tool or model request starts.');

  const original='Please explain this attached structure.';
  const events=await chat({session:'attachment_main',message:original,attachments:[chinese.path,chinese.path]});
  const user=events.find(event=>event.type==='user');
  assert.equal(user.text,original);assert.deepEqual(user.attachments,[chinese.path]);assert.equal(user.source,'user');assert.equal(user.language,'en');
  assert.equal(requests.at(-1).language,'en');assert(requests.at(-1).user.startsWith(original+'\n\n'));
  assert.equal(requests.at(-1).user.split(chinese.path).length-1,1);assert(!requests.at(-1).user.includes('FILE_CONTENT_MUST_NOT'));
  saved=await api('/api/sessions/attachment_main');
  assert.equal(saved.events.filter(event=>event.type==='upload').length,1);
  assert.equal(saved.events.filter(event=>event.type==='user').length,1);
  assert.deepEqual(saved.events.find(event=>event.type==='user').attachments,[chinese.path]);
  assert.equal(saved.messages.filter(message=>message.role==='user').length,1);
  assert(textOf(saved.messages.find(message=>message.role==='user').content).includes(chinese.path));
  console.log('PASS explicit send preserves original human text plus attachment metadata and one model prompt.');

  const only=await chat({session:'attachment_main',message:'',attachments:[chinese.path]});
  const onlyUser=only.find(event=>event.type==='user');
  assert.equal(onlyUser.text,'');assert.equal(onlyUser.source,'upload');assert.equal(onlyUser.language,'en');
  assert(requests.at(-1).user.startsWith('Please inspect the files attached to this message.'));
  const english=await upload('attachment_main','config.json');
  const zh=await chat({session:'attachment_main',message:'请检查这个附件。',attachments:[english.path]});
  assert.equal(zh.find(event=>event.type==='language').language,'zh');assert.equal(requests.at(-1).language,'zh');
  const neutral=await upload('attachment_first','English.cif');
  const first=await chat({session:'attachment_first',message:'',attachments:[neutral.path]});
  assert.equal(first.find(event=>event.type==='language').language,'zh','A first attachment-only turn uses the stable no-human-language default, not UI/filename.');
  const plain=await chat({session:'attachment_main',message:'Thanks.'});
  assert.equal(plain.find(event=>event.type==='user').attachments,undefined);
  assert.equal(requests.at(-1).user,'Thanks.');
  console.log('PASS attachment-only sends inherit human language; filenames/UI do not select language; plain chat remains unchanged.');

  const foreign=await upload('attachment_foreign','foreign-only.cif');
  const beforeInvalid=requests.length;
  for(const attachments of [[foreign.path],['../attachment_foreign/uploads/foreign-only.cif'],['uploads/../config.json'],
    [path.join(temporary,'workspaces','attachment_main',chinese.path)],['uploads/not-uploaded.cif'],[42],null,'not-an-array',Array(21).fill(chinese.path)]){
    await api('/api/chat',{session:'attachment_main',message:'Read this.',attachments},400);
  }
  await api('/api/chat',{session:'attachment_main',message:'',attachments:[]},400);
  const missing=await upload('attachment_missing','missing.cif');
  fs.unlinkSync(path.join(temporary,'workspaces','attachment_missing',missing.path));
  assert.equal((await api('/api/chat',{session:'attachment_missing',message:'Read it.',attachments:[missing.path]},400)).code,'ATTACHMENT_UNAVAILABLE');
  const linked=await upload('attachment_link','linked.cif');
  const uploads=path.join(temporary,'workspaces','attachment_link','uploads'),parked=uploads+'_original',outside=path.join(temporary,'outside-upload-directory');
  fs.mkdirSync(outside);fs.writeFileSync(path.join(outside,'linked.cif'),'OUTSIDE_CONTENT');
  assert(path.resolve(uploads).startsWith(path.resolve(temporary)+path.sep));assert(path.resolve(parked).startsWith(path.resolve(temporary)+path.sep));
  fs.renameSync(uploads,parked);fs.symlinkSync(outside,uploads,'junction');
  try{assert.equal((await api('/api/chat',{session:'attachment_link',message:'Read it.',attachments:[linked.path]},400)).code,'ATTACHMENT_UNAVAILABLE');}
  finally{fs.unlinkSync(uploads);fs.renameSync(parked,uploads);}
  assert.equal(requests.length,beforeInvalid,'Invalid attachments never start model inference.');
  console.log('PASS foreign, traversal, absolute, unrecorded, malformed, excessive, missing and junction-escaped attachments are rejected before a run.');
  console.log('PASS all isolated attachment-send HTTP checks.');
}catch(error){console.error(error.stack||error);if(logs)console.error(logs);process.exitCode=1;}
finally{
  if(child&&child.exitCode===null){child.kill();await Promise.race([new Promise(resolve=>child.once('exit',resolve)),delay(5000)]);}
  fake.closeAllConnections();await new Promise(resolve=>fake.close(resolve));
  assert.equal(path.dirname(path.resolve(temporary)),path.resolve(os.tmpdir()));assert(path.basename(temporary).startsWith('perfumer-attachments-test-'));
  if(!child||child.exitCode!==null||child.signalCode!==null)fs.rmSync(temporary,{recursive:true,force:true});
}
