'use strict';
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const MAGIC=Buffer.from('PFMODEL1');
function manifest(root){
  const file=path.join(root,'SCIENCE-BUNDLE.json');
  if(!fs.existsSync(file))return [];
  const value=JSON.parse(fs.readFileSync(file,'utf8'));
  const entries=value.protectedFiles||[];
  if(!Array.isArray(entries)||entries.length>8)throw Error('Invalid protected model inventory');
  return entries.map(item=>{
    if(!['band_checkpoint','relax_model'].includes(item.key)||!/^models\/[A-Za-z0-9._-]+\.pmodel$/.test(item.path)||!/^[a-f0-9]{32}$/.test(item.key_id)||!Number.isSafeInteger(item.size)||item.size<1)throw Error('Invalid protected model inventory');
    return item;
  });
}
function keyringPath(data){return path.join(data,'model-protection','keys.dpapi');}
async function status(root,data,{python,run}={}){
  const entries=manifest(root),result={enabled:entries.length>0,ready:false,mode:'offline-windows-user'};
  if(!entries.length||!fs.existsSync(keyringPath(data))||!python||!run)return result;
  try{await run(python,[path.join(root,'agent','perfumer','python','model_crypto.py'),'check-keyring',keyringPath(data),...new Set(entries.map(item=>item.key_id))],{timeout:10000});result.ready=true;}catch{}
  return result;
}
function checkKeys(value){
  if(value?.version!==1||!value.keys||typeof value.keys!=='object'||Array.isArray(value.keys)||Object.keys(value.keys).length<1||Object.keys(value.keys).length>64)throw Error('Invalid offline model key file');
  for(const [id,key] of Object.entries(value.keys))if(!/^[a-f0-9]{32}$/.test(id)||typeof key!=='string'||!/^[A-Za-z0-9+/]{43}=$/.test(key)||Buffer.from(key,'base64').length!==32)throw Error('Invalid offline model key file');
  return value;
}
async function verifyEncrypted(file,key,expected){
  const fd=fs.openSync(file,'r');
  try{
    const prefix=Buffer.alloc(12);if(fs.readSync(fd,prefix)!==12||!prefix.subarray(0,8).equals(MAGIC))throw Error('Invalid encrypted model');
    const length=prefix.readUInt32LE(8);if(length<100||length>2048)throw Error('Invalid encrypted model header');
    const header=Buffer.alloc(length);if(fs.readSync(fd,header)!==length)throw Error('Truncated encrypted model');
    const value=JSON.parse(header),aad=Buffer.concat([prefix,header]);
    if(value.version!==1||value.cipher!=='AES-256-GCM-CHUNKED'||value.chunk_size!==4*1024*1024||value.size!==expected.plaintext_size||value.sha256!==expected.plaintext_sha256||value.key_id!==expected.key_id)throw Error('Model identity mismatch');
    const nonce=Buffer.from(value.nonce_prefix,'base64');if(nonce.length!==8)throw Error('Invalid model nonce');
    const count=Math.ceil(value.size/value.chunk_size);if(fs.fstatSync(fd).size!==aad.length+value.size+count*16)throw Error('Encrypted model size mismatch');
    const hash=crypto.createHash('sha256');
    for(let i=0,offset=0;offset<value.size;i++){
      const n=Math.min(value.chunk_size,value.size-offset),data=Buffer.alloc(n+16);
      if(fs.readSync(fd,data)!==data.length)throw Error('Truncated encrypted model');
      const iv=Buffer.alloc(12);nonce.copy(iv);iv.writeUInt32BE(i,8);const tail=Buffer.alloc(8);tail.writeUInt32LE(i);tail.writeUInt32LE(n,4);
      const cipher=crypto.createDecipheriv('aes-256-gcm',key,iv);cipher.setAAD(Buffer.concat([aad,tail]));cipher.setAuthTag(data.subarray(n));
      const plain=cipher.update(data.subarray(0,n));try{cipher.final();hash.update(plain);}finally{plain.fill(0);}offset+=n;
      if(i%8===0)await new Promise(resolve=>setImmediate(resolve));
    }
    if(hash.digest('hex')!==expected.plaintext_sha256)throw Error('Decrypted model hash mismatch');
  }finally{fs.closeSync(fd);}
}
async function importKey({root,data,input,python,run}){
  if(!path.isAbsolute(input)||fs.lstatSync(input).isSymbolicLink()||!fs.statSync(input).isFile()||fs.statSync(input).size>65536)throw Error('Invalid offline model key file');
  const entries=manifest(root),inputBytes=fs.readFileSync(input),value=checkKeys(JSON.parse(inputBytes.toString('utf8').replace(/^\uFEFF/,''))),inputSHA=crypto.createHash('sha256').update(inputBytes).digest('hex');
  if(!entries.length)throw Error('This package does not contain protected models');
  for(const entry of entries){
    if(!value.keys[entry.key_id])throw Error('This key does not unlock the bundled model release');
    const key=Buffer.from(value.keys[entry.key_id],'base64');try{await verifyEncrypted(path.join(root,entry.path),key,entry);}finally{key.fill(0);}
  }
  await run(python,[path.join(root,'agent','perfumer','python','model_crypto.py'),'seal-keyring',input,keyringPath(data),inputSHA],{timeout:30000});
  return {ok:true,ready:true};
}
async function verifyAssets({root,data,python,run,files,included}){
  const protectedFiles=manifest(root),results=[];
  for(const file of files){
    let verified=false;
    try{if(protectedFiles.some(entry=>entry.key===file.key))await run(python,[path.join(root,'agent','perfumer','python','model_crypto.py'),'verify-asset',included[file.key],file.sha256,keyringPath(data)],{timeout:60000});
    else{const hash=crypto.createHash('sha256');for await(const block of fs.createReadStream(included[file.key]))hash.update(block);if(hash.digest('hex')!==file.sha256)throw Error('Model hash mismatch');}verified=true;}catch{}
    results.push({name:file.name,status:verified?'verified':'hashMismatch'});
  }
  return results;
}
module.exports={manifest,keyringPath,status,importKey,verifyAssets,_test:{checkKeys,verifyEncrypted}};
