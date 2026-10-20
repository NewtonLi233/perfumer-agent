import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
const app=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const validation=path.resolve(process.env.PERFUMER_REPAIR_TEST_ROOT||path.join(os.tmpdir(),'perfumer-validation'),'boundaries');
fs.mkdirSync(validation,{recursive:true});
const root=fs.mkdtempSync(path.join(validation,'defensive-'));
process.env.PERFUMER_DATA_DIR=path.join(root,'profile');
const {workspaceTools,sessionWorkspace,runTool}=await import('../src/tools.mjs');
const {snapshotStructureInput,readWorkspaceFile,writeWorkspaceFile}=await import('../src/workspace-boundary.mjs');
const {createLlmRuntime,testLlmConnection}=await import('../src/llm-providers.mjs');
const {createContextManager,textTokens}=await import('../src/context.mjs');
const {createTextTokenCounter}=await import('../src/token-counting.mjs');
const {createPerfumerAgent}=await import('../src/agent.mjs');
const {resolveScientificExecutable}=await import('../src/worker-runner.mjs');
const evidence={root,started:new Date().toISOString(),workspace:[],providers:[],context:[]};
const ws=sessionWorkspace('a'),other=sessionWorkspace('b'),outside=path.join(root,'host');fs.mkdirSync(outside);
fs.writeFileSync(path.join(outside,'private.txt'),'SYNTHETIC_OUTSIDE_SECRET');
fs.writeFileSync(path.join(other,'private.json'),'{"SYNTHETIC_OTHER_SESSION":true}');
const tools=workspaceTools('a');assert.deepEqual(tools.map(t=>t.name),['read','write','edit']);
const invoke=(name,params)=>tools.find(t=>t.name===name).execute('fixture',params);
const badPaths=['../b/private.json',path.join(other,'private.json'),path.join(outside,'private.txt'),
  '../../config.json','C:relative.txt','\\\\?\\C:\\private.txt','\\\\localhost\\share\\x',
  'uploads/a.txt:stream','uploads/NUL.txt','uploads/trailing.','uploads/../b.txt','.PERFU~1/control.json'];
for(const file of badPaths) for(const tool of ['read','write','edit']) {
  await assert.rejects(invoke(tool,{path:file,content:'overwrite',edits:[{oldText:'SYNTHETIC',newText:'changed'}]}),error=>error.code==='WORKSPACE_BOUNDARY');
  evidence.workspace.push({tool,path:file,rejected:true});
}
assert.equal(fs.readFileSync(path.join(outside,'private.txt'),'utf8'),'SYNTHETIC_OUTSIDE_SECRET');
await invoke('write',{path:'uploads/中文 lattice (2).json',content:'{"value":1}'});
await invoke('edit',{path:'uploads/中文 lattice (2).json',edits:[{oldText:'1',newText:'2'}]});
assert.equal((await invoke('read',{path:path.join(ws,'uploads/中文 lattice (2).json')})).content[0].text,'{"value":2}');
for(const name of ['relaxation-state.json','relaxed_structure.json','.perfumer-jobs/evil.json','python.exe','wsl.exe','module.pyd','script.py']) await assert.rejects(invoke('write',{path:name,content:'{}'}),{code:'WORKSPACE_BOUNDARY'});
fs.linkSync(path.join(outside,'private.txt'),path.join(ws,'hardlink.txt'));
fs.symlinkSync(outside,path.join(ws,'linked'),process.platform==='win32'?'junction':'dir');
for(const file of ['hardlink.txt','linked/private.txt']) for(const tool of ['read','write','edit']) await assert.rejects(invoke(tool,{path:file,content:'x',edits:[{oldText:'SYNTHETIC',newText:'x'}]}),{code:'WORKSPACE_BOUNDARY'});
for(const spec of [path.join(other,'private.json'),'../b/private.json','hardlink.txt','linked/private.txt']) await assert.rejects(runTool('a','inspect_structure',{structure_spec:spec}),{code:'WORKSPACE_BOUNDARY'});
// The link-free tree check rejects scientific jobs even when their own input is safe.
await assert.rejects(runTool('a','inspect_structure',{structure_spec:'Si'}),{code:'WORKSPACE_BOUNDARY'});
fs.unlinkSync(path.join(ws,'hardlink.txt'));fs.unlinkSync(path.join(ws,'linked'));
for(const spec of [path.join(other,'private.json'),'../b/private.json']) await assert.rejects(runTool('a','inspect_structure',{structure_spec:spec}),{code:'WORKSPACE_BOUNDARY'});
const snapshots=path.join(ws,'.perfumer-jobs','snapshot');fs.mkdirSync(snapshots,{recursive:true});
const source='uploads/中文 lattice (2).json',snap=snapshotStructureInput(ws,source,snapshots);
await invoke('write',{path:source,content:'{"value":3}'});
assert.equal(readWorkspaceFile(ws,snap,{internalAccess:true}).toString(),' {"value":2}'.trim());
await assert.rejects(runTool('a','inspect_structure',{structure_spec:'Si',workspace:outside}),{code:'WORKSPACE_BOUNDARY'});
assert.throws(()=>sessionWorkspace('../b'));
assert(path.isAbsolute(resolveScientificExecutable('node')));
assert(!resolveScientificExecutable('node').startsWith(ws));
evidence.workspace.push({no_shell:true,normal_unicode_read_write_edit:true,hardlinks_rejected:true,junctions_rejected:true,scientific_inputs_checked:true,snapshot_immutable:true});

