/** Isolated HTTP + fake Ollama: no main config, shared runtime or real inference. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {BUILTIN_BASE_MODEL,builtinModelName} from '../src/model-runtime.mjs';
const app=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'perfumer-context-http-'));
const aliases=new Map([[BUILTIN_BASE_MODEL,16384]]), calls=[];
let allocated=null,clamp=false,child,logs='',base;
const mock=http.createServer(async(req,res)=>{
  try {
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const text=Buffer.concat(chunks).toString(),body=text?JSON.parse(text):{};
    calls.push({url:req.url,body});
    const json=(data,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(data));};
    if(req.url==='/api/show')return aliases.has(body.model)?json({parameters:'num_ctx '+aliases.get(body.model),
      details:{parent_model:BUILTIN_BASE_MODEL},model_info:{'general.architecture':'qwen35','qwen35.context_length':262144}})
      :json({error:'model missing'},404);
    if(req.url==='/api/create'){
      assert(!aliases.has(body.model));assert.equal(body.from,BUILTIN_BASE_MODEL);
      aliases.set(body.model,body.parameters.num_ctx===65536?16384:body.parameters.num_ctx);return json({status:'success'});
    }
    if(req.url==='/api/ps')return json({models:allocated?[{model:allocated,context_length:clamp?16384:aliases.get(allocated),size:30,size_vram:6}]:[]});
    if(req.url==='/api/generate'){allocated=body.model;assert.equal(body.prompt,'');return json({done:true});}
    if(req.url==='/v1/models')return json({data:[{id:BUILTIN_BASE_MODEL}]});
    assert.equal(req.url,'/v1/chat/completions');assert.equal(body.model,builtinModelName(258048));
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    for(const [delta,finish] of [[{role:'assistant'},null],[{content:'Context verified.'},null],[{},'stop']])res.write('data: '+JSON.stringify({
      id:'mock-context',object:'chat.completion.chunk',model:body.model,choices:[{index:0,delta,finish_reason:finish}]})+'\n\n');
    res.end('data: [DONE]\n\n');
  } catch(error){res.writeHead(500);res.end(JSON.stringify({error:String(error)}));}
});
const listen=async server=>{await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));return server.address().port;};
const api=async(route,body,expected=200)=>{
  const r=await fetch(base+route,{signal:AbortSignal.timeout(15000),...(body===undefined?{}:{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})});
  const text=await r.text();assert.equal(r.status,expected,text);return JSON.parse(text);
};
const chat=async session=>{
  const r=await fetch(base+'/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({session,message:'Please reply briefly without using tools.'}),signal:AbortSignal.timeout(15000)});
  assert(r.ok);return(await r.text()).trim().split('\n').map(line=>JSON.parse(line));
};
try{
  const mockPort=await listen(mock),probe=http.createServer(),port=await listen(probe);
  await new Promise(resolve=>probe.close(resolve));base='http://127.0.0.1:'+port;
  const bootstrap=path.join(temporary,'redirect-runtime.mjs');
  fs.writeFileSync(bootstrap,`import {setLocalModelFetchFactoryForTests} from ${JSON.stringify(pathToFileURL(path.join(app,'src/local-model-transport.mjs')).href)};const original=globalThis.fetch;globalThis.fetch=(url,options)=>original(String(url).replace('http://127.0.0.1:8262','http://127.0.0.1:${mockPort}'),options);setLocalModelFetchFactoryForTests(()=>globalThis.fetch);`);
  child=spawn(process.execPath,['--import',pathToFileURL(bootstrap).href,'src/server.mjs'],{cwd:app,windowsHide:true,
    env:{...process.env,PERFUMER_DATA_DIR:temporary,PERFUMER_PORT:String(port),PERFUMER_HOST:'127.0.0.1'},stdio:['ignore','pipe','pipe']});
  for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>logs=(logs+chunk).slice(-16000));
  let ready=false;for(let i=0;i<100;i++){if(child.exitCode!==null)throw new Error(logs);
    try{await api('/api/meta');ready=true;break;}catch{await delay(100);}}
  assert(ready,logs);
  for(const context_length of [258048,262144,258048]){
    await api('/api/config',{context_length});
    const current=await api('/api/config');assert.equal(current.context_length,context_length);
    assert.equal(current.model,builtinModelName(context_length));
  }
  assert.equal(calls.filter(call=>call.url==='/api/create').length,2);
  assert.equal(calls.filter(call=>call.url==='/api/generate').length,0,'Saving must not allocate memory');
  await api('/api/config',{context_length:65536},500);
  assert.equal((await api('/api/config')).context_length,258048,'Failed verification must preserve saved capacity');
  await api('/api/config',{context_length:262145},400);
  const events=await chat('context_success');
  assert(!events.some(event=>event.type==='error'),JSON.stringify(events));
  assert.equal(events.find(event=>event.type==='runtime')?.allocated_context_length,258048);
  assert.equal(events.find(event=>event.type==='context')?.context_length,258048);
  assert.equal(calls.filter(call=>call.url==='/v1/chat/completions').length,1);
  clamp=true;
  const failure=await chat('context_clamped');
  assert.match(failure.find(event=>event.type==='error')?.raw_message||'',/No smaller context was substituted/);
  assert.equal(calls.filter(call=>call.url==='/v1/chat/completions').length,1,'Allocation mismatch must stop before inference');
  assert(!calls.some(call=>call.url==='/api/pull'));
  const out=path.join(process.env.PERFUMER_REPAIR_TEST_ROOT||path.join(os.tmpdir(),'perfumer-validation'),'context-252k');fs.mkdirSync(out,{recursive:true});
  fs.writeFileSync(path.join(out,'http-report.json'),JSON.stringify({passed:true,scope:'isolated fake Ollama',
    saved_capacities:[258048,262144],runtime_event:events.find(event=>event.type==='runtime'),
    failure:failure.find(event=>event.type==='error'),config_unchanged_on_failure:true,no_pull:true},null,2));
  console.log('PASS 252K/256K HTTP save, exact alias routing, deferred allocation, actual capacity event, mismatch rollback and no-inference-on-clamp.');
}finally{
  if(child&&child.exitCode===null){child.kill();await Promise.race([new Promise(resolve=>child.once('exit',resolve)),delay(5000)]);}
  mock.closeAllConnections();await new Promise(resolve=>mock.close(resolve));
  assert.equal(path.dirname(path.resolve(temporary)),path.resolve(os.tmpdir()));
  assert(path.basename(temporary).startsWith('perfumer-context-http-'));fs.rmSync(temporary,{recursive:true,force:true});
}
