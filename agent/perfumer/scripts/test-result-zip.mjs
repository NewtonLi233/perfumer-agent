/** ZIP and path security tests. No LLM, material model or QE calls. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {inflateRawSync} from 'node:zlib';
import {createResultArchive,artifactDownloadUrl,openResultFile,resultPathParts} from '../src/result-zip.mjs';
import {attachDownloadUrls,collectDownloads,downloadsMarkdown,latestDownloads} from '../src/downloads.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'perfumer-result-zip-')),session='zip_science_test',ws=path.join(root,session);
fs.mkdirSync(ws);
let tests=0;
const test=async(name,fn)=>{await fn();tests++;console.log('ok',name);};
const write=(relative,bytes)=>{const file=path.join(ws,...relative.split('/'));fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,bytes);return file;};
const record=relative=>({path:relative,url:artifactDownloadUrl(session,relative),filename:path.posix.basename(relative),label:'Output',description:'Recorded bytes',bytes:fs.statSync(path.join(ws,relative)).size});
function unzip(buffer){
  const result=new Map();let at=0;
  while(buffer.readUInt32LE(at)===0x04034b50){
    assert.equal(buffer.readUInt16LE(at+6)&0x800,0x800);assert.equal(buffer.readUInt16LE(at+8),8);
    const compressed=buffer.readUInt32LE(at+18),size=buffer.readUInt32LE(at+22),nameSize=buffer.readUInt16LE(at+26),extra=buffer.readUInt16LE(at+28);
    const name=buffer.subarray(at+30,at+30+nameSize).toString('utf8'),start=at+30+nameSize+extra;
    assert(!result.has(name));const content=inflateRawSync(buffer.subarray(start,start+compressed));assert.equal(content.length,size);result.set(name,content);at=start+compressed;
  }
  assert.equal(buffer.readUInt32LE(at),0x02014b50);assert.equal(buffer.readUInt32LE(buffer.length-22),0x06054b50);
  assert.equal(buffer.readUInt16LE(buffer.length-14),result.size);return result;
}

try{
  const samples=new Map([
    ['exports/result-1/原始 能带.csv',Buffer.from('spin,k,E\r\n0,0,1.123456789012345\r\n')],
    ['exports/result-1/result.json',Buffer.from('{"value":0.123456789012345,"name":"GeSi"}')],
    ['exports/result-2/result.json',Buffer.from('{"another_run":true}')],
    ['qe/job-1/qe.out',Buffer.from('JOB DONE.\n'.repeat(1000))],
    ['qe/job-1/run-settings.json',Buffer.from('{"kgrid":[6,6,6]}')],
    ['exports/result-1/empty.csv',Buffer.alloc(0)],
  ]);
  for(const [relative,bytes]of samples)write(relative,bytes);
  const files=[...samples.keys()].map(record);
  let archive;
  await test('standard ZIP keeps all bytes, Unicode names, unique relative folders and empty files',async()=>{
    archive=await createResultArchive(ws,session,[...files,files[0]]);assert.equal(archive.fileCount,samples.size);
    const decoded=unzip(archive.buffer);assert.deepEqual([...decoded.keys()],[...samples.keys()]);
    for(const [relative,bytes]of samples)assert(decoded.get(relative).equals(bytes));
    const archivePath=path.join(root,'results.zip');fs.writeFileSync(archivePath,archive.buffer);
    const project=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../..');
    const python=process.env.PERFUMER_PYTHON||path.resolve(project,'../perfumer-agent/.venv/Scripts/python.exe');
    const verification=spawnSync(python,['-B','-c','import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print(len(z.infolist()))',archivePath],
      {encoding:'utf8',windowsHide:true,timeout:15000});
    assert.equal(verification.status,0,verification.stderr);assert.equal(Number(verification.stdout.trim()),samples.size);
  });
  await test('default Markdown exposes one ZIP and keeps all individual links in closed details',()=>{
    const markdown=downloadsMarkdown(files,'','zh',session);
    assert(markdown.includes('下载本会话全部结果（ZIP）'));assert(markdown.includes('<details>\n<summary>'));
    assert(!markdown.includes('<details open'));assert.equal((markdown.match(/results\.zip/g)||[]).length,1);
    assert(files.every(file=>markdown.includes(']('+file.url+')')));assert.equal(downloadsMarkdown(files,markdown,'zh',session),'');
    assert(downloadsMarkdown(files,'','en',session).includes('Download all conversation results (ZIP)'));
    assert(downloadsMarkdown(files).includes(`/api/sessions/${session}/results.zip`));
  });
  await test('external and mismatched URLs cannot nominate archive paths or infer a session',async()=>{
    for(const file of [{...files[0],url:'https://outside.invalid'+files[0].url},{...files[0],url:files[1].url},{...files[0],url:files[0].url.replace(session,'other')}]){
      await assert.rejects(createResultArchive(ws,session,[file]),error=>error.code==='RESULT_URL_MISMATCH');
    }
    assert.equal(downloadsMarkdown([{...files[0],url:'https://outside.invalid'+files[0].url}]),'');
  });
  await test('traversal, absolute paths, alternate separators, NTFS streams and reserved names fail',()=>{
    for(const relative of ['../secret.txt','/secret.txt','C:/secret.txt','a\\secret.txt','a/../b.txt','a//b.txt','a/./b.txt','a/file:secret','a/NUL','a/x.','a/x ','a/\u0000.txt'])
      assert.throws(()=>resultPathParts(relative));
  });
  await test('credentials, application configuration and model assets are excluded even if registered',async()=>{
    for(const relative of ['config.json','.env','exports/run/config.example.json','exports/run/material-config.json','exports/run/credentials.json','exports/run/.npmrc','exports/run/id_rsa','models/weights.pt']){
      assert.throws(()=>resultPathParts(relative),error=>error.code==='EXCLUDED_RESULT_FILE');
    }
    write('config.json','SECRET_MUST_NOT_APPEAR');write('not-registered.txt','UNREGISTERED_MUST_NOT_APPEAR');
    const decoded=unzip((await createResultArchive(ws,session,files)).buffer);assert.equal(decoded.size,files.length);
    assert(![...decoded.values()].some(bytes=>bytes.toString().includes('MUST_NOT_APPEAR')));
  });
  await test('missing files fail explicitly and file-count/byte budgets fail before a partial ZIP',async()=>{
    const missing={...files[0],path:'exports/run/missing.csv',url:artifactDownloadUrl(session,'exports/run/missing.csv')};
    await assert.rejects(createResultArchive(ws,session,[missing]),error=>error.code==='RESULT_FILE_MISSING'&&error.status===404);
    for(const limits of [{files:1},{fileBytes:1},{totalBytes:1}])
      await assert.rejects(createResultArchive(ws,session,files,limits),error=>error.status===413);
  });
  await test('duplicate normalized names are refused',async()=>{
    const collision={...files[1],path:files[1].path.toUpperCase(),url:artifactDownloadUrl(session,files[1].path.toUpperCase())};
    await assert.rejects(createResultArchive(ws,session,[files[1],collision]),error=>error.code==='RESULT_PATH_COLLISION');
  });
  await test('directory junctions and hard links cannot expose outside files',async()=>{
    const outside=path.join(root,'outside');fs.mkdirSync(outside);fs.writeFileSync(path.join(outside,'outside-result.txt'),'SECRET');
    fs.symlinkSync(outside,path.join(ws,'linked'),process.platform==='win32'?'junction':'dir');
    const linked={path:'linked/outside-result.txt',url:artifactDownloadUrl(session,'linked/outside-result.txt')};
    await assert.rejects(createResultArchive(ws,session,[linked]),error=>error.code==='LINKED_RESULT_PATH');
    assert.equal(attachDownloadUrls(session,ws,{downloads:[linked]}).downloads.length,0);
    fs.linkSync(path.join(outside,'outside-result.txt'),path.join(ws,'hard.txt'));
    assert.throws(()=>openResultFile(ws,'hard.txt'),error=>error.code==='LINKED_RESULT_PATH');
    fs.unlinkSync(path.join(ws,'hard.txt'));fs.unlinkSync(path.join(ws,'linked'));
  });
  await test('an external inode opened during a transient directory swap is rejected and closed',()=>{
    const target=path.join(ws,files[0].path),outside=path.join(root,'outside/outside-result.txt');
    const originalLstat=fs.lstatSync,originalOpen=fs.openSync,originalClose=fs.closeSync;
    let calls=0,opened,closed=false;
    try{
      fs.lstatSync=function(value,...args){
        if(path.resolve(value)===target&&++calls===2)return originalLstat(outside,...args);
        return originalLstat(value,...args);
      };
      fs.openSync=function(value,...args){
        if(path.resolve(value)===target){opened=originalOpen(outside,...args);return opened;}
        return originalOpen(value,...args);
      };
      fs.closeSync=function(fd){if(fd===opened)closed=true;return originalClose(fd);};
      assert.throws(()=>openResultFile(ws,files[0].path),error=>error.code==='RESULT_FILES_CHANGED');
      assert(closed,'The rejected external descriptor must be closed.');
    }finally{fs.lstatSync=originalLstat;fs.openSync=originalOpen;fs.closeSync=originalClose;}
  });
  await test('workspace identity changes during file opening are rejected',()=>{
    const original=fs.lstatSync;let calls=0;
    try{
      fs.lstatSync=function(value,...args){
        const stat=original(value,...args);
        if(path.resolve(value)===ws&&++calls>=3)return Object.assign(Object.create(Object.getPrototypeOf(stat)),stat,{ino:typeof stat.ino==='bigint'?1n:1});
        return stat;
      };
      assert.throws(()=>openResultFile(ws,files[0].path),error=>error.code==='RESULT_FILES_CHANGED');
    }finally{fs.lstatSync=original;}
  });
  await test('concurrent generation is bounded and rejected calls do not leave the exporter locked',async()=>{
    const first=createResultArchive(ws,session,files);
    await assert.rejects(createResultArchive(ws,session,files),error=>error.code==='RESULT_ARCHIVE_BUSY'&&error.status===429);
    await first;assert.equal((await createResultArchive(ws,session,files)).fileCount,files.length);
  });
  await test('successful-event collection and latest-turn selection keep their scope',()=>{
    const events=[{type:'user'},{type:'tool_result',result:{downloads:[files[0]]}},
      {type:'user'},{type:'tool_result',isError:true,result:{downloads:[files[1]]}},
      {type:'tool_result',result:{downloads:[files[2]]}},{type:'user',text:'download'}];
    assert.deepEqual(collectDownloads(events),[files[0],files[2]]);assert.deepEqual(latestDownloads(events),[files[2]]);
  });
  console.log(`PASS ${tests} result ZIP and security checks; independent Python zipfile verification passed.`);
}finally{
  assert.equal(path.dirname(path.resolve(root)),path.resolve(os.tmpdir()));assert(path.basename(root).startsWith('perfumer-result-zip-'));
  fs.rmSync(root,{recursive:true,force:true});
}