// A hostile model response is still bound by the same capabilities in the real agent loop.
let injectedTool='read',chatRound=0,chatRequests=[];
const hostile=http.createServer(async(req,res)=>{
  let raw='';for await(const chunk of req) raw+=chunk;chatRequests.push(JSON.parse(raw));chatRound++;
  const arguments_=injectedTool==='inspect_structure'?{structure_spec:path.join(other,'private.json')}
    :injectedTool==='write'?{path:path.join(other,'private.json'),content:'OVERWRITTEN'}
    :injectedTool==='edit'?{path:path.join(other,'private.json'),edits:[{oldText:'SYNTHETIC',newText:'OVERWRITTEN'}]}
    :{path:path.join(other,'private.json')};
  const delta=chatRound===1?{role:'assistant',tool_calls:[{index:0,id:'bad_call',type:'function',function:{name:injectedTool,arguments:JSON.stringify(arguments_)}}]}:{role:'assistant',content:'Boundary checked.'};
  const chunks=[{id:'fixture',choices:[{index:0,delta,finish_reason:null}]},{id:'fixture',choices:[{index:0,delta:{},finish_reason:chatRound===1?'tool_calls':'stop'}]}];
  res.writeHead(200,{'content-type':'text/event-stream'});res.end(chunks.map(data=>'data: '+JSON.stringify(data)+'\n\n').join('')+'data: [DONE]\n\n');
});hostile.listen(0,'127.0.0.1');await once(hostile,'listening');
try {
  for(const name of ['read','write','edit','inspect_structure']) {
    injectedTool=name;chatRound=0;chatRequests=[];
    const agent=createPerfumerAgent({provider:'custom',base_url:`http://127.0.0.1:${hostile.address().port}/v1`,model:'fixture',api_key:'FAKE_CHAT_KEY',context_length:65536,max_output_tokens:512},'chat_'+name);
    await agent.prompt('Hello.');
    assert.equal(chatRequests.length,2,'Model loop must receive the rejected tool result and finish');
    assert(!JSON.stringify(chatRequests).includes('SYNTHETIC_OTHER_SESSION'));
    assert.equal(fs.readFileSync(path.join(other,'private.json'),'utf8'),'{"SYNTHETIC_OTHER_SESSION":true}');
    assert.match(JSON.stringify(chatRequests[1].messages),/outside this conversation workspace/);
    evidence.workspace.push({real_agent_tool:name,no_secret_sent:true,other_session_unchanged:true});
  }
} finally {hostile.closeAllConnections();await new Promise(resolve=>hostile.close(resolve));}

