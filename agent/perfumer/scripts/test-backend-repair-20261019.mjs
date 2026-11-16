import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {deflateRawSync,gzipSync} from 'node:zlib';
import {fileURLToPath} from 'node:url';
import {parseUploadArchive,extractUploadArchive} from '../src/upload-archive.mjs';
import {saveUpload} from '../src/storage.mjs';
import {RunManager} from '../src/runs.mjs';
import {contextSettings,contextIdentity} from '../src/llm-context.mjs';
import {createPublicTextStream,publicAssistantMessage} from '../src/response.mjs';
import {bandAnalysisSummary} from '../src/band-summary.mjs';

const taskRoot=path.resolve(process.env.PERFUMER_REPAIR_TEST_ROOT||'D:/PerfumerRepair20261019/backend');
fs.mkdirSync(taskRoot,{recursive:true});
const root=fs.mkdtempSync(path.join(taskRoot,'b-')),app=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const reports=[],pass=name=>{reports.push(name);console.log('PASS '+name);};
const crcTable=Uint32Array.from({length:256},(_,n)=>{for(let i=0;i<8;i++)n=n&1?0xedb88320^(n>>>1):n>>>1;return n>>>0;});
const crc=bytes=>{let n=0xffffffff;for(const b of bytes)n=crcTable[(n^b)&255]^(n>>>8);return (n^0xffffffff)>>>0;};
function zip(entries){
  const locals=[],central=[];let offset=0;
  for(const entry of entries){
    const name=Buffer.from(entry.name),data=Buffer.from(entry.data||''),packed=deflateRawSync(data),local=Buffer.alloc(30),record=Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);local.writeUInt16LE(20,4);local.writeUInt16LE(0x800,6);local.writeUInt16LE(8,8);
    local.writeUInt32LE(crc(data),14);local.writeUInt32LE(packed.length,18);local.writeUInt32LE(data.length,22);local.writeUInt16LE(name.length,26);
    record.writeUInt32LE(0x02014b50);record.writeUInt16LE(0x314,4);record.writeUInt16LE(20,6);record.writeUInt16LE(0x800,8);record.writeUInt16LE(8,10);
    record.writeUInt32LE(crc(data),16);record.writeUInt32LE(packed.length,20);record.writeUInt32LE(data.length,24);record.writeUInt16LE(name.length,28);
    record.writeUInt32LE(((entry.mode??0x81a4)<<16)>>>0,38);record.writeUInt32LE(offset,42);
    locals.push(local,name,packed);central.push(record,name);offset+=local.length+name.length+packed.length;
  }
  const directory=Buffer.concat(central),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(entries.length,8);end.writeUInt16LE(entries.length,10);
  end.writeUInt32LE(directory.length,12);end.writeUInt32LE(offset,16);return Buffer.concat([...locals,directory,end]);
}
function tar(entries){
  const parts=[];
  for(const entry of entries){const data=Buffer.from(entry.data||''),header=Buffer.alloc(512);header.write(entry.name);header.write('0000644\0',100);header.write('0000000\0',108);header.write('0000000\0',116);
    header.write(data.length.toString(8).padStart(11,'0')+'\0',124);header.fill(32,148,156);header[156]=(entry.type||'0').charCodeAt(0);if(entry.link)header.write(entry.link,157);
    header.write('ustar\0',257);const sum=header.reduce((a,b)=>a+b,0);header.write(sum.toString(8).padStart(6,'0')+'\0 ',148);
    parts.push(header,data,Buffer.alloc((512-data.length%512)%512));}
  return Buffer.concat([...parts,Buffer.alloc(1024)]);
}
const workspaces=path.join(root,'files'),archive=zip([{name:'材料/结构.cif',data:'cif one'},{name:'材料/结构.cif',data:'cif two'},{name:'notes.txt',data:'data only'}]);
const parsed=parseUploadArchive(archive,'资料.zip');
assert.deepEqual(parsed.map(item=>item.relative),['材料/结构.cif','材料/结构 (2).cif','notes.txt']);
const stored=saveUpload(workspaces,'archive','资料.zip',archive),extracted=extractUploadArchive(workspaces,'archive',stored,parsed);
assert.equal(fs.readFileSync(path.join(workspaces,'archive',extracted.extracted_files[1].path),'utf8'),'cif two');
assert.equal(saveUpload(workspaces,'archive','资料.zip',archive).filename,'资料 (2).zip');
for(const name of ['../escape','/outside','C:/outside','dir/../../escape','dir\\escape','dir/CON','dir/file:stream','./same'])
  assert.throws(()=>parseUploadArchive(zip([{name,data:'bad'}]),'bad.zip'),error=>error.code==='ARCHIVE_PATH_BOUNDARY');
