/** Real tool-to-worker discovery against a synthetic two-atom library, in a temp data root. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {test,after} from 'node:test';
import {spawnSync} from 'node:child_process';

const app=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const temporary=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'perfumer-library-tools-')));
const installed=path.join(temporary,'material-library');
const fixture=spawnSync(process.env.PERFUMER_PYTHON||(process.platform==='win32'?'python':'python3'),
  [path.join(app,'scripts/create-test-library.py'),installed],{encoding:'utf8',windowsHide:true});
assert.equal(fixture.status,0,fixture.stderr);
process.env.PERFUMER_DATA_DIR=temporary;
process.env.PERFUMER_MATERIAL_LIBRARY_DIR=installed;
const {createMaterialTools}=await import('../src/tools.mjs');
after(()=>{
  const relative=path.relative(fs.realpathSync.native(os.tmpdir()),path.resolve(temporary));
  assert(relative&&!relative.startsWith('..')&&!path.isAbsolute(relative));
  fs.rmSync(temporary,{recursive:true,force:true});
});

test('material discovery has bounded schemas and ignores monolayer preparation intent',async()=>{
  const tools=createMaterialTools('discovery',{monolayer:true,vacuum_A:20});
  const search=tools.find(tool=>tool.name==='search_material_library');
  const load=tools.find(tool=>tool.name==='load_material_library_structure');
  assert(search&&load);
  assert.equal(search.parameters.additionalProperties,false);
  assert.equal(search.parameters.properties.limit.maximum,20);
  assert.equal(search.parameters.properties.offset.maximum,10000);
  assert.equal(load.parameters.properties.record_id.type,'integer');
  const found=await search.execute('search',{query:'GeSi',limit:1},undefined,()=>{});
  assert.equal(found.details.total,1);
  assert.equal(found.details.candidates[0].record_id,7);
  assert.equal(found.details.geometry_match,false);
  const loaded=await load.execute('load',{record_id:7},undefined,()=>{});
  assert.equal(loaded.details.n_atoms,2);
  assert.equal(loaded.details.qe_verified,false);
  // A path relative to the conversation workspace, like every other structure_path.
  assert.equal(path.basename(loaded.details.structure_path),loaded.details.structure_path);
  const exported=JSON.parse(fs.readFileSync(path.join(temporary,'workspaces','discovery',loaded.details.structure_path),'utf8'));
  assert.deepEqual(Object.keys(exported).sort(),['lattice','pbc','sites']);
  assert.equal(exported.sites.length,2);
  assert.deepEqual(exported.pbc,[true,true,true],'Discovery must not extract a monolayer.');
  assert(loaded.details.artifact_urls.structure.startsWith('/artifacts/discovery/library-input-7-'));
  const control=path.join(temporary,'workspaces/discovery','.perfumer-jobs');
  const jobs=fs.readdirSync(control,{withFileTypes:true}).filter(entry=>entry.isDirectory())
    .flatMap(entry=>fs.readdirSync(path.join(control,entry.name)).filter(name=>name.startsWith('job-')).map(name=>path.join(control,entry.name,name)));
  assert.equal(jobs.length,2,'Both discovery calls record their own private job.');
  for(const file of jobs){
    const {params}=JSON.parse(fs.readFileSync(file,'utf8'));
    assert(!('require_monolayer' in params));assert(!('vacuum_A' in params));
  }
});

test('worker enforces bounds when a caller bypasses JSON schema, and cancellation creates no job',async()=>{
  const tools=createMaterialTools('invalid');
  const search=tools.find(tool=>tool.name==='search_material_library');
  const load=tools.find(tool=>tool.name==='load_material_library_structure');
  await assert.rejects(search.execute('bad',{query:'Si',limit:100}),/limit must be an integer/);
  await assert.rejects(load.execute('bad',{record_id:'..\\outside.json'}),/positive library record/);
  const controller=new AbortController();controller.abort();
  const cancelled=createMaterialTools('cancelled').find(tool=>tool.name==='search_material_library');
  await assert.rejects(cancelled.execute('cancel',{query:'Si'},controller.signal),{name:'AbortError'});
  assert(!fs.existsSync(path.join(temporary,'workspaces/cancelled')));
});