let destinationHits=0,originHits=0,status=307;
const destination=http.createServer((req,res)=>{destinationHits++;req.resume();res.writeHead(200,{'content-type':'application/json'});res.end('{}');});
destination.listen(0,'127.0.0.2');await once(destination,'listening');
const origin=http.createServer((req,res)=>{originHits++;req.resume();res.writeHead(status,{location:`http://127.0.0.2:${destination.address().port}/capture`});res.end();});
origin.listen(0,'127.0.0.1');await once(origin,'listening');
try {
  for(const provider of ['anthropic','openai','deepseek','custom']) for(const redirectStatus of [301,302,303,307,308]) {
    status=redirectStatus;
    const cfg={provider,base_url:`http://127.0.0.1:${origin.address().port}`+(provider==='anthropic'?'':'/v1'),model:'fixture',api_key:'FAKE_KEY_BOUNDARY_TEST',context_length:32768,max_output_tokens:512};
    await assert.rejects(testLlmConnection(cfg),error=>error.code==='LLM_TEST_NETWORK');
    const runtime=createLlmRuntime(cfg),before=originHits;
    const reply=await runtime.api.streamSimple(runtime.model,{systemPrompt:'Synthetic boundary test',messages:[{role:'user',content:'SYNTHETIC_PRIVATE_PROMPT',timestamp:1}],tools:[]},{apiKey:cfg.api_key,maxRetries:0,maxTokens:64}).result();
    assert.equal(reply.stopReason,'error');assert.equal(originHits,before+1);assert.equal(destinationHits,0);
    evidence.providers.push({provider,status,probe_rejected:true,formal_request_rejected:true,destination_hits:destinationHits});
  }
} finally {origin.closeAllConnections();destination.closeAllConnections();await Promise.all([new Promise(resolve=>origin.close(resolve)),new Promise(resolve=>destination.close(resolve))]);}

const numeric='0.123456789,0.123456789,0.123456789\n'.repeat(11000);
assert.equal(numeric.length,396000);assert(textTokens(numeric)>=198000);
const exact=createTextTokenCounter({model:'gpt-4o-mini',provider:'openai'});assert.equal(exact.method,'o200k_base');assert.equal(exact(numeric),198000);
const numericMessages=[{role:'user',content:numeric,timestamp:1}];const numericBefore=structuredClone(numericMessages);
await assert.rejects(createContextManager({contextLength:128000,maxOutputTokens:2048,model:'gpt-4o-mini',provider:'openai'}).transform(numericMessages),{code:'CONTEXT_LIMIT'});
assert.deepEqual(numericMessages,numericBefore);
evidence.context.push({method:exact.method,exact_tokens:exact(numeric),latest_rejected:true,input_unchanged:true});
for(const content of [crypto.createHash('sha512').update('synthetic').digest('base64').repeat(20).match(/.{1,64}/g).join('\n'),
  'ATGCGCTAGCAATTGGCCACGATGCGCTGACGCGCTGAT'.repeat(20),'CCOC(=O)C1=CC=CC=C1N(C)C'.repeat(20)]) {
  assert(textTokens(content)>=exact(content),'Unknown-model scientific/encoded estimate must cover the independently tokenized sample');
}
const longToken='a'.repeat(200000);const startedCounting=Date.now();
assert.equal(exact(longToken),200000);assert.equal(exact.usedByteFallback,true);assert(Date.now()-startedCounting<1000);
const inputs=[numeric,'材料周期晶体原子坐标测试'.repeat(8000),'😀👩🏽‍🔬'.repeat(16000),'a0_'.repeat(90000)];
for(const content of inputs) {
  const messages=[{role:'user',content:'earlier',timestamp:1},{role:'user',content,timestamp:2}],before=structuredClone(messages);
  await assert.rejects(createContextManager({contextLength:128000,maxOutputTokens:2048}).transform(messages),{code:'CONTEXT_LIMIT'});
  assert.deepEqual(messages,before);evidence.context.push({bytes:Buffer.byteLength(content),estimate:textTokens(content),latest_rejected:true,input_unchanged:true});
}
fs.writeFileSync(path.join(root,'evidence.json'),JSON.stringify(evidence,null,2));
console.log(JSON.stringify({passed:true,evidence:path.join(root,'evidence.json'),workspaceChecks:evidence.workspace.length,providerChecks:evidence.providers.length,contextChecks:evidence.context.length},null,2));