for(const mode of [0xa1ff,0x61ff,0x21ff])assert.throws(()=>parseUploadArchive(zip([{name:'linked',data:'target',mode}]),'bad.zip'),error=>error.code==='ARCHIVE_LINK_REJECTED');
for(const type of ['1','2','3','4','6','S'])assert.throws(()=>parseUploadArchive(tar([{name:'bad',type,link:'outside'}]),'bad.tar'),error=>error.code==='ARCHIVE_LINK_REJECTED');
assert.throws(()=>parseUploadArchive(archive,'bad.zip',{entries:2}),error=>error.code==='ARCHIVE_ENTRY_LIMIT');
assert.throws(()=>parseUploadArchive(archive,'bad.zip',{fileBytes:3}),error=>error.code==='ARCHIVE_SIZE_LIMIT');
assert.throws(()=>parseUploadArchive(archive,'bad.zip',{totalBytes:10}),error=>error.code==='ARCHIVE_SIZE_LIMIT');
assert.throws(()=>parseUploadArchive(zip([{name:'bomb',data:'0'.repeat(200000)}]),'bad.zip',{ratio:10}),error=>error.code==='ARCHIVE_SIZE_LIMIT');
const corrupt=Buffer.from(archive);corrupt[30+Buffer.byteLength('材料/结构.cif')+2]^=15;assert.throws(()=>parseUploadArchive(corrupt,'bad.zip'));
for(const filename of ['资料.tar','资料.tar.gz','资料.tgz']){
  const bytes=tar([{name:'中文/文件.txt',data:'中文资料'}]);assert.equal(parseUploadArchive(filename.endsWith('.tar')?bytes:gzipSync(bytes),filename)[0].relative,'中文/文件.txt');
}
const outside=path.join(root,'outside');fs.mkdirSync(outside);const workspace=path.join(workspaces,'archive'),uploads=path.join(workspace,'uploads');
fs.symlinkSync(outside,path.join(uploads,'redirect'),'junction');
assert.throws(()=>extractUploadArchive(workspaces,'archive',{filename:'redirect.zip',path:'uploads/redirect.zip'},[{relative:'../redirect/file',data:Buffer.from('bad')}]),/Dot path|outside|unsafe/);
assert.deepEqual(fs.readdirSync(outside),[]);
pass('ZIP/TAR/TGZ Chinese names, duplicate names, data extraction and traversal/link/entry/size/ratio/corruption rejection');

const mgr=new RunManager({sessionsRoot:path.join(root,'runs')});
const run=mgr.start({id:'parallel',language:'zh',messages:[],events:[]});
run.emit({type:'tool_call',name:'read',call_id:'first'});run.emit({type:'tool_call',name:'read',call_id:'second'});
run.emit({type:'tool_result',name:'read',call_id:'second',result:{path:'second'}});mgr.cancel('parallel');run.finish('cancelled');
assert.equal(run.session.events.filter(item=>item.type==='tool_result').length,2);
assert.equal(run.session.events.find(item=>item.call_id==='first'&&item.type==='tool_result').status,'cancelled');
assert.equal(run.state.elapsed_ms,run.state.ended_at-run.state.started_at);
const abandoned=mgr.start({id:'abandoned',language:'en',events:[],messages:[]});abandoned.emit({type:'tool_call',name:'read',call_id:'orphan'});abandoned.flush();
const recovery=new RunManager({sessionsRoot:path.join(root,'runs')});recovery.recoverInterrupted();
assert.equal(recovery.get('abandoned').session.events.find(item=>item.type==='tool_result').status,'interrupted');
abandoned.disposed=true;clearTimeout(abandoned.timer);
pass('Concurrent same-name calls match IDs; cancellation and startup recovery close every card; end time is final');
assert.equal(contextSettings({}).max_output_tokens,8192);assert.equal(contextSettings({max_output_tokens:2048}).max_output_tokens,2048);
const cfg={provider:'custom',base_url:'http://example.invalid/v1',model:'mock',max_output_tokens:8192};
cfg.context_limits={identity:contextIdentity(cfg),source:'api',model_context_limit:131072,model_output_limit:4096};
assert.equal(contextSettings(cfg).max_output_tokens,4096);assert.equal(contextSettings(cfg).output_limit_source,'api');
assert.equal(contextSettings({}).output_limit_source,'not_advertised');
assert.equal(contextSettings({max_output_tokens:16384}).max_output_tokens,16384);
const larger={...cfg,max_output_tokens:65536,context_limits:{...cfg.context_limits,model_output_limit:32768}};
assert.equal(contextSettings(larger).max_output_tokens,32768);
assert.equal(contextSettings({...larger,context_mode:'manual',context_length:32768}).max_output_tokens,32768-4096-6144);
for(let split=0;split<39;split++){const raw='<think>PRIVATE REASONING</think>Answer.';const stream=createPublicTextStream();
  assert.equal(stream.write(raw.slice(0,split))+stream.write(raw.slice(split))+stream.write('',true),'Answer.');}
