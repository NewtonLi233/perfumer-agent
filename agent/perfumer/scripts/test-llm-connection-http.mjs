import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const data=fs.mkdtempSync(path.join(os.tmpdir(),'perfumer-provider-http-'));
const configFile=path.join(data,'config.json');
let calls=0,metadataCalls=0,child;const sockets=new Set();
const mock=http.createServer(async(req,res)=>{
  if(req.method==='GET'){
    metadataCalls++;
    res.setHeader('content-type','application/json');
    const id=decodeURIComponent(req.url.split('/').at(-1));
    res.end(JSON.stringify({id,max_model_len:id==='small-model'?32768:65536}));return;
  }
  calls++;let raw='';for await(const chunk of req)raw+=chunk;
  const body=JSON.parse(raw);assert.equal(body.messages.length,1);assert.equal(body.tools,undefined);
  res.setHeader('content-type','application/json');
  if(body.model==='bad-model'){res.writeHead(401);res.end(JSON.stringify({error:{message:'echo secret-http-test'}}));return;}
  if(req.url==='/v1/messages'){
    assert.equal(req.headers['x-api-key'],'temporary-test-key');
    res.end(JSON.stringify({type:'message',role:'assistant',content:[{type:'text',text:'OK'}]}));
  }else{
    assert.equal(req.headers.authorization,'Bearer secret-http-test');
    res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'OK'}}]}));
  }
});
mock.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});
try{
  mock.listen(0,'127.0.0.1');await once(mock,'listening');const endpoint='http://127.0.0.1:'+mock.address().port;
  fs.writeFileSync(configFile,JSON.stringify({builtin:true,base_url:endpoint+'/v1',model:'previous',api_key:'secret-http-test',context_length:49152}));
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.toUpperCase().startsWith('PERFUMER_')));
  child=fork(path.join(root,'src','server.mjs'),[],{cwd:root,windowsHide:true,stdio:['ignore','ignore','pipe','ipc'],
    env:{...env,PERFUMER_DESKTOP:'1',PERFUMER_DESKTOP_TOKEN:'http-unit-token',PERFUMER_DATA_DIR:data,PERFUMER_HOST:'127.0.0.1',PERFUMER_PORT:'0',
      PERFUMER_PYTHON:path.join(data,'intentionally-unavailable-python.exe')}});
  let errors='';child.stderr.on('data',chunk=>{errors=(errors+chunk).slice(-2000);});
  const ready=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('Isolated test server did not become ready.')),15000);
    child.once('exit',()=>{clearTimeout(timer);reject(Error('Isolated test server exited: '+errors));});
    child.on('message',message=>{if(message.type==='ready'){clearTimeout(timer);resolve(message);}});
  });
  const base='http://127.0.0.1:'+ready.port;
  const request=async(route,body)=>{
    const r=await fetch(base+route,{method:body?'POST':'GET',headers:{'x-perfumer-desktop-token':'http-unit-token',...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
    return {status:r.status,data:await r.json()};
  };
  let r=await request('/api/config');assert.equal(r.data.builtin,false);assert.equal(r.data.builtin_supported,false);
  assert.equal(r.data.builtin_available,false);assert.equal(r.data.base_url,'');assert.equal(r.data.api_key_set,false);assert.equal(calls,0);
  assert.equal(r.data.context_mode,'manual');assert.equal(r.data.context_length,49152);
  assert.equal((await request('/api/runtime')).data.available,false);assert.equal(calls,0);
  assert.equal((await request('/api/config',{builtin:true})).status,400);
  assert.equal((await request('/api/connection/test',{builtin:true})).status,400);assert.equal(calls,0);
  console.log('PASS desktop legacy builtin profiles and crafted builtin save/test never access a model');
  const saved={builtin:false,provider:'openai',base_url:endpoint+'/v1',model:'mock-model',api_key:'secret-http-test',max_tokens_field:'max_completion_tokens',ui_language:'en'};
  assert.equal((await request('/api/config',saved)).status,200);const before=fs.readFileSync(configFile,'utf8');
  r=await request('/api/connection/test',{provider:'openai',base_url:endpoint+'/v1',model:'mock-model',api_key:''});
  assert.equal(r.status,200);assert.equal(r.data.ok,true);assert.equal(calls,1);assert.equal(fs.readFileSync(configFile,'utf8'),before);
  r=await request('/api/config');assert.equal(r.data.provider,'openai');assert.equal(r.data.api_key,'');assert.equal(r.data.api_key_set,true);
  assert.ok(!JSON.stringify(r.data).includes('secret-http-test'));
  console.log('PASS connection test uses saved same-destination credentials without saving or returning secrets');
  r=await request('/api/connection/test',{provider:'anthropic',base_url:endpoint,model:'mock-model',api_key:''});
  assert.equal(r.status,400);assert.equal(calls,1);
  r=await request('/api/connection/test',{provider:'anthropic',base_url:endpoint,model:'mock-model',api_key:'temporary-test-key'});
  assert.equal(r.status,200);assert.equal(calls,2);assert.equal(fs.readFileSync(configFile,'utf8'),before);
  console.log('PASS current form credentials use native Claude without leaking a stored provider key');
  r=await request('/api/connection/test',{provider:'openai',base_url:endpoint+'/v1',model:'bad-model',api_key:''});
  assert.equal(r.status,502);assert.match(r.data.error,/Authentication/);assert.ok(!JSON.stringify(r.data).includes('secret-http-test'));
  console.log('PASS upstream errors are useful and redact echoed credentials');
  const preview=await request('/api/connection/context',{context_mode:'auto',provider:'openai',base_url:endpoint+'/v1',model:'mock-model'});
  assert.equal(preview.status,200);assert.equal(preview.data.context.effective_context_length,65536);
  assert.equal(preview.data.context.source,'api');assert.equal(fs.readFileSync(configFile,'utf8'),before);
  r=await request('/api/config',{context_mode:'auto'});assert.equal(r.status,200);assert.equal(r.data.context_length,65536);
  r=await request('/api/config',{model:'small-model'});assert.equal(r.status,200);assert.equal(r.data.context_length,32768);
  assert.equal(r.data.context.max_output_tokens,8192);
  assert.equal(r.data.context.input_budget,32768-8192-4096);
  r=await request('/api/config',{context_mode:'manual',context_length:98304});assert.equal(r.status,200);assert.equal(r.data.context_length,98304);
  assert.equal(r.data.context.effective_context_length,32768);assert.equal(r.data.context.clamped,true);
  r=await request('/api/config',{model:'mock-model'});assert.equal(r.status,200);assert.equal(r.data.context_length,98304);
  assert.equal(r.data.context.effective_context_length,65536);
  const metadataBefore=metadataCalls;await request('/api/config',{band_smoothing:false});assert.equal(metadataCalls,metadataBefore);
  assert.equal((await request('/api/config',{context_mode:'guess'})).status,400);
  console.log('PASS metadata preview does not save, Auto applies detected capacities on save/model switch, legacy/manual budgets survive and presentation changes stay offline');
  const priorCalls=calls;
  const ranks=[Array.from({length:12},(_,i)=>i+1)];
  for(const fields of [{convention:'invalid'},
    {convention:'vb',requested_band_indices:[[1,2,3]]},
    {convention:'vb',requested_band_indices:[ranks[0],ranks[0]],n_spin:2},
    {convention:'vb',requested_band_indices:[[1,2,3,4,5,6,7,8,9,10,11,13]]}]){
    const rejected=await request('/api/demo',{session:'invalid-v2-demo',example:'Si',...fields});
    assert.equal(rejected.status,400);assert.equal(rejected.data.code,'BAND_V2_INPUT_INVALID');
  }
  assert.equal(calls,priorCalls);
  assert.equal(fs.existsSync(path.join(data,'workspaces','invalid-v2-demo')),false);
  console.log('PASS malformed explicit v2 demo settings are rejected before relaxation, model requests or workspace creation');
  for(const [i,fields] of [{},{convention:'vb'},{requested_band_indices:ranks}].entries()){
    const response=await fetch(base+'/api/demo',{method:'POST',headers:{'x-perfumer-desktop-token':'http-unit-token','content-type':'application/json'},
      body:JSON.stringify({session:'auto-v2-demo-'+i,example:'Si',...fields})});
    assert.equal(response.status,200);assert.match(response.headers.get('content-type'),/application\/x-ndjson/);
    const events=await response.text();assert.ok(events.includes('"type":"error"'));
    assert.ok(!events.includes('BAND_V2_INPUT_REQUIRED'));
  }
  assert.equal(calls,priorCalls);
  console.log('PASS omitted or partial advanced band selectors reach scientific preflight; isolated unavailable Python prevents any QE job');
  r=await request('/api/config',{provider:'intern',base_url:endpoint+'/v1',model:'Sage-A1.5',api_key:'secret-http-test',max_tokens_field:'max_tokens',context_mode:'auto'});
  assert.equal(r.status,200);r=await request('/api/config');assert.equal(r.data.provider,'intern');assert.equal(r.data.api_key,'');
  r=await request('/api/connection/test',{provider:'intern',base_url:endpoint+'/v1',model:'Sage-A1.5',api_key:''});
  assert.equal(r.status,200);assert.equal(r.data.provider,'intern');assert.equal(r.data.model,'Sage-A1.5');
  console.log('PASS Sage provider persists, discovers deployment capacity and tests with saved same-destination credentials');
}finally{
  if(child&&child.exitCode===null){child.send({type:'shutdown'});await Promise.race([once(child,'exit'),new Promise(resolve=>setTimeout(resolve,5000).unref())]);if(child.exitCode===null)child.kill();}
  for(const socket of sockets)socket.destroy();await new Promise(resolve=>mock.close(resolve));
  const resolved=path.resolve(data);assert.ok(resolved.startsWith(path.resolve(os.tmpdir())+path.sep)&&path.basename(resolved).startsWith('perfumer-provider-http-'));
  fs.rmSync(resolved,{recursive:true,force:true});
}
console.log('HTTP provider tests passed using an isolated profile and ephemeral mock server only.');
