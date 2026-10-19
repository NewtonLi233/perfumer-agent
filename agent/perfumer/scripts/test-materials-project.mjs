import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {EventEmitter} from 'node:events';
import {Readable} from 'node:stream';
import {spawn} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'perfumer-mp-test-'));
process.env.PERFUMER_DATA_DIR=temp;
const {materialsProjectConfig,requestMaterialsProject,searchMaterialsProject,convertMaterialsProjectStructure,importMaterialsProjectStructure,createMaterialsProjectTools}=await import('../src/materials-project.mjs');
const key='FAKE_TEST_KEY_NEVER_REAL',config={materials_project_enabled:true,materials_project_api_key:key};
const doc={material_id:'mp-149',formula_pretty:'Si',nsites:2,symmetry:{symbol:'Fd-3m',number:227},structure:{lattice:{matrix:[[0,2.715,2.715],[2.715,0,2.715],[2.715,2.715,0]]},sites:[{abc:[0,0,0],species:[{element:'Si',occu:1}]},{abc:[.25,.25,.25],species:[{element:'Si',occu:1}]}]}};
function transport(handler){return(url,options,callback)=>{const req=new EventEmitter();req.destroy=()=>{};req.end=()=>queueMicrotask(()=>{if(options.signal.aborted){req.emit('error',options.signal.reason);return;}const value=handler(url,options);if(value.hang){options.signal.addEventListener('abort',()=>req.emit('error',options.signal.reason),{once:true});return;}const res=Readable.from([Buffer.from(value.text??JSON.stringify(value.payload??{data:[doc],meta:{total_doc:1}}))]);res.statusCode=value.status||200;res.headers={'content-type':'application/json',...value.headers};callback(res);});return req;};}
const requestData=(params,options)=>requestMaterialsProject(params,{...options,request:transport(()=>({}))});

