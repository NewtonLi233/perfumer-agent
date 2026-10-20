const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {pipeline}=require('node:stream/promises');
const {Transform}=require('node:stream');
const POINTER='desktop-profile-location.json',META='desktop-storage.json',RECEIPT='desktop-migration-ready.json';
const failure=code=>Object.assign(Error(code),{code});
function systemPath(file){let value=path.resolve(file);if(process.platform==='darwin')for(const name of ['tmp','var','etc'])if(value==='/'+name||value.startsWith('/'+name+'/')){const alias='/'+name;if(fs.lstatSync(alias).isSymbolicLink()&&fs.realpathSync(alias)==='/private/'+name)value='/private'+value;}return value;}
function canonical(file){let current=systemPath(file),suffix=[];while(!fs.existsSync(current)){const parent=path.dirname(current);if(parent===current)break;suffix.unshift(path.basename(current));current=parent;}return path.join(fs.existsSync(current)?fs.realpathSync.native(current):current,...suffix);}
function same(a,b){const normalize=p=>process.platform==='win32'?canonical(p).toLowerCase():canonical(p);return normalize(a)===normalize(b);}
function inside(child,parent){const relative=path.relative(canonical(parent),canonical(child));return relative===''||(!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative));}
function safePath(file){
  let current=systemPath(file);
  while(true){try{if(fs.lstatSync(current).isSymbolicLink())throw failure('REPARSE_POINT');}catch(error){if(error.code!=='ENOENT')throw error;}const parent=path.dirname(current);if(parent===current)break;current=parent;}
}
function read(file){try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch{return null;}}
function atomic(file,value){const temp=file+'.'+crypto.randomBytes(8).toString('hex')+'.tmp';const fd=fs.openSync(temp,'wx');try{fs.writeFileSync(fd,JSON.stringify(value,null,2));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}fs.renameSync(temp,file);}
function managedDirectory(profile){const meta=read(path.join(profile,META));return meta?.schema===1&&typeof meta.managedDataDir==='string'&&path.isAbsolute(meta.managedDataDir)?meta.managedDataDir:path.join(profile,'data');}
function relocateRecord(file,relative,source,destination){
  const name=relative.replaceAll(path.sep,'/');if(name!=='desktop-settings.json'&&!/^data\/sessions\/(?:archive\/)?[A-Za-z0-9_-]+\.json$/.test(name)&&!/^data\/workspaces\/[A-Za-z0-9_-]+\/(?:relaxation-state|ai-state)\.json$/.test(name))return false;
  const value=read(file);if(!value||typeof value!=='object')return false;
  const oldWorkspace=path.join(source,'data/workspaces'),newWorkspace=path.join(destination,'data/workspaces');let changed=false;
  function relocate(text,from=oldWorkspace,to=newWorkspace){if(typeof text!=='string'||!path.isAbsolute(text)||!inside(text,from))return text;const next=path.join(to,path.relative(canonical(from),canonical(text)));if(next!==text)changed=true;return next;}
  const pathKeys=new Set(['path','workspace','workspaceRoot','structure_spec','structure_path','cif_path','input_path','output_path','output_dir','cwd']);
  function structured(item,key=''){
    if(typeof item==='string')return pathKeys.has(key)?relocate(item):item;
    if(Array.isArray(item))return item.map(entry=>structured(entry,key));
    if(!item||typeof item!=='object')return item;
    for(const [field,child]of Object.entries(item))item[field]=['artifacts','qe_artifacts'].includes(key)?relocate(child):structured(child,field);
    return item;
  }
  function encoded(item){if(typeof item!=='string')return structured(item);try{const parsed=JSON.parse(item);if(!parsed||typeof parsed!=='object')return item;const before=JSON.stringify(parsed);structured(parsed);return before===JSON.stringify(parsed)?item:JSON.stringify(parsed);}catch{return item;}}
  if(/^data\/sessions\/(?:archive\/)?[A-Za-z0-9_-]+\.json$/.test(name)&&typeof value.id==='string'&&Array.isArray(value.events)&&Array.isArray(value.messages)){
    for(const event of value.events){if(event.type==='upload')event.path=relocate(event.path);if(event.type==='tool_call')event.arguments=encoded(event.arguments);if(event.type==='tool_result')event.result=structured(event.result);}
    for(const message of value.messages){
      if(message.role==='toolResult'){message.details=structured(message.details);if(typeof message.content==='string')message.content=encoded(message.content);else for(const block of message.content||[])if(block.type==='text')block.text=encoded(block.text);}
      if(message.role==='assistant')for(const block of Array.isArray(message.content)?message.content:[])if(block.type==='toolCall')block.arguments=encoded(block.arguments);
    }
    value.memory=structured(value.memory);
  }else if(/^data\/workspaces\/[A-Za-z0-9_-]+\/(?:relaxation-state|ai-state)\.json$/.test(name))structured(value);
  else if(name==='desktop-settings.json'&&typeof value.material_library==='string'&&!inside(value.material_library,path.join(source,'data/runtime'))&&!inside(value.material_library,path.join(source,'data/model-updates')))value.material_library=relocate(value.material_library,path.join(source,'data'),path.join(destination,'data'));
  if(changed){atomic(file,value);const written=read(file);if(JSON.stringify(written)!==JSON.stringify(value))throw failure('COPY_VERIFICATION_FAILED');}return changed;
}
function createStorage({defaultProfile,appData,localAppData,platform=process.platform,isPackaged=false,override,testBootstrap,developmentRoot,installDir,onProgress=()=>{}}){
  // Development and explicit test profiles never consult a production pointer.
  const bootstrap=systemPath(override?path.join(override,'.desktop-bootstrap'):!isPackaged?(testBootstrap||path.join(developmentRoot,'bootstrap')):path.join(platform==='win32'?(localAppData||appData):appData,'Perfumer','bootstrap'));
  const fallback=systemPath(override||(!isPackaged?(testBootstrap?path.join(bootstrap,'profile'):path.join(developmentRoot,'profile')):defaultProfile));
  safePath(bootstrap);fs.mkdirSync(bootstrap,{recursive:true});safePath(bootstrap);
  const pointerFile=path.join(bootstrap,POINTER),pointer=override?null:read(pointerFile);
  let profile=fallback,recovery=null;
  if(pointer?.schema===1&&path.isAbsolute(pointer.profile||'')){
    const receipt=read(path.join(pointer.profile,RECEIPT));
    try{safePath(pointer.profile);if(receipt?.schema===1&&receipt.id===pointer.id&&same(receipt.destination,pointer.profile)&&fs.statSync(path.join(pointer.profile,'data')).isDirectory())profile=pointer.profile;else throw failure('MIGRATION_INCOMPLETE');}
    catch{
      const candidates=Array.isArray(pointer.fallbacks)?pointer.fallbacks:[{profile:pointer.previous}];
      profile=candidates.find(item=>{try{if(!path.isAbsolute(item.profile||''))return false;safePath(item.profile);return fs.statSync(path.join(item.profile,'data')).isDirectory()&&(!item.id||read(path.join(item.profile,RECEIPT))?.id===item.id);}catch{return false;}})?.profile||fallback;recovery='PREVIOUS_PROFILE_RESTORED';
    }
  }
  safePath(profile);fs.mkdirSync(path.join(profile,'data'),{recursive:true});
  const managedDataDir=systemPath(managedDirectory(profile)),cache=path.join(bootstrap,'cache');safePath(managedDataDir);safePath(cache);fs.mkdirSync(cache,{recursive:true});
  let state={phase:'idle',bytes:0,total:0},candidate=null,committedId=null;
  const emit=patch=>{state={...state,...patch};onProgress(info());};
  const info=()=>({path:profile,dataPath:path.join(profile,'data'),dependencyPath:managedDataDir,canChange:!override,reason:override?'EXPLICIT_PROFILE_OVERRIDE':undefined,recovery,migration:{...state},destination:candidate});
  function validate(destination){
    if(override)throw failure('EXPLICIT_PROFILE_OVERRIDE');
    if(typeof destination!=='string'||!path.isAbsolute(destination)||destination.includes('\0'))throw failure('INVALID_DESTINATION');
    destination=systemPath(destination);safePath(destination);
    for(const protectedPath of [profile,bootstrap,installDir,managedDataDir].filter(Boolean))if(inside(destination,protectedPath)||inside(protectedPath,destination))throw failure('OVERLAPPING_DIRECTORY');
    if(!fs.statSync(destination).isDirectory())throw failure('INVALID_DESTINATION');
    if(fs.readdirSync(destination).length)throw failure('DESTINATION_NOT_EMPTY');
    const probe=path.join(destination,'.perfumer-write-'+crypto.randomBytes(6).toString('hex'));fs.writeFileSync(probe,'',{flag:'wx'});fs.unlinkSync(probe);
    return destination;
  }
  function choose(destination){candidate=null;candidate=validate(destination);emit({phase:'selected',bytes:0,total:0,errorCode:undefined});return info();}
  function excluded(relative,absolute){
    const top=relative.split(path.sep)[0];
    return (inside(bootstrap,profile)&&inside(absolute,bootstrap))||(inside(cache,profile)&&inside(absolute,cache))||[META,RECEIPT,'desktop-instance.json','desktop.log','desktop.log.previous','SingletonLock','SingletonCookie','SingletonSocket','Cache','Code Cache','GPUCache','DawnCache','DawnGraphiteCache','DawnWebGPUCache','Crashpad','ShaderCache','GrShaderCache','Session Storage','blob_storage','.desktop-bootstrap'].includes(top)||['data/runtime','data/model-updates'].some(p=>relative.replaceAll(path.sep,'/')===p||relative.replaceAll(path.sep,'/').startsWith(p+'/'));
  }
  async function migrate({quiesce,resume,beforeCommit}={}){
    if(!candidate||!['selected','failed'].includes(state.phase))throw failure('DESTINATION_REQUIRED');
    const destination=candidate,id=crypto.randomUUID();let stopped=false,committed=false;
    emit({phase:'stopping',bytes:0,total:0,errorCode:undefined});
    try{
      validate(destination);
      // Snapshot begins only after all application writers acknowledge shutdown.
      stopped=true;await quiesce?.();
      const entries=[];let total=0,rebasedRecords=0;
      function scan(folder,relative=''){
        safePath(folder);
        for(const entry of fs.readdirSync(folder,{withFileTypes:true})){
          const rel=path.join(relative,entry.name),src=path.join(profile,rel);if(excluded(rel,src))continue;
          safePath(src);const stat=fs.lstatSync(src);if(stat.isSymbolicLink()||(!stat.isDirectory()&&!stat.isFile()))throw failure('REPARSE_POINT');
          if(stat.isDirectory()){entries.push({rel,directory:true});scan(src,rel);}else{entries.push({rel,size:stat.size,mtime:stat.mtimeMs});total+=stat.size;}
        }
      }
      scan(profile);emit({phase:'copying',total});
      for(const entry of entries){
        const src=path.join(profile,entry.rel),dest=path.join(destination,entry.rel);safePath(src);safePath(path.dirname(dest));
        if(entry.directory){fs.mkdirSync(dest);continue;}
        const hash=crypto.createHash('sha256');let bytes=0,last=0;
        await pipeline(fs.createReadStream(src),new Transform({transform(chunk,_enc,callback){hash.update(chunk);bytes+=chunk.length;const now=Date.now();if(now-last>100){emit({bytes:state.bytes+bytes});bytes=0;last=now;}callback(null,chunk);}}),fs.createWriteStream(dest,{flags:'wx'}));
        emit({bytes:state.bytes+bytes});safePath(src);safePath(dest);
        const stat=fs.statSync(src);if(stat.size!==entry.size||stat.mtimeMs!==entry.mtime)throw failure('SOURCE_CHANGED');
        const copied=crypto.createHash('sha256');for await(const chunk of fs.createReadStream(dest))copied.update(chunk);if(hash.digest('hex')!==copied.digest('hex'))throw failure('COPY_VERIFICATION_FAILED');
        // Only application-owned records have defined path fields. Uploaded
        // JSON, prose, API configuration and external paths remain byte exact.
        if(relocateRecord(dest,entry.rel,profile,destination))rebasedRecords++;
      }
      atomic(path.join(destination,META),{schema:1,managedDataDir});
      atomic(path.join(destination,RECEIPT),{schema:1,id,destination,previous:profile,files:entries.filter(e=>!e.directory).length,bytes:total,rebasedRecords});
      emit({phase:'activating',bytes:total});await beforeCommit?.();
      safePath(destination);safePath(bootstrap);
      const fallbacks=[{profile,id:read(path.join(profile,RECEIPT))?.id},...(Array.isArray(pointer?.fallbacks)?pointer.fallbacks:[])].filter((item,index,all)=>all.findIndex(other=>same(other.profile,item.profile))===index).slice(0,32);
      atomic(pointerFile,{schema:1,id,profile:destination,previous:profile,fallbacks});committed=true;committedId=id;
      emit({phase:'restarting'});return {destination,previous:profile,managedDataDir};
    }catch(error){
      emit({phase:'failed',errorCode:error.code||'MIGRATION_FAILED'});
      // Keep the original profile and any partial copy. A failed target is never
      // selected by the boot pointer and must not be silently overwritten.
      if(stopped&&!committed)await resume?.();
      throw error;
    }
  }
  function rollbackActivation(){
    if(!committedId||read(pointerFile)?.id!==committedId)throw failure('POINTER_CHANGED');
    if(pointer)atomic(pointerFile,pointer);else fs.unlinkSync(pointerFile);
    committedId=null;emit({phase:'failed',errorCode:'RESTART_FAILED'});
  }
  return {profile,data:path.join(profile,'data'),managedDataDir,bootstrap,cache,pointerFile,info,choose,migrate,validate,rollbackActivation};
}
module.exports={createStorage,managedDirectory,safePath,inside};
