import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {createRequire} from 'node:module';const require=createRequire(import.meta.url),{createStorage}=require('../profile-storage.cjs'),{childBounds}=require('../window-placement.cjs'),S=require('../settings.cjs');
function fixture(){const root=fs.mkdtempSync(path.join(os.tmpdir(),'perfumer-profile-test-'));const options={defaultProfile:path.join(root,'production'),appData:path.join(root,'appdata'),localAppData:path.join(root,'local'),isPackaged:false,testBootstrap:path.join(root,'bootstrap'),developmentRoot:path.join(root,'development'),installDir:path.join(root,'install')};return {root,options,storage:createStorage(options),destination(name='destination'){const p=path.join(root,name);fs.mkdirSync(p);return p;}};}
test('verified migration retains personal files, keeps managed roots and activates only after quiescence',async()=>{
 const f=fixture(),s=f.storage,dest=f.destination(),events=[];for(const dir of ['chats','uploads','results','memory','runtime/qe','model-updates/release'])fs.mkdirSync(path.join(s.data,dir),{recursive:true});
 for(const name of ['config.json','chats/a.json','uploads/中文 structure.cif','results/result.txt','memory/MEMORY.md'])fs.writeFileSync(path.join(s.data,name),'fixture-'+name);
 fs.writeFileSync(path.join(s.data,'runtime/qe/prefix.txt'),s.data);fs.writeFileSync(path.join(s.data,'model-updates/release/model.pt'),'stable');
 s.choose(dest);await s.migrate({quiesce:()=>{events.push('stopped');assert.equal(fs.readdirSync(dest).length,0);},beforeCommit:()=>{events.push('verified');assert.equal(fs.existsSync(s.pointerFile),false);}});
 assert.deepEqual(events,['stopped','verified']);const after=createStorage(f.options);assert.equal(after.profile,dest);assert.equal(after.managedDataDir,s.data);
 for(const name of ['config.json','chats/a.json','uploads/中文 structure.cif','results/result.txt','memory/MEMORY.md'])assert.deepEqual(fs.readFileSync(path.join(after.data,name)),fs.readFileSync(path.join(s.data,name)));
 assert.equal(fs.existsSync(path.join(after.data,'runtime')),false);assert.equal(fs.existsSync(path.join(after.data,'model-updates')),false);assert.equal(fs.existsSync(path.join(s.data,'runtime/qe/prefix.txt')),true);
 const next=f.destination('second');after.choose(next);await after.migrate();assert.equal(createStorage(f.options).managedDataDir,s.data);
});
test('copy/commit failure restores workspace callback and leaves original pointer active',async()=>{
 const f=fixture(),s=f.storage,dest=f.destination();fs.writeFileSync(path.join(s.data,'config.json'),'test-secret-not-logged');s.choose(dest);let resumed=false;
 await assert.rejects(s.migrate({quiesce:()=>{},beforeCommit:()=>{throw Object.assign(Error('fixture failure'),{code:'INJECTED_FAILURE'});},resume:()=>{resumed=true;}}),/fixture failure/);
 assert.equal(resumed,true);assert.equal(createStorage(f.options).profile,s.profile);assert.equal(fs.existsSync(s.pointerFile),false);assert.equal(fs.existsSync(path.join(dest,'data/config.json')),true);assert.equal(s.info().migration.errorCode,'INJECTED_FAILURE');
});
test('incomplete/missing migrated destination falls back to preserved previous profile',async()=>{
 const f=fixture(),s=f.storage,dest=f.destination();s.choose(dest);await s.migrate();fs.unlinkSync(path.join(dest,'desktop-migration-ready.json'));const after=createStorage(f.options);assert.equal(after.profile,s.profile);assert.equal(after.info().recovery,'PREVIOUS_PROFILE_RESTORED');
});
test('restart scheduling failure can roll back only its own committed pointer',async()=>{
 const f=fixture(),s=f.storage,dest=f.destination();s.choose(dest);await s.migrate();s.rollbackActivation();assert.equal(fs.existsSync(s.pointerFile),false);assert.equal(createStorage(f.options).profile,s.profile);assert.equal(fs.existsSync(path.join(dest,'desktop-migration-ready.json')),true);assert.throws(()=>s.rollbackActivation(),{code:'POINTER_CHANGED'});
});
test('known session workspace fields rebase, while user prose, uploads and external paths are unchanged',async()=>{
 const f=fixture(),s=f.storage,dest=f.destination(),workspace=path.join(s.data,'workspaces/s_fixture'),original=path.join(workspace,'structure.json'),external=path.join(f.root,'external.cif');fs.mkdirSync(workspace,{recursive:true});fs.writeFileSync(original,'{}');fs.writeFileSync(external,'external');fs.mkdirSync(path.join(s.data,'sessions'));
 const session={id:'s_fixture',messages:[{role:'user',content:original},{role:'assistant',content:[{type:'toolCall',arguments:{structure_spec:original}}]},{role:'toolResult',content:[{type:'text',text:JSON.stringify({structure_path:original,provenance:{model_path:external}})}]}],events:[{type:'tool_call',arguments:JSON.stringify({structure_spec:original,unknown:original})},{type:'tool_result',result:{structure_path:original,cif_path:external,artifacts:{structure:original}}}],memory:{notes:original}};
 fs.writeFileSync(path.join(s.data,'sessions/s_fixture.json'),JSON.stringify(session));fs.writeFileSync(path.join(workspace,'user.json'),JSON.stringify({path:original}));s.choose(dest);await s.migrate();
 const migrated=JSON.parse(fs.readFileSync(path.join(dest,'data/sessions/s_fixture.json'))),newPath=path.join(dest,'data/workspaces/s_fixture/structure.json');assert.equal(JSON.parse(migrated.events[0].arguments).structure_spec,newPath);assert.equal(JSON.parse(migrated.events[0].arguments).unknown,original);assert.equal(migrated.events[1].result.structure_path,newPath);assert.equal(migrated.events[1].result.cif_path,external);assert.equal(migrated.events[1].result.artifacts.structure,newPath);assert.equal(JSON.parse(migrated.messages[2].content[0].text).structure_path,newPath);assert.equal(migrated.messages[0].content,original);assert.equal(migrated.memory.notes,original);assert.equal(fs.readFileSync(path.join(dest,'data/workspaces/s_fixture/user.json'),'utf8'),JSON.stringify({path:original}));
});
test('multiple invalid destinations recover the last preserved valid profile in the chain',async()=>{
 const f=fixture(),a=f.storage,b=f.destination('b'),c=f.destination('c');a.choose(b);await a.migrate();const second=createStorage(f.options);second.choose(c);await second.migrate();fs.unlinkSync(path.join(c,'desktop-migration-ready.json'));fs.renameSync(path.join(b,'data'),path.join(b,'preserved-but-unavailable-data'));const recovered=createStorage(f.options);assert.equal(recovered.profile,a.profile);assert.equal(fs.existsSync(path.join(b,'data')),false);
});
test('nonempty, overlapping, app, bootstrap and redirected destinations are rejected',()=>{
 const f=fixture(),s=f.storage,nonempty=f.destination();fs.writeFileSync(path.join(nonempty,'keep'),'untouched');assert.throws(()=>s.choose(nonempty),{code:'DESTINATION_NOT_EMPTY'});assert.throws(()=>s.choose(s.profile),{code:'OVERLAPPING_DIRECTORY'});assert.throws(()=>s.choose(f.root),{code:'OVERLAPPING_DIRECTORY'});
 fs.mkdirSync(f.options.installDir);assert.throws(()=>s.choose(f.options.installDir),{code:'OVERLAPPING_DIRECTORY'});assert.throws(()=>s.choose(s.bootstrap),{code:'OVERLAPPING_DIRECTORY'});
 const real=f.destination('real'),link=path.join(f.root,'linked');fs.symlinkSync(real,link,process.platform==='win32'?'junction':'dir');assert.throws(()=>s.choose(link),{code:'REPARSE_POINT'});fs.unlinkSync(link);assert.equal(fs.existsSync(real),true);
});
test('source junction aborts snapshot, preserves target contents and invokes recovery',async()=>{
 const f=fixture(),s=f.storage,dest=f.destination(),other=f.destination('outside');fs.writeFileSync(path.join(other,'do-not-copy'),'external');const link=path.join(s.data,'linked');fs.symlinkSync(other,link,process.platform==='win32'?'junction':'dir');s.choose(dest);let resumed=false;await assert.rejects(s.migrate({resume:()=>{resumed=true;}}),{code:'REPARSE_POINT'});assert.equal(resumed,true);assert.equal(fs.existsSync(s.pointerFile),false);assert.equal(fs.existsSync(path.join(dest,'data/linked/do-not-copy')),false);fs.unlinkSync(link);
});
test('explicit override never reads production pointer and cannot migrate',()=>{
 const f=fixture(),override=path.join(f.root,'override'),s=createStorage({...f.options,isPackaged:true,override});assert.equal(s.profile,override);assert.equal(s.info().canChange,false);assert.throws(()=>s.choose(f.destination()),{code:'EXPLICIT_PROFILE_OVERRIDE'});assert.ok(s.bootstrap.startsWith(override));
});
test('platform bootstrap is stable and development ignores real user profile',()=>{
 const f=fixture(),dev=createStorage({...f.options,testBootstrap:undefined});assert.ok(dev.profile.startsWith(f.options.developmentRoot));assert.equal(fs.existsSync(f.options.defaultProfile),false);
 const mac=createStorage({...f.options,isPackaged:true,platform:'darwin',defaultProfile:path.join(f.options.appData,'Perfumer')});assert.equal(mac.bootstrap,path.join(f.options.appData,'Perfumer/bootstrap'));assert.equal(mac.cache,path.join(mac.bootstrap,'cache'));
});
test('backend keeps personal data and managed QE/model paths separate',()=>{
 const f=fixture(),env=S.environment(f.options.installDir,'new-personal-data',{},f.storage.data);assert.equal(env.PERFUMER_DATA_DIR,'new-personal-data');assert.equal(env.PERFUMER_QE_CONFIG,path.join(f.storage.data,'qe-config.json'));
});
test('child geometry centers on parent, clamps to negative-coordinate work area and supports small screens',()=>{
 assert.deepEqual(childBounds({x:50,y:45,width:1200,height:850},{x:0,y:0,width:1920,height:1040},{width:1080,height:900,minWidth:800,minHeight:650}),{x:110,y:20,width:1080,height:900,minWidth:800,minHeight:650,resizable:true,movable:true});
 const small=childBounds({x:-200,y:-100,width:800,height:500},{x:-1280,y:0,width:1280,height:600},{width:1080,height:900,minWidth:800,minHeight:650});assert.equal(small.x,-1080);assert.equal(small.y,0);assert.equal(small.height,600);assert.equal(small.minHeight,600);
});