assert.equal(publicAssistantMessage({role:'assistant',reasoning_content:'private',content:[{type:'thinking',thinking:'private'},{type:'text',text:'<think>private</think>Answer'}]}).content[0].text,'Answer');
assert.equal(bandAnalysisSummary({band_gap_ev:null,rank_order:{observed_consistent:false}},'zh'),'能带预测已完成。');
assert.match(bandAnalysisSummary({band_gap_ev:null,nominal_indirect_gap_ev:-0.4},'en'),/overlap by 0.400 eV/);
assert.match(bandAnalysisSummary({n_channels_crossing_model_zero:2},'en'),/^Metal/);
assert(!bandAnalysisSummary({band_gap_ev:null},'en').includes('0 eV'));
pass('Default 8192, explicit budget preservation, real capability clamp and reasoning-text filtering');

let child,base,logs='';const received=[],held=new Set();
const fake=http.createServer(async(req,res)=>{
  if(req.method==='GET'){res.writeHead(404);res.end('{}');return;}
  try{const chunks=[];for await(const part of req)chunks.push(part);const body=JSON.parse(Buffer.concat(chunks));received.push(body);
    const user=body.messages.findLast(item=>item.role==='user'),text=typeof user?.content==='string'?user.content:JSON.stringify(user?.content);
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const frame=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'mock',object:'chat.completion.chunk',created:1,model:body.model,choices:[{index:0,delta,finish_reason}]})+'\n\n');
    frame({role:'assistant'});
    if(text.includes('HOLD')){frame({content:'Working.'});held.add(res);res.on('close',()=>held.delete(res));return;}
    if(text.includes('TOOLS')&&body.messages.at(-1).role!=='tool'){
      frame({tool_calls:[{index:0,id:'read-one',type:'function',function:{name:'read',arguments:JSON.stringify({path:'uploads/甲.txt'})}},{index:1,id:'read-two',type:'function',function:{name:'read',arguments:JSON.stringify({path:text.includes('MISSING')?'uploads/missing.txt':'uploads/乙.txt'})}}]});frame({},'tool_calls');
    }else {frame({reasoning_content:'PRIVATE_NATIVE_REASONING'});frame({content:'<thi'});frame({content:'nk>PRIVATE_TAG_REASONING</th'});frame({content:'ink>Visible answer.'});frame({},text.includes('TRUNCATE')?'length':'stop');}
    res.end('data: [DONE]\n\n');
  }catch(error){res.end();console.error(error);}
});
const listen=async server=>{await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));return server.address().port;};
async function api(route,body,status=200){const response=await fetch(base+route,{signal:AbortSignal.timeout(10000),...(body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})});
  const value=await response.json();assert.equal(response.status,status,JSON.stringify(value));return value;}
const eventsOf=async response=>(await response.text()).trim().split('\n').filter(Boolean).map(JSON.parse);
const startChat=body=>fetch(base+'/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(10000)});
async function upload(session,name,bytes,status=200){const response=await fetch(base+`/api/upload?session=${session}&name=${encodeURIComponent(name)}`,{method:'POST',body:bytes});const result=await response.json();assert.equal(response.status,status,JSON.stringify(result));return result;}
async function start(){const probe=http.createServer(),port=await listen(probe);await new Promise(resolve=>probe.close(resolve));base=`http://127.0.0.1:${port}`;
  child=spawn(process.execPath,['src/server.mjs'],{cwd:app,windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,PERFUMER_DATA_DIR:path.join(root,'profile'),PERFUMER_DESKTOP:'1',PERFUMER_HOST:'127.0.0.1',PERFUMER_PORT:String(port),PERFUMER_DESKTOP_TOKEN:''}});
  for(const stream of [child.stdout,child.stderr])stream.on('data',data=>logs=(logs+data).slice(-12000));
  let ready=false;for(let i=0;i<100;i++){try{await api('/api/meta');ready=true;break;}catch{if(child.exitCode!==null)throw Error(logs);await delay(50);}}assert(ready,logs);}
