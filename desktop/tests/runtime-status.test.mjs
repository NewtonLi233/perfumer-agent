import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
const {createRuntimeStatus}=createRequire(import.meta.url)('../runtime-status.cjs');

function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'perfumer-runtime-status-'));
  fs.mkdirSync(path.join(root,'runtime','python'),{recursive:true});
  fs.writeFileSync(path.join(root,'runtime','python','python.exe'),'test fixture');
  fs.writeFileSync(path.join(root,'SCIENCE-BUNDLE.json'),'{}');
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return root;
}
test('opening dependency status never launches heavyweight scientific imports',t=>{
  let calls=0;const status=createRuntimeStatus({root:fixture(t),run:()=>{calls++;throw Error('Unexpected import');}});
  for(let n=0;n<10;n++)assert.equal(status.snapshot().state,'included');
  assert.equal(calls,0);
});
test('explicit import check is asynchronous and duplicate clicks share one process',async t=>{
  let finish,calls=0;
  const status=createRuntimeStatus({root:fixture(t),run:(_exe,_args,options)=>{calls++;assert.equal(options.timeout,45000);return new Promise(resolve=>{finish=resolve;});}});
  const first=status.check(),second=status.check();
  assert.equal(first,second);assert.equal(calls,1);assert.equal(status.snapshot().state,'checking');
  finish('Library warning\nReady — Python 3.12.10; PyTorch 2.5.1+cpu; MACE 0.3.16\n');
  const result=await first;assert.equal(result.state,'ready');assert.equal(result.message,'Perfumer relax model v1.0 scientific runtime is ready.');assert.doesNotMatch(result.message,/warning/);
  assert.equal(status.snapshot().state,'ready');assert.equal(calls,1);
});
test('missing runtime and failed checks produce actionable status without a startup exception',async t=>{
  const root=fixture(t),status=createRuntimeStatus({root,run:async()=>{throw Error('Missing runtime dependency');}});
  assert.equal((await status.check()).state,'failed');
  fs.unlinkSync(path.join(root,'runtime','python','python.exe'));
  assert.equal(status.snapshot().state,'missing');assert.equal((await status.check()).state,'missing');
});
