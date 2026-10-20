'use strict';
/** Signed, data-only scientific releases. Never extracts archives or replaces app code. */
const fs=require('node:fs');
const path=require('node:path');
const https=require('node:https');
const crypto=require('node:crypto');
const {spawn}=require('node:child_process');
const {Transform}=require('node:stream');
const {pipeline}=require('node:stream/promises');
const COMPATIBILITY='perfumer-relax-potential-v1';
const BUILTIN={version:'bundled',releaseVersion:'1.0.0',label:'Perfumer relax model v1.0'};
const FILES={relax_model:'Perfumer-relax-model.model'};
const jobs=new Set();
function error(code,message=code){return Object.assign(new Error(message),{code});}
function read(file,fallback=null){try{if(fs.statSync(file).size>65536)throw error('INVALID_MANIFEST','Model metadata is too large');return JSON.parse(fs.readFileSync(file,'utf8'));}catch(e){if(e.code==='ENOENT')return fallback;throw e;}}
function atomic(file,value){fs.mkdirSync(path.dirname(file),{recursive:true});const temp=file+'.'+crypto.randomUUID()+'.tmp';fs.writeFileSync(temp,JSON.stringify(value,null,2)+'\n',{flag:'wx'});fs.renameSync(temp,file);}
function version(value){if(typeof value!=='string'||! /^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})$/.test(value))throw error('INVALID_MANIFEST','Invalid release version');return value;}
function compare(a,b){const x=a.split('.').map(Number),y=b.split('.').map(Number);for(let i=0;i<3;i++)if(x[i]!==y[i])return x[i]-y[i];return 0;}
function label(v){return 'Perfumer relax model v'+(v.endsWith('.0')?v.slice(0,-2):v);}
function publicURL(value){let url;try{url=new URL(value);}catch{throw error('INVALID_SOURCE','Invalid update URL');}
  if(url.protocol!=='https:'||url.username||url.password||url.hash||url.hostname==='localhost'||url.hostname.endsWith('.localhost')||/^\[|^[0-9.]+$/.test(url.hostname))throw error('INVALID_SOURCE','Updates require a public HTTPS URL without credentials');return url.href;}
function source(root,override){const value=override===undefined?read(path.join(root,'RELAX-MODEL-UPDATE-SOURCE.json')):override;if(!value)return null;
  try{
    if(typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!=='manifestURL,publicKey'||typeof value.publicKey!=='string'||!/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\s*$/.test(value.publicKey))throw Error('Only an Ed25519 public SPKI PEM and manifestURL are accepted');
    const manifestURL=publicURL(value.manifestURL),key=crypto.createPublicKey(value.publicKey);if(key.asymmetricKeyType!=='ed25519')throw Error('Ed25519 required');return {manifestURL,publicKey:key.export({type:'spki',format:'pem'}),key};
  }catch(e){throw error('INVALID_SOURCE',e.message);}}
function safePath(base,...parts){const target=path.resolve(base,...parts),relative=path.relative(base,target);if(relative.startsWith('..')||path.isAbsolute(relative))throw error('UNSAFE_PATH');
  let cursor=path.resolve(base);for(const part of ['',...relative.split(path.sep).filter(Boolean)]){if(part)cursor=path.join(cursor,part);if(fs.existsSync(cursor)&&fs.lstatSync(cursor).isSymbolicLink())throw error('UNSAFE_PATH','Symbolic links are not allowed in managed model storage');}return target;}
function storage(data){return safePath(path.resolve(data),'relax-model-updates');}
function parseEnvelope(envelope,trusted){
  if(!trusted)throw error('NO_UPDATE_SOURCE');
  if(!envelope||Object.keys(envelope).sort().join(',')!=='payload,signature'||typeof envelope.payload!=='string'||typeof envelope.signature!=='string'||envelope.payload.length>48000)throw error('INVALID_MANIFEST');
  const bytes=Buffer.from(envelope.payload,'base64'),signature=Buffer.from(envelope.signature,'base64');
  if(bytes.toString('base64')!==envelope.payload||signature.toString('base64')!==envelope.signature||signature.length!==64||!crypto.verify(null,bytes,trusted.key,signature))throw error('BAD_SIGNATURE','Release signature does not match the trusted publisher');
  let release;try{release=JSON.parse(bytes.toString('utf8'));}catch{throw error('INVALID_MANIFEST');}
  if(!release||typeof release!=='object'||Object.keys(release).sort().join(',')!=='assets,compatibility,model,schema,version')throw error('INVALID_MANIFEST');
  if(release.schema!==1||release.model!=='perfumer-relax'||release.compatibility!==COMPATIBILITY)throw error('INCOMPATIBLE_MODEL');
  version(release.version);if(compare(release.version,'1.0.0')<=0)throw error('INVALID_MANIFEST','Update must be newer than the bundled model');
  if(!Array.isArray(release.assets)||release.assets.length!==1)throw error('INVALID_MANIFEST');
  const seen=new Set();for(const asset of release.assets){
    if(!asset||!Object.hasOwn(FILES,asset.key)||seen.has(asset.key)||!['key,sha256,size','key,sha256,size,url'].includes(Object.keys(asset).sort().join(',')))throw error('INVALID_MANIFEST');seen.add(asset.key);
    if(!Number.isSafeInteger(asset.size)||asset.size<1||asset.size>1024*1024*1024||! /^[0-9a-f]{64}$/.test(asset.sha256))throw error('INVALID_MANIFEST');
    if(asset.url!==undefined)publicURL(asset.url);
  }
  return {...release,label:label(release.version),sizeBytes:release.assets.reduce((total,a)=>total+a.size,0)};
}
function contract(release){return {version:release.version,compatibility:COMPATIBILITY,model_sha256:release.assets[0].sha256};}
function publisherKey(pem){
  if(typeof pem!=='string'||pem.length>8192||!/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\s*$/.test(pem))throw error('INVALID_SOURCE');
  const key=crypto.createPublicKey(pem);if(key.asymmetricKeyType!=='ed25519')throw error('INVALID_SOURCE');
  const publicKey=key.export({type:'spki',format:'pem'}),fingerprint=crypto.createHash('sha256').update(key.export({type:'spki',format:'der'})).digest('hex');
  return {key,publicKey,fingerprint};
}
function installed(root,data,v,trusted){const base=safePath(storage(data),'versions',version(v)),envelope=read(safePath(base,'manifest.json'));
  const receipt=read(safePath(base,'verified.json'));
  if(receipt?.publisherSHA256){if(!/^[0-9a-f]{64}$/.test(receipt.publisherSHA256))throw error('NOT_VERIFIED');const pem=fs.readFileSync(safePath(storage(data),'publishers',receipt.publisherSHA256+'.pem'),'utf8');trusted=publisherKey(pem);if(trusted.fingerprint!==receipt.publisherSHA256)throw error('NOT_VERIFIED');}
  const release=parseEnvelope(envelope,trusted||source(root));if(release.version!==v)throw error('INVALID_MANIFEST');
  if(receipt?.manifestSHA256!==crypto.createHash('sha256').update(envelope.payload).digest('hex')||receipt.compatibility!==COMPATIBILITY)throw error('NOT_VERIFIED');
  const settings={};for(const asset of release.assets){const file=safePath(base,FILES[asset.key]);if(!fs.statSync(file).isFile()||fs.statSync(file).size!==asset.size)throw error('ASSET_SIZE');settings[asset.key]=file;}
  return {release,settings,contract:contract(release)};
}
function inspectPackage(directory){
  directory=path.resolve(directory);safePath(directory);
  const keyfile=safePath(directory,'publisher.pem');if(fs.statSync(keyfile).size>8192)throw error('INVALID_SOURCE');
  const trusted=publisherKey(fs.readFileSync(keyfile,'utf8')),envelope=read(safePath(directory,'manifest.json')),release=parseEnvelope(envelope,trusted);
  for(const asset of release.assets){const file=safePath(directory,FILES[asset.key]);if(!fs.statSync(file).isFile()||fs.statSync(file).size!==asset.size)throw error('ASSET_SIZE');}
  return {directory,trusted,envelope,release,fingerprint:trusted.fingerprint,manifestSHA256:crypto.createHash('sha256').update(envelope.payload).digest('hex')};
}
function resolveSelection(root,data){try{const selected=read(safePath(storage(data),'selection.json'));if(!selected||selected.version==='bundled')return {identity:BUILTIN,settings:{}};
  const found=installed(root,data,selected.version);return {...found,identity:{version:found.release.version,label:found.release.label}};
}catch(e){return {identity:BUILTIN,settings:{},error:{code:'SELECTION_INVALID',message:e.message}};}}
async function hash(file,signal){const digest=crypto.createHash('sha256');for await(const chunk of fs.createReadStream(file)){if(signal?.aborted)throw error('CANCELLED');digest.update(chunk);}return digest.digest('hex');}
function request(url,{signal,headers={}}={},redirects=0){return new Promise((resolve,reject)=>{
  let target;try{target=publicURL(url);}catch(e){return reject(e);}
  const req=https.get(target,{signal,headers:{'Accept-Encoding':'identity','User-Agent':'Perfumer-Model-Updates/1',...headers}},res=>{
    if([301,302,303,307,308].includes(res.statusCode)){res.resume();if(redirects>=5)return reject(error('DOWNLOAD_FAILED','Too many redirects'));request(new URL(res.headers.location,target).href,{signal,headers},redirects+1).then(resolve,reject);}else resolve(res);
  });req.setTimeout(30000,()=>req.destroy(error('DOWNLOAD_TIMEOUT')));req.on('error',reject);
});}
async function getManifest(url,{signal,requestImpl=request}){const response=await requestImpl(url,{signal});if(response.statusCode!==200){response.resume();throw error('DOWNLOAD_FAILED','Manifest HTTP '+response.statusCode);}
  const chunks=[];let size=0;for await(const chunk of response){size+=chunk.length;if(size>65536){response.destroy();throw error('INVALID_MANIFEST','Manifest too large');}chunks.push(chunk);}try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw error('INVALID_MANIFEST');}}