test('MP config preserves blank keys, requires explicit removal and strictly validates flags',()=>{
  assert.deepEqual(materialsProjectConfig({materials_project_api_key:''},config),config);
  assert.equal(materialsProjectConfig({materials_project_api_key_clear:true},config).materials_project_api_key,'');
  for(const bad of [null,5,{},'x\ny','a'.repeat(513)])assert.throws(()=>materialsProjectConfig({materials_project_api_key:bad},config),{code:'MP_INVALID_KEY'});
  assert.throws(()=>materialsProjectConfig({materials_project_enabled:'true'},config));
  assert.throws(()=>materialsProjectConfig({materials_project_api_key_clear:'true'},config));
});
test('MP is independent of Google/Web toggles and explicit offline requests remove both tools',async()=>{
  assert.equal(createMaterialsProjectTools({config,session:'mp',message:'Search Materials Project for Si'}).length,2);
  assert.equal(createMaterialsProjectTools({config:{web_search_enabled:true,web_fetch_enabled:true},session:'mp',message:'Search Materials Project'}).length,0);
  for(const message of ['请离线查询 Si','不要联网','Only use the local library, without internet','Stay offline','仅用内置库查询 mp-149'])assert.equal(createMaterialsProjectTools({config,session:'mp',message}).length,0,message);
  const tools=createMaterialsProjectTools({config,session:'mp',message:'Search MP for Si'});
  assert(!JSON.stringify(tools).includes(key));
  assert.deepEqual(Object.keys(tools[0].parameters.properties),['query','limit','offset']);
  const {createPerfumerAgent}=await import('../src/agent.mjs');
  const agent=createPerfumerAgent({...config,provider:'custom',base_url:'http://127.0.0.1:9/v1',model:'mp-test',api_key:'LLM_FAKE',context_length:131072,max_output_tokens:8192},'mp_prompt',[],{},'en',()=>{},{currentMessage:'Search Materials Project for Si'});
  assert(!JSON.stringify(agent.state).includes(key));assert(agent.state.tools.some(item=>item.name==='search_materials_project'));
  const {localizedToolSummary}=await import('../src/language.mjs');
  assert.match(localizedToolSummary('search_materials_project',{results:[doc]},'en'),/1 structures/);
  assert.match(localizedToolSummary('import_materials_project_structure',{material_id:'mp-149'},'zh'),/mp-149/);
});
test('official MP HTTPS GET contract uses header authentication, limited fields and bounded pagination',async()=>{
  let seen=0;
  const result=await searchMaterialsProject({query:'SiO2',limit:2,offset:4},{config,requestData:(params,options)=>requestMaterialsProject(params,{...options,request:transport((url,options)=>{
    seen++;assert.equal(url.origin,'https://api.materialsproject.org');assert.equal(url.pathname,'/materials/summary/');assert.equal(url.searchParams.get('formula'),'SiO2');assert.equal(url.searchParams.get('_limit'),'2');assert.equal(url.searchParams.get('_skip'),'4');assert.equal(url.searchParams.get('_fields'),'material_id,formula_pretty,nsites,symmetry');assert.equal(options.method,'GET');assert.equal(options.headers['X-API-KEY'],key);assert(!url.href.includes(key));return {};})})});
  assert.equal(seen,1);assert.equal(result.results[0].source_url,'https://materialsproject.org/materials/mp-149');assert(!JSON.stringify(result).includes(key));assert(!('band_gap' in result.results[0]));
  for(const query of ['uploads/private.cif','C:/secret','Si;fetch(secret)','https://example.org','mp-149,mp-13','Ignore','Si0'])await assert.rejects(searchMaterialsProject({query},{config,requestData}),{code:'MP_INVALID_QUERY'});
  for(const params of [{limit:21},{offset:181},{limit:0},{offset:-1}])await assert.rejects(searchMaterialsProject({query:'Si',...params},{config,requestData}),{code:'MP_INVALID_PAGE'});
});
test('MP does not follow redirects, echo provider errors/keys, or retry auth/rate/HTTP failures',async()=>{
  for(const [status,code]of [[302,'MP_HTTP'],[401,'MP_AUTH'],[403,'MP_AUTH'],[429,'MP_RATE_LIMIT'],[500,'MP_HTTP']]){
    let calls=0;await assert.rejects(requestMaterialsProject({material_ids:'mp-149'},{apiKey:key,request:transport(()=>{calls++;return {status,text:key,headers:{location:'https://evil.invalid/?key='+key}};})}),error=>error.code===code&&!error.message.includes(key));assert.equal(calls,1);
  }
  await assert.rejects(requestMaterialsProject({},{}),{code:'MP_KEY_REQUIRED'});
  await assert.rejects(requestMaterialsProject({},{apiKey:key,request:transport(()=>({text:'invalid '+key}))}),{code:'MP_RESPONSE'});
  await assert.rejects(requestMaterialsProject({},{apiKey:key,maxBytes:20,request:transport(()=>({text:'a'.repeat(21)}))}),{code:'MP_SIZE'});
  await assert.rejects(requestMaterialsProject({},{apiKey:key,timeoutMs:10,request:transport(()=>({hang:true}))}),{code:'MP_TIMEOUT'});
  const ctl=new AbortController(),pending=requestMaterialsProject({},{apiKey:key,signal:ctl.signal,request:transport(()=>({hang:true}))});setTimeout(()=>ctl.abort(),10);await assert.rejects(pending,{code:'MP_ABORTED'});
});
test('MP structure conversion rejects wrong IDs, disorder, singular cells and private query payloads',async()=>{
  const structure=convertMaterialsProjectStructure(doc);assert.equal(structure.sites.length,2);assert.equal(structure.name,'Si');
  for(const update of [{lattice:{matrix:[[0,0,0],[0,0,0],[0,0,0]]}},{sites:[{abc:[0,0,0],species:[{element:'Si',occu:.5}]}]},{sites:[{abc:[0,0,0],species:[{element:'Wrong',occu:1}]}]}])assert.throws(()=>convertMaterialsProjectStructure({...doc,structure:{...doc.structure,...update}}),{code:'MP_STRUCTURE'});
  await assert.rejects(importMaterialsProjectStructure('mp-13',{config,session:'mp_mismatch',requestData}),{code:'MP_NOT_FOUND'});
  for(const inspection of [{error:'failed'},{isError:true},{status:'failed'},{n_atoms:0}])await assert.rejects(importMaterialsProjectStructure('mp-149',{config,session:'mp_failed_parse',requestData,inspect:async()=>inspection}),{code:'MP_PARSE'});
});
test('repeated MP lookup results remain stable for the existing no-progress guard',async()=>{
  const {createToolLoopGuard}=await import('../src/tool-loop-guard.mjs');
  const tool=createMaterialsProjectTools({config,session:'mp_loop',search:async()=>({source:'Materials Project',results:[],retrieved_at:new Date().toISOString()})})[0],guard=createToolLoopGuard();
  for(let i=0;i<3;i++){const result=await tool.execute('call-'+i,{query:'Si'});guard.afterToolCall({toolCall:{name:tool.name},args:{query:'Si'},result,isError:false});}
  assert.equal(guard.failure.code,'TOOL_LOOP_GUARD');
});
test('chosen MP structure is stored only in its conversation and passes the real scientific parser',async()=>{
  const python=process.env.PERFUMER_PYTHON||path.resolve(root,'../../desktop/stage/runtime/python/python.exe');
  assert(fs.existsSync(python),'Run with PERFUMER_PYTHON pointing to the scientific Python runtime');
  // worker-runner resolved its executable at import; release tests provide the same runtime.
  let parsed=false;
  const result=await importMaterialsProjectStructure('mp-149',{config,session:'mp_selected',requestData,inspect:async(session,tool,params)=>{
    assert.equal(session,'mp_selected');assert.equal(tool,'inspect_structure');
    const {runTool}=await import('../src/tools.mjs');
    // Delegate to the actual configured parser; no model inference is needed.
    const value=await runTool(session,tool,params);parsed=true;return value;
  }});
  assert(parsed);assert.equal(result.inspection.formula,'Si2');assert.equal(result.inspection.n_atoms,2);
  const saved=fs.readFileSync(path.join(temp,'workspaces/mp_selected',result.structure_path),'utf8');
  assert.deepEqual(JSON.parse(saved).lattice,doc.structure.lattice.matrix);assert(!saved.includes(key));assert.equal(result.source,'Materials Project');assert.equal(result.material_id,'mp-149');assert(!JSON.stringify(result).includes(key));
  assert(fs.existsSync(path.join(temp,'workspaces/mp_selected',result.structure_path+'.source.json')));
});
test('real server MP routes keep keys private, save offline, test explicitly and preserve/clear credentials',async()=>{
  const requests=[];let upstreamStatus=200;
  const upstream=http.createServer((req,res)=>{requests.push({path:req.url,method:req.method,keyPresent:req.headers['x-api-key']===key});res.writeHead(upstreamStatus,{'content-type':'application/json'});res.end(upstreamStatus===200?JSON.stringify({data:[doc],meta:{total_doc:1}}):key);});
  await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
  const seed={builtin:false,provider:'custom',base_url:'http://127.0.0.1:9/v1',model:'mp-test',context_mode:'manual',context_length:131072,max_output_tokens:8192,ui_language:'en'};
  const data=path.join(temp,'http');fs.mkdirSync(data);fs.writeFileSync(path.join(data,'config.json'),JSON.stringify(seed));
  const portServer=http.createServer();await new Promise(resolve=>portServer.listen(0,'127.0.0.1',resolve));const port=portServer.address().port;await new Promise(resolve=>portServer.close(resolve));
  const bootstrap=path.join(temp,'mp-http-contract.mjs');fs.writeFileSync(bootstrap,`import https from 'node:https';import http from 'node:http';https.request=(url,options,callback)=>{if(url.origin!=='https://api.materialsproject.org')throw Error('Unexpected host');return http.request(new URL(url.pathname+url.search,'http://127.0.0.1:${upstream.address().port}'),options,callback);};`);
  const child=spawn(process.execPath,['--import',pathToFileURL(bootstrap).href,'src/server.mjs'],{cwd:root,windowsHide:true,env:{...process.env,PERFUMER_DATA_DIR:data,PERFUMER_PORT:String(port),PERFUMER_DESKTOP:'1'}});let logs='';child.stdout.on('data',x=>logs+=x);child.stderr.on('data',x=>logs+=x);
  const call=async(route,body,status=200)=>{const response=await fetch('http://127.0.0.1:'+port+route,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const value=await response.json();assert.equal(response.status,status,JSON.stringify(value));assert(!JSON.stringify(value).includes(key));return value;};
  try{
    for(let i=0;i<100;i++){try{await call('/api/sessions');break;}catch{if(child.exitCode!==null)throw Error(logs);await new Promise(r=>setTimeout(r,50));}}
    const initial=await call('/api/config');assert.equal(initial.materials_project_api_key,'');assert.equal(initial.materials_project_enabled,false);
    await call('/api/config',{materials_project_enabled:true,materials_project_api_key:key});assert.equal(requests.length,0);
    const saved=await call('/api/config');assert.equal(saved.materials_project_api_key,'');assert.equal(saved.materials_project_api_key_set,true);assert.equal(saved.materials_project_enabled,true);
    await call('/api/config',{materials_project_api_key:''});assert.equal(JSON.parse(fs.readFileSync(path.join(data,'config.json'))).materials_project_api_key,key);
    const tested=await call('/api/materials-project/test',{});assert.equal(tested.ok,true);assert.equal(requests.length,1);assert(requests[0].keyPresent);assert.match(requests[0].path,/material_ids=mp-149/);
    upstreamStatus=401;const rejected=await call('/api/materials-project/test',{},400);assert.equal(rejected.code,'MP_AUTH');assert.equal(requests.length,2);
    await call('/api/config',{materials_project_api_key_clear:true});assert.equal((await call('/api/config')).materials_project_api_key_set,false);
    await call('/api/materials-project/test',{},400);assert.equal(requests.length,2);
    assert(!logs.includes(key));
  }finally{child.kill();await new Promise(resolve=>child.exitCode!==null?resolve():child.once('exit',resolve));await new Promise(resolve=>upstream.close(resolve));}
});