async function stop(){if(child&&child.exitCode===null){child.kill();await Promise.race([new Promise(resolve=>child.once('exit',resolve)),delay(5000)]);}}
try{
  const fakePort=await listen(fake);await start();
  await api('/api/config',{builtin:false,base_url:`http://127.0.0.1:${fakePort}/v1`,provider:'custom',model:'backend-mock',api_key:'',ui_language:'zh'});
  assert.equal((await api('/api/config')).max_output_tokens,8192);
  const packed=await upload('conversation','中文资料.zip',archive);assert.equal(packed.extracted_files.length,3);assert.equal(received.length,0);
  assert.equal((await api('/api/sessions/conversation')).title,'新会话');
  await upload('conversation','bad.zip',zip([{name:'../outside.txt',data:'unsafe'}]),400);
  assert(!fs.existsSync(path.join(root,'profile/workspaces/conversation/uploads/bad.zip')));
  let events=await eventsOf(await startChat({session:'conversation',message:'请预测 Si 能带。',attachments:[packed.extracted_files[0].path]}));
  assert.equal(events.find(item=>item.type==='session_title').title,'Si 能带预测');assert.equal(events.at(-1).status,'completed');
  assert.equal(received.at(-1).max_tokens,8192);assert(!JSON.stringify(events).includes('PRIVATE_'));
  assert(!JSON.stringify((await api('/api/sessions/conversation')).messages).includes('PRIVATE_'));
  await api('/api/sessions/conversation/title',{title:'我的材料计算'});await api('/api/sessions/conversation/title',{title:'\n'},400);
  await stop();await start();assert.equal((await api('/api/sessions/conversation')).title,'我的材料计算');
  await api('/api/config',{max_output_tokens:2048});
  events=await eventsOf(await startChat({session:'conversation',message:'继续解释。'}));assert.equal(received.at(-1).max_tokens,2048);
  assert.equal(events.find(item=>item.type==='session_title').title,'我的材料计算');
  await api('/api/config',{max_output_tokens:16384});
  events=await eventsOf(await startChat({session:'conversation',message:'Continue with a larger output limit.'}));assert.equal(received.at(-1).max_tokens,16384);
  pass('Mock HTTP: early title, rename and restart, no filename title, nested attachments, no hidden reasoning, default/explicit output budgets');
  await upload('parallel','甲.txt','A');await upload('parallel','乙.txt','B');
  events=await eventsOf(await startChat({session:'parallel',message:'TOOLS read both.'}));
  const calls=events.filter(item=>item.type==='tool_call'),results=events.filter(item=>item.type==='tool_result');
  assert.equal(calls.length,2);assert.equal(results.length,2);
  for(const call of calls){const result=results.find(item=>item.call_id===call.call_id);assert(result);assert.equal(result.run_id,call.run_id);assert.equal(result.status,'completed');}
  assert.equal(events.at(-1).status,'completed');
  events=await eventsOf(await startChat({session:'parallel',message:'TOOLS MISSING read both.'}));
  // One read failed and the assistant went on to answer: the tool row is marked failed, the run is complete.
  assert.equal(events.at(-1).status,'completed');
  assert.equal(events.find(item=>item.type==='tool_result'&&item.call_id==='read-one').status,'completed');
  assert.equal(events.find(item=>item.type==='tool_result'&&item.call_id==='read-two').status,'failed');
  events=await eventsOf(await startChat({session:'truncated',message:'TRUNCATE'}));assert.equal(events.at(-1).status,'failed');
  const holding=await startChat({session:'holding',message:'Inspect Si HOLD'}),holdingRead=eventsOf(holding);
  for(let i=0;i<100&&!held.size;i++)await delay(10);assert(held.size);
  const active=await api('/api/sessions/holding');assert.equal(active.run.status,'running');assert.equal(active.title,'Si 结构检查');
  await api('/api/sessions/holding/title',{title:'运行中改名'});await api('/api/sessions/holding/cancel',{run_id:active.run.id},202);
  events=await holdingRead;assert.equal(events.at(-1).status,'cancelled');assert.equal(events.at(-1).run.elapsed_ms,events.at(-1).run.ended_at-events.at(-1).run.started_at);
  assert(events.some(item=>item.type==='session_title'&&item.title==='运行中改名'));assert.equal((await api('/api/sessions/holding')).title,'运行中改名');
  pass('Mock HTTP: concurrent tool IDs, truncated model failure, active rename, cancellation and final elapsed time');
  fs.writeFileSync(path.join(taskRoot,'backend-report.json'),JSON.stringify({passed:true,tests:reports,mock_requests:received.length,real_api_requests:0,profile:root},null,2));
}finally{await stop();for(const response of held)response.destroy();fake.closeAllConnections();await new Promise(resolve=>fake.close(resolve));}