async function downloadAsset(asset,file,{signal,onProgress,requestImpl=request}){
  if(fs.existsSync(file)&&fs.statSync(file).size===asset.size&&await hash(file,signal)===asset.sha256){onProgress(asset.size);return;}
  if(fs.existsSync(file))throw error('ASSET_HASH');
  const partial=file+'.partial';safePath(path.dirname(file),path.basename(partial));let offset=fs.existsSync(partial)?fs.statSync(partial).size:0;
  if(offset>asset.size){fs.truncateSync(partial,0);offset=0;}
  if(offset<asset.size){const response=await requestImpl(asset.url,{signal,headers:offset?{Range:`bytes=${offset}-`}:{}});
    if(![200,206].includes(response.statusCode)){response.resume();throw error('DOWNLOAD_FAILED','Asset HTTP '+response.statusCode);}
    if(response.statusCode===206){const range=/^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers['content-range']||'');if(!range||+range[1]!==offset||+range[3]!==asset.size){response.destroy();throw error('ASSET_SIZE');}}else offset=0;
    let received=offset,last=0;await pipeline(response,new Transform({transform(chunk,encoding,done){received+=chunk.length;if(received>asset.size)return done(error('ASSET_SIZE'));if(Date.now()-last>150||received===asset.size){last=Date.now();onProgress(received);}done(null,chunk);}}),fs.createWriteStream(partial,{flags:offset?'a':'w'}),{signal});
  }
  if(fs.statSync(partial).size!==asset.size||await hash(partial,signal)!==asset.sha256){fs.renameSync(partial,partial+'.rejected-'+crypto.randomUUID());throw error('ASSET_HASH');}
  fs.renameSync(partial,file);onProgress(asset.size);
}
function validateScience({root,directory,release,signal}){return new Promise((resolve,reject)=>{
  const python=path.join(root,'runtime','python','python.exe');if(!fs.existsSync(python))return reject(error('RUNTIME_MISSING'));
  const system=process.env.SystemRoot||'C:\\Windows',env={SystemRoot:system,WINDIR:system,PATH:path.join(system,'System32'),TEMP:process.env.TEMP,TMP:process.env.TMP,PYTHONDONTWRITEBYTECODE:'1',PYTHONUTF8:'1',PYTHONIOENCODING:'utf-8',OMP_NUM_THREADS:'2',MKL_NUM_THREADS:'2',OPENBLAS_NUM_THREADS:'2'};
  const args=['-B','-X','utf8',path.join(root,'agent','perfumer','python','relax_model_validation.py'),'--model',path.join(directory,FILES.relax_model),'--sha256',release.assets[0].sha256];
  const child=spawn(python,args,{env,windowsHide:true,stdio:['ignore','pipe','pipe']});let output='',timeout=false;
  const capture=chunk=>{output=(output+chunk).slice(-20000);};child.stdout.on('data',capture);child.stderr.on('data',capture);
  const stop=()=>child.kill();signal?.addEventListener('abort',stop,{once:true});if(signal?.aborted)stop();const timer=setTimeout(()=>{timeout=true;stop();},180000);
  child.once('error',e=>{clearTimeout(timer);signal?.removeEventListener('abort',stop);reject(error('VALIDATION_FAILED',e.message));});
  child.once('close',code=>{clearTimeout(timer);signal?.removeEventListener('abort',stop);if(signal?.aborted)return reject(error('CANCELLED'));if(timeout||code!==0)return reject(error('VALIDATION_FAILED',output.slice(-2000)||'Scientific validation failed'));
    let result;for(const line of output.split(/\r?\n/)){try{const value=JSON.parse(line);if(value.valid===true)result=value;}catch{}}
    if(!result||result.compatibility!==COMPATIBILITY||result.model_sha256!==release.assets[0].sha256)return reject(error('VALIDATION_FAILED'));resolve(result);});
});}
class Updater{
  constructor({root,dataDir,onProgress,source:override,requestImpl=request,validateModel=validateScience}={}){this.root=path.resolve(root);this.data=path.resolve(dataDir);this.base=storage(this.data);this.listener=onProgress;this.request=requestImpl;this.validateModel=validateModel;
    try{this.source=source(this.root,override);}catch(e){this.source=null;this.sourceError={code:e.code,message:e.message};}
    this.current=resolveSelection(this.root,this.data).identity;this.value={state:this.source?'idle':'disabled',phase:'idle',code:this.source?'IDLE':this.sourceError?.code||'NO_UPDATE_SOURCE',progress:null,error:this.sourceError||null};}
  status(){const selected=resolveSelection(this.root,this.data),installedList=[];const folder=safePath(this.base,'versions');
    if(fs.existsSync(folder))for(const v of fs.readdirSync(folder)){try{const item=installed(this.root,this.data,v,this.source);installedList.push({version:v,label:item.release.label});}catch{}}
    return {...this.value,enabled:!!this.source,importEnabled:true,running:!!this.active,current:this.current,selected:selected.identity,installed:installedList,
      available:this.available?{version:this.available.version,label:this.available.label,sizeBytes:this.available.sizeBytes}:null,restartRequired:this.current.version!==selected.identity.version,
      ...(selected.error?{error:selected.error}: {})};}
  emit(value){Object.assign(this.value,value);try{this.listener?.(this.status());}catch{}}
  async operation(phase,fn){if(this.active||jobs.has(this.base))throw error('BUSY');
    fs.mkdirSync(this.base,{recursive:true});const lock=safePath(this.base,'operation.lock');if(fs.existsSync(lock)){const old=read(lock);let live=false;try{process.kill(old.pid,0);live=true;}catch{}if(live)throw error('BUSY');fs.unlinkSync(lock);}
    const descriptor=fs.openSync(lock,'wx');fs.writeFileSync(descriptor,JSON.stringify({pid:process.pid}));fs.closeSync(descriptor);
    jobs.add(this.base);this.controller=new AbortController();const signal=this.controller.signal;
    this.active=Promise.resolve().then(()=>{this.emit({state:phase,phase,code:phase.toUpperCase(),error:null});return fn(signal);}).catch(e=>{const code=signal.aborted?'CANCELLED':e.code||'UPDATE_FAILED';this.emit({state:code==='CANCELLED'?'cancelled':'failed',phase:'idle',code,error:code==='CANCELLED'?null:{code,message:e.message},progress:null});}).finally(()=>{fs.unlinkSync(lock);jobs.delete(this.base);this.active=null;});
    await this.active;return this.status();}
  async check(){if(!this.source)return this.status();return this.operation('checking',async signal=>{
    this.available=null;const envelope=await getManifest(this.source.manifestURL,{signal,requestImpl:this.request});const release=parseEnvelope(envelope,this.source);
    this.envelope=envelope;const selected=resolveSelection(this.root,this.data).identity;const current=selected.releaseVersion||selected.version;
    if(compare(release.version,current)>0){this.available=release;this.emit({state:'available',phase:'idle',code:'UPDATE_AVAILABLE'});}else this.emit({state:'up-to-date',phase:'idle',code:'UP_TO_DATE'});
  });}
  async download(){if(!this.source)return this.status();if(!this.available||!this.envelope)throw error('CHECK_REQUIRED');
    return this.operation('downloading',async signal=>{const release=parseEnvelope(this.envelope,this.source);if(release.assets.some(asset=>!asset.url))throw error('INVALID_MANIFEST');const destination=safePath(this.base,'versions',release.version);
      if(fs.existsSync(destination)){const saved=installed(this.root,this.data,release.version,this.source);if(JSON.stringify(contract(saved.release))!==JSON.stringify(contract(release)))throw error('VERSION_CONFLICT');this.emit({state:'ready',phase:'idle',code:'DOWNLOADED',progress:null});return;}
      const staging=safePath(this.base,'pending',release.version+'-'+crypto.createHash('sha256').update(this.envelope.payload).digest('hex').slice(0,16));fs.mkdirSync(staging,{recursive:true});let completed=0;
      for(const asset of release.assets){await downloadAsset(asset,safePath(staging,FILES[asset.key]),{signal,requestImpl:this.request,onProgress:bytes=>this.emit({progress:{bytes:completed+bytes,total:release.sizeBytes,asset:asset.key}})});completed+=asset.size;}
      this.emit({state:'validating',phase:'validating',code:'VALIDATING'});await this.validateModel({root:this.root,directory:staging,release,signal});if(signal.aborted)throw error('CANCELLED');
      const publisher=publisherKey(this.source.publicKey);this.savePublisher(publisher);atomic(path.join(staging,'manifest.json'),this.envelope);atomic(path.join(staging,'verified.json'),{publisherSHA256:publisher.fingerprint,compatibility:COMPATIBILITY,manifestSHA256:crypto.createHash('sha256').update(this.envelope.payload).digest('hex'),validatedAt:new Date().toISOString()});
      fs.mkdirSync(path.dirname(destination),{recursive:true});fs.renameSync(staging,destination);this.emit({state:'ready',phase:'idle',code:'DOWNLOADED',progress:null});
    });}
  savePublisher(publisher){const file=safePath(this.base,'publishers',publisher.fingerprint+'.pem');fs.mkdirSync(path.dirname(file),{recursive:true});if(!fs.existsSync(file))fs.writeFileSync(file,publisher.publicKey,{flag:'wx'});else if(publisherKey(fs.readFileSync(file,'utf8')).fingerprint!==publisher.fingerprint)throw error('INVALID_SOURCE');}
  async importPackage(directory,approval){return this.operation('importing',async signal=>{
    const bundle=inspectPackage(directory),{release,envelope,trusted}=bundle;
    if(!approval||approval.fingerprint!==bundle.fingerprint||approval.manifestSHA256!==bundle.manifestSHA256)throw error('PUBLISHER_APPROVAL_REQUIRED');
    const destination=safePath(this.base,'versions',release.version);
    if(fs.existsSync(destination)){const saved=installed(this.root,this.data,release.version,this.source);if(JSON.stringify(contract(saved.release))!==JSON.stringify(contract(release)))throw error('VERSION_CONFLICT');this.emit({state:'ready',phase:'idle',code:'DOWNLOADED',progress:null});return;}
    const staging=safePath(this.base,'pending','local-'+release.version+'-'+bundle.manifestSHA256.slice(0,16));fs.mkdirSync(staging,{recursive:true});
    const asset=release.assets[0],input=safePath(bundle.directory,FILES.relax_model),output=safePath(staging,FILES.relax_model);
    // Every import rechecks the source and staged bytes; an interrupted import is never selectable.
    if(await hash(input,signal)!==asset.sha256)throw error('ASSET_HASH');
    if(fs.existsSync(output)&&await hash(output,signal)!==asset.sha256)throw error('ASSET_HASH');
    if(!fs.existsSync(output)){const partial=safePath(staging,FILES.relax_model+'.partial');await pipeline(fs.createReadStream(input),fs.createWriteStream(partial),{signal});if(fs.statSync(partial).size!==asset.size||await hash(partial,signal)!==asset.sha256)throw error('ASSET_HASH');fs.renameSync(partial,output);}
    this.emit({state:'validating',phase:'validating',code:'VALIDATING'});await this.validateModel({root:this.root,directory:staging,release,signal});if(signal.aborted)throw error('CANCELLED');
    this.savePublisher(trusted);atomic(path.join(staging,'manifest.json'),envelope);atomic(path.join(staging,'verified.json'),{publisherSHA256:trusted.fingerprint,compatibility:COMPATIBILITY,manifestSHA256:bundle.manifestSHA256,validatedAt:new Date().toISOString()});
    fs.mkdirSync(path.dirname(destination),{recursive:true});fs.renameSync(staging,destination);this.emit({state:'ready',phase:'idle',code:'DOWNLOADED',progress:null});
  });}
  async select(v){if(v!=='bundled')version(v);return this.operation('validating',async signal=>{
    if(v!=='bundled'){const found=installed(this.root,this.data,v,this.source);for(const asset of found.release.assets)if(await hash(found.settings[asset.key],signal)!==asset.sha256)throw error('ASSET_HASH');}
    if(signal.aborted)throw error('CANCELLED');atomic(safePath(this.base,'selection.json'),{version:v});this.emit({state:'ready',phase:'idle',code:'SELECTION_SAVED',progress:null});
  });}
  async cancel(){const pending=this.active;if(!pending)return this.status();this.controller.abort();await pending;return this.status();}
}
module.exports={createUpdater:options=>new Updater(options),resolveSelection,COMPATIBILITY,BUILTIN,
  inspectPackage,_test:{publisherKey,parseEnvelope,source,publicURL,downloadAsset,getManifest,hash,validateScience,FILES,contract,safePath}};
