import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {runOwnedProcess} from '../src/owned-process.mjs';
import {testOutputRoot} from './test-paths.mjs';
const app=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const validation=path.join(testOutputRoot,'boundaries');fs.mkdirSync(validation,{recursive:true});
const root=fs.mkdtempSync(path.join(validation,'owned-'));
const fixture=path.join(root,'tree.cjs');
fs.writeFileSync(fixture,`const fs=require('fs'),{spawn}=require('child_process');
const mode=process.argv[2],record=process.argv[3];
if(mode==='root') {const leaf=spawn(process.execPath,[__filename,'leaf',record],{stdio:['ignore','inherit','inherit'],windowsHide:true});fs.writeFileSync(record,JSON.stringify({root:process.pid,leaf:leaf.pid}));if(process.argv[4]==='exit')setTimeout(()=>process.exit(0),750);}
if(mode==='leaf') {const grandchild=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['ignore','inherit','inherit'],windowsHide:true});fs.writeFileSync(record+'.leaf',JSON.stringify({leaf:process.pid,grandchild:grandchild.pid}));}
console.log('fixture started '+mode);setInterval(()=>{},1000);`);
const alive=pid=>{try{process.kill(pid,0);return true;}catch{return false;}};
const sentinel=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});
const evidence={root,platform:process.platform,sentinel:sentinel.pid,cases:[]};
try {
  for(const mode of ['cancel','exit']) {
    const file=path.join(root,mode+'.json'),controller=new AbortController();let stdout='';
    const started=Date.now();
    const pending=runOwnedProcess(process.execPath,[fixture,'root',file,mode],{cwd:root,env:process.env,signal:controller.signal,graceMs:250,settleMs:1500,onStdout:chunk=>{stdout+=chunk;},onStderr:chunk=>process.stderr.write(chunk)}).then(value=>({value}),error=>({error:{name:error.name,message:error.message}}));
    for(let i=0;i<300&&!fs.existsSync(file+'.leaf');i++) await delay(25);
    if(!fs.existsSync(file+'.leaf')) {controller.abort();const result=await pending;assert.fail('Fixture did not start: '+JSON.stringify(result));}
    const tree={...JSON.parse(fs.readFileSync(file)),...JSON.parse(fs.readFileSync(file+'.leaf'))};
    if(mode==='cancel') controller.abort();
    const result=await Promise.race([pending,delay(4000).then(()=>({timedOut:true}))]);
    await delay(100);
    assert(!result.timedOut,'Owned work must settle promptly');
    if(mode==='cancel') assert.equal(result.error?.name,'AbortError');else assert.equal(result.value?.code,0);
    const remaining=Object.fromEntries(Object.entries(tree).map(([name,pid])=>[name,alive(pid)]));
    assert(Object.values(remaining).every(v=>v===false),'No root, child or grandchild may remain');
    assert(alive(sentinel.pid),'An unrelated process must remain alive');assert.match(stdout,/fixture started/);
    evidence.cases.push({mode,tree,result,remaining,elapsed_ms:Date.now()-started,unrelated_alive:true});
  }
} finally {sentinel.kill();}
fs.writeFileSync(path.join(root,'evidence.json'),JSON.stringify(evidence,null,2));console.log(JSON.stringify({passed:true,evidence:path.join(root,'evidence.json')},null,2));
