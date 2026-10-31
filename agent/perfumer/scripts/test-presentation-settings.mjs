/** Presentation/API regression in a temporary data root. Upstream fetch is blocked. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
import {detectLanguage,languageInstruction,localizeProgress,localizedToolSummary,localizeDownload} from '../src/language.mjs';
import {titleFrom,sessionDisplayTitle} from '../src/response.mjs';

const appRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const dataRoot=fs.mkdtempSync(path.join(os.tmpdir(),'perfumer-presentation-http-'));
const sessions=path.join(dataRoot,'sessions'), archive=path.join(sessions,'archive');
fs.mkdirSync(archive,{recursive:true});
const text='Please prepare the uploaded WSe2 as one complete monolayer, retain a 20 Å vacuum gap, run exactly 100 relaxation steps, and show all atomic displacement directions.';
const normalized=titleFrom(text);
const baseSession={created:1,updated:2,language:'zh',messages:[],memory:{enabled:true,notes:'保留此备注原文'},
  events:[{type:'user',source:'user',text,timestamp:1700000000000}]};
const filename='二硒化钨 超长中文文件名称与原始结构来源 '.repeat(4)+'.cif';
const fixtures=[
  {id:'legacy',...baseSession,title:text.slice(0,60)},
  {id:'custom',...baseSession,title:'A deliberately customized scientific title'},
  {id:'custom_exact',...baseSession,title:text.slice(0,60),title_source:'custom'},
  {id:'imported',...baseSession,title:text.slice(0,60),imported_from:{original_event_count:1,requires_local_verification:true}},
  {id:'migrated_custom',...baseSession,title:text.slice(0,60)+' (imported)'},
  {id:'upload_title',...baseSession,title:filename.slice(0,60),events:[{type:'upload',filename,path:'uploads/'+filename}]},
  {id:'messages_only',...baseSession,title:text.slice(0,60),events:[],messages:[{role:'user',content:[{type:'text',text}]}]},
];
for(const session of fixtures)fs.writeFileSync(path.join(sessions,session.id+'.json'),JSON.stringify(session));
fs.writeFileSync(path.join(archive,'archived.json'),JSON.stringify({...baseSession,id:'archived',title:text.slice(0,60)}));
const before=Object.fromEntries(fixtures.map(session=>[session.id,fs.readFileSync(path.join(sessions,session.id+'.json'),'utf8')]));
const upstreamLog=path.join(dataRoot,'upstream.log'), bootstrap=path.join(dataRoot,'block-upstream.mjs');
fs.writeFileSync(bootstrap,`import fs from 'node:fs';import {setLocalModelFetchFactoryForTests} from ${JSON.stringify(pathToFileURL(path.join(appRoot,'src/local-model-transport.mjs')).href)};globalThis.fetch=async function(url){fs.appendFileSync(${JSON.stringify(upstreamLog)},String(url)+'\\n');throw new Error('Presentation test blocks upstream HTTP');};setLocalModelFetchFactoryForTests(()=>globalThis.fetch);`);
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
let child,exited,logs='';
try{
  const probe=net.createServer();await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve));
  const port=probe.address().port;await new Promise(resolve=>probe.close(resolve));
  child=spawn(process.execPath,['--import',pathToFileURL(bootstrap).href,'src/server.mjs'],{cwd:appRoot,windowsHide:true,
    env:{...process.env,PERFUMER_DATA_DIR:dataRoot,PERFUMER_PORT:String(port),PERFUMER_HOST:'127.0.0.1'},stdio:['ignore','pipe','pipe']});
  exited=new Promise(resolve=>child.once('exit',resolve));
  child.on('error',error=>{logs+=String(error);});
  for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>{logs=(logs+String(chunk)).slice(-12000);});
  const base=`http://127.0.0.1:${port}`;
  const request=async(url,body,expected=200)=>{
    const response=await fetch(base+url,{signal:AbortSignal.timeout(10000),...(body===undefined?{}:
      {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})});
    const result=await response.json();assert.equal(response.status,expected,JSON.stringify(result));return result;
  };
  let ready=false;
  for(let i=0;i<100;i++){
    if(child.exitCode!==null)throw new Error(logs);
    try{await request('/api/sessions');ready=true;break;}catch{await delay(100);}
  }
  assert(ready,'Temporary server failed to start: '+logs);
  const defaults=await request('/api/config');
  assert.equal(defaults.ui_language,'zh');assert.equal(defaults.band_smoothing,true);
  const saved=await request('/api/config',{ui_language:'zh',band_smoothing:false});
  assert.equal(saved.ui_language,'zh');assert.equal(saved.band_smoothing,false);
  await request('/api/config',{ui_language:'en',band_smoothing:true,builtin:true,context_length:defaults.context_length,
    max_output_tokens:2048,ai_steps:100,ai_step_mode:'fixed',temperature:.3});
  assert(!fs.readFileSync(upstreamLog,'utf8').includes('/api/show'),'UI edits must not validate or reload the model');
  assert(!fs.readFileSync(upstreamLog,'utf8').includes('/api/create'));
  for(const ui_language of ['fr','EN',null,true,{}])await request('/api/config',{ui_language},400);
  for(const band_smoothing of ['false',0,null,[]])await request('/api/config',{band_smoothing},400);
  for(const body of [null,[]])await request('/api/config',body,400);
  const raw=JSON.parse(fs.readFileSync(path.join(dataRoot,'config.json'),'utf8'));
  assert.equal(raw.ui_language,'en');assert.equal(raw.band_smoothing,true);
  // A real allocation change still reaches the (blocked) runtime validator and
  // must fail before saving, demonstrating that the guard is not a blanket skip.
  await request('/api/config',{context_length:32768},500);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataRoot,'config.json'),'utf8')).context_length,defaults.context_length);
  assert.match(fs.readFileSync(upstreamLog,'utf8'),/\/api\/show/);
  console.log('PASS UI defaults, strict settings validation and no runtime calls for presentation-only changes');

  const list=await request('/api/sessions');
  for(const session of fixtures){
    const expected=['legacy','imported','messages_only'].includes(session.id)?normalized:
      session.id==='upload_title'?'New conversation':session.title;
    assert.equal(list.find(item=>item.id===session.id).title,expected);
    assert.equal((await request('/api/sessions/'+session.id)).title,expected);
    assert.equal(fs.readFileSync(path.join(sessions,session.id+'.json'),'utf8'),before[session.id]);
  }
  assert.equal((await request('/api/archives'))[0].title,normalized);
  const created=await request('/api/sessions',{title:text},201);
  assert.equal(created.title,text);
  assert.equal(JSON.parse(fs.readFileSync(path.join(sessions,created.id+'.json'),'utf8')).title,text);
  assert.equal((await request('/api/sessions/'+created.id)).title_source,'custom');
  await request('/api/sessions',{title:[]},400);
  console.log('PASS concise automatic read/list/archive titles, upload/migration compatibility and custom-title preservation');

  const english=await request('/api/sessions/legacy/memory?ui_language=en&q=monolayer');
  const chinese=await request('/api/sessions/legacy/memory?ui_language=zh&q=monolayer');
  assert.match(english.preview,/^Session-local persistent memory/);
  assert.match(chinese.preview,/^本会话持久记忆/);
  assert.equal(english.memory.notes,'保留此备注原文');
  assert.equal(chinese.memory.notes,'保留此备注原文');
  assert.equal((await request('/api/sessions/legacy')).language,'zh');
  assert.equal(fs.readFileSync(path.join(sessions,'legacy.json'),'utf8'),before.legacy);
  await request('/api/sessions/legacy/memory?ui_language=fr',undefined,400);
  assert.equal(detectLanguage('Please explain the result.','zh'),'en');
  assert.equal(detectLanguage('请解释这个结果。','en'),'zh');
  assert.match(languageInstruction('en'),/English only/);
  console.log('PASS UI-only memory preview language with unchanged user notes and conversation language');

  for(const language of ['zh','en']){
    for(const source of ['MACE/FIRE','Perfumer relax model']){
      assert.match(localizeProgress(`${source}: 100/100 steps (fixed), max force 0.00100 eV/A.`,language),/Perfumer-relax model/);
      assert.match(localizeProgress(`${source} pre-relaxation started.`,language),/Perfumer-relax model/);
    }
    assert.match(localizeProgress('Quantum ESPRESSO pw.x started: actual DFT relax calculation.',language),/Quantum ESPRESSO pw\.x/);
    assert.match(localizedToolSummary('relax_structure',{phases:[{steps:100}],converged:true},language,''),/Perfumer-relax model/);
    assert.match(localizedToolSummary('predict_band_structure',{analysis:{},convention:'vb'},language,''),/Perfumer-band model/);
    for(const filename of ['ml_bands.csv','ml_bands.json'])assert.match(localizeDownload({filename},language).label,/Perfumer-band model/);
    const legacyFile=localizeDownload({filename:'ml_bands.csv',description:'历史平滑数据（原始预测不可恢复）'},language);
    assert.match(legacyFile.description,language==='zh'?/历史.*平滑数据.*缺少原始采样点/:/historical.*smoothed.*original samples (?:are )?unavailable/i);
  }
  assert.equal(sessionDisplayTitle({...baseSession,title:text.slice(0,60),title_source:'custom'}),text.slice(0,60));
  console.log('PASS branded progress/tools/downloads preserve real QE and unrecoverable historical smoothing provenance');
}catch(error){if(logs)console.error(logs);throw error;}
finally{
  if(child&&child.exitCode===null&&child.signalCode===null)child.kill();
  if(exited)await Promise.race([exited,delay(5000)]);
  assert.equal(path.dirname(path.resolve(dataRoot)),path.resolve(os.tmpdir()));
  assert(path.basename(dataRoot).startsWith('perfumer-presentation-http-'));
  fs.rmSync(dataRoot,{recursive:true,force:true});
}
