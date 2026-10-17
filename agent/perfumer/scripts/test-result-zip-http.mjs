/** Isolated ZIP/artifact HTTP tests. Starts no LLM, Python worker or QE. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {inflateRawSync} from 'node:zlib';
import {artifactDownloadUrl} from '../src/result-zip.mjs';

const app=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'perfumer-result-zip-http-')),sessions=path.join(root,'sessions'),workspaces=path.join(root,'workspaces');
fs.mkdirSync(sessions,{recursive:true});fs.mkdirSync(workspaces,{recursive:true});
const id='isolated_zip_http',ws=path.join(workspaces,id),samples=new Map([
  ['exports/result-1/原始 能带.csv',Buffer.from('k,energy\r\n0,1.123456789012345\r\n')],
  ['exports/result-2/result.json',Buffer.from('{"keep_every_digit":0.987654321012345}')],
  ['qe/job-1/qe.out',Buffer.from('Actual recorded bytes fixture\nJOB DONE.\n')],
]);
const files=[];
for(const [relative,bytes]of samples){
  const file=path.join(ws,relative);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,bytes);
  files.push({path:relative,url:artifactDownloadUrl(id,relative),filename:path.posix.basename(relative),bytes:bytes.length});
}
fs.writeFileSync(path.join(ws,'config.json'),'CREDENTIAL_TEST_FIXTURE_NOT_FOR_DOWNLOAD');
fs.writeFileSync(path.join(ws,'unregistered.txt'),'UNREGISTERED');
fs.writeFileSync(path.join(ws,'exports/result-1/growing.txt'),'abc');
fs.writeFileSync(path.join(ws,'exports/result-1/empty.txt'),'');
const hook=path.join(root,'read-growth-hook.mjs');
fs.writeFileSync(hook,`import fs from 'node:fs';
const original=fs.createReadStream;
fs.createReadStream=function(file,options){
  if(options?.fd!==undefined&&String(file).endsWith('growing.txt'))fs.appendFileSync(file,'TAIL');
  return original.call(this,file,options);
};`);
const events=[{type:'user',text:'first'},{type:'tool_result',name:'relax_structure',result:{downloads:[files[0]]}},
  {type:'user',text:'second'},{type:'tool_result',name:'predict_band_structure',result:{downloads:files.slice(1)}}];
const sess={id,title:'Isolated ZIP tests',language:'en',created:Date.now(),updated:Date.now(),messages:[],events};
fs.writeFileSync(path.join(sessions,id+'.json'),JSON.stringify(sess));
function decode(buffer){
  const entries=new Map();let at=0;
  while(buffer.readUInt32LE(at)===0x04034b50){
    const size=buffer.readUInt32LE(at+18),n=buffer.readUInt16LE(at+26),extra=buffer.readUInt16LE(at+28),start=at+30+n+extra;
    entries.set(buffer.subarray(at+30,at+30+n).toString('utf8'),inflateRawSync(buffer.subarray(start,start+size)));at=start+size;
  }
  return entries;
}
let child,exited,logs='',tests=0;
const test=async(name,fn)=>{await fn();tests++;console.log('ok',name);};
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
try{
  const probe=net.createServer();await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve));const port=probe.address().port;
  await new Promise(resolve=>probe.close(resolve));const base=`http://127.0.0.1:${port}`;
  child=spawn(process.execPath,['--import',pathToFileURL(hook).href,'src/server.mjs'],{cwd:app,windowsHide:true,stdio:['ignore','pipe','pipe'],
    env:{...process.env,PERFUMER_DATA_DIR:root,PERFUMER_PORT:String(port),PERFUMER_HOST:'127.0.0.1'}});
  exited=new Promise(resolve=>child.once('exit',resolve));
  for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>{logs=(logs+chunk.toString()).slice(-10000);});
  let ready=false;
  for(let i=0;i<100;i++){
    if(child.exitCode!==null)throw new Error(logs);
    try{if((await fetch(base+'/api/sessions',{signal:AbortSignal.timeout(1000)})).ok){ready=true;break;}}catch{}
    await pause(100);
  }
  assert(ready,logs);
  await test('GET all-results ZIP returns attachment with every recorded output byte',async()=>{
    const response=await fetch(base+`/api/sessions/${id}/results.zip`);assert.equal(response.status,200);
    assert.match(response.headers.get('content-type'),/^application\/zip/);assert.match(response.headers.get('content-disposition'),/attachment;.*-results\.zip/);
    assert(response.headers.get('content-disposition').includes("filename*=UTF-8''Isolated%20ZIP%20tests-results.zip"));
    assert.equal(response.headers.get('x-archive-files'),'3');const entries=decode(Buffer.from(await response.arrayBuffer()));
    assert.deepEqual([...entries.keys()],[...samples.keys()]);for(const [relative,bytes]of samples)assert(entries.get(relative).equals(bytes));
    assert(!entries.has('config.json'));assert(!entries.has('unregistered.txt'));
  });
  await test('latest scope is restricted to the most recent calculation turn',async()=>{
    const response=await fetch(base+`/api/sessions/${id}/results.zip?scope=latest`);assert.equal(response.status,200);
    assert.deepEqual([...decode(Buffer.from(await response.arrayBuffer())).keys()],[...samples.keys()].slice(1));
  });
  await test('client paths, unknown scope and nonexistent conversations are refused',async()=>{
    for(const query of ['?path=../config.json','?scope=unexpected'])assert.equal((await fetch(base+`/api/sessions/${id}/results.zip`+query)).status,400);
    assert.equal((await fetch(base+'/api/sessions/no_such_session/results.zip')).status,404);
  });
  await test('single downloads remain byte-identical and exclude app configuration',async()=>{
    for(const file of files){const response=await fetch(base+file.url);assert.equal(response.status,200);assert(Buffer.from(await response.arrayBuffer()).equals(samples.get(file.path)));}
    assert.equal((await fetch(base+`/artifacts/${id}/config.json?download=1`)).status,400);
    assert.equal((await fetch(base+`/artifacts/${id}/exports/result-1/file%3Astream`)).status,400);
  });
  await test('a growing artifact stays bounded to its declared length and empty files download normally',async()=>{
    const response=await fetch(base+`/artifacts/${id}/exports/result-1/growing.txt?download=1`);
    assert.equal(response.status,200);assert.equal(response.headers.get('content-length'),'3');assert.equal(await response.text(),'abc');
    assert.equal(fs.readFileSync(path.join(ws,'exports/result-1/growing.txt'),'utf8'),'abcTAIL');
    const empty=await fetch(base+`/artifacts/${id}/exports/result-1/empty.txt?download=1`);
    assert.equal(empty.status,200);assert.equal(empty.headers.get('content-length'),'0');assert.equal((await empty.arrayBuffer()).byteLength,0);
  });
  await test('junction traversal is refused by ZIP and direct artifact routes',async()=>{
    const outside=path.join(root,'outside');fs.mkdirSync(outside);fs.writeFileSync(path.join(outside,'outside.txt'),'OUTSIDE');
    fs.symlinkSync(outside,path.join(ws,'linked'),process.platform==='win32'?'junction':'dir');
    assert.equal((await fetch(base+`/artifacts/${id}/linked/outside.txt`)).status,400);
    const unsafe={path:'linked/outside.txt',url:artifactDownloadUrl(id,'linked/outside.txt')};
    fs.writeFileSync(path.join(sessions,id+'.json'),JSON.stringify({...sess,events:[{type:'tool_result',result:{downloads:[unsafe]}}]}));
    const response=await fetch(base+`/api/sessions/${id}/results.zip`);assert.equal(response.status,400);assert.equal((await response.json()).code,'LINKED_RESULT_PATH');
    fs.unlinkSync(path.join(ws,'linked'));
  });
  await test('missing registered files return JSON error instead of a truncated ZIP',async()=>{
    fs.writeFileSync(path.join(sessions,id+'.json'),JSON.stringify(sess));
    fs.unlinkSync(path.join(ws,files[0].path));
    const response=await fetch(base+`/api/sessions/${id}/results.zip`);assert.equal(response.status,404);assert.match(response.headers.get('content-type'),/application\/json/);
    assert.equal((await response.json()).code,'RESULT_FILE_MISSING');
  });
  console.log(`PASS ${tests} isolated ZIP/artifact HTTP tests; no model or calculation calls.`);
}finally{
  if(child&&child.exitCode===null){child.kill();await Promise.race([exited,pause(5000)]);}
  assert.equal(path.dirname(path.resolve(root)),path.resolve(os.tmpdir()));assert(path.basename(root).startsWith('perfumer-result-zip-http-'));
  fs.rmSync(root,{recursive:true,force:true});
}
