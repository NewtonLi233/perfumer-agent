import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
const MAGIC=Buffer.from('PFMODEL1'), CHUNK=4*1024*1024;
export function loadKeys(file){
  if(!file||!path.isAbsolute(file)||fs.lstatSync(file).isSymbolicLink()||fs.statSync(file).size>65536)throw Error('An absolute offline build key file is required.');
  const value=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
  if(value.version!==1||!value.keys||typeof value.keys!=='object'||Array.isArray(value.keys)||!Object.keys(value.keys).length)throw Error('Invalid model key file');
  for(const [id,key] of Object.entries(value.keys))if(!/^[a-f0-9]{32}$/.test(id)||typeof key!=='string'||!/^[A-Za-z0-9+/]{43}=$/.test(key)||Buffer.from(key,'base64').length!==32)throw Error('Invalid model key');
  return value;
}
export async function protectModel(input,output,{keyId,key,sha256,size}){
  if(path.resolve(input)===path.resolve(output))throw Error('Never encrypt an input model in place.');
  const digest=crypto.createHash('sha256');for await(const b of fs.createReadStream(input))digest.update(b);
  if(fs.statSync(input).size!==size||digest.digest('hex')!==sha256)throw Error('Build model identity mismatch');
  const nonce=crypto.randomBytes(8),header=Buffer.from(JSON.stringify({version:1,cipher:'AES-256-GCM-CHUNKED',key_id:keyId,sha256,size,chunk_size:CHUNK,nonce_prefix:nonce.toString('base64')}));
  const prefix=Buffer.alloc(12);MAGIC.copy(prefix);prefix.writeUInt32LE(header.length,8);const aad=Buffer.concat([prefix,header]);
  fs.mkdirSync(path.dirname(output),{recursive:true});const temp=output+'.'+crypto.randomUUID()+'.tmp';
  const source=fs.openSync(input,'r'), destination=fs.openSync(temp,'wx');
  try{
    fs.writeSync(destination,aad);const plain=Buffer.alloc(CHUNK);
    try{for(let i=0,offset=0;offset<size;i++){
      const count=Math.min(CHUNK,size-offset);if(fs.readSync(source,plain,0,count,offset)!==count)throw Error('Build model changed during encryption');
      const iv=Buffer.alloc(12);nonce.copy(iv);iv.writeUInt32BE(i,8);const tail=Buffer.alloc(8);tail.writeUInt32LE(i);tail.writeUInt32LE(count,4);
      const cipher=crypto.createCipheriv('aes-256-gcm',key,iv);cipher.setAAD(Buffer.concat([aad,tail]));
      fs.writeSync(destination,cipher.update(plain.subarray(0,count)));fs.writeSync(destination,cipher.final());fs.writeSync(destination,cipher.getAuthTag());offset+=count;
    }}finally{plain.fill(0);}
  }catch(error){fs.closeSync(source);fs.closeSync(destination);fs.rmSync(temp,{force:true});throw error;}
  fs.closeSync(source);fs.closeSync(destination);fs.renameSync(temp,output);
  return {path:output,size:fs.statSync(output).size,plaintext_size:size,plaintext_sha256:sha256,key_id:keyId,cipher:'AES-256-GCM-CHUNKED'};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const [command,file]=process.argv.slice(2);
  if(command!=='create-key'||!file||!path.isAbsolute(file))throw Error('Usage: node protect-models.mjs create-key ABSOLUTE_PRIVATE_KEY_FILE');
  fs.mkdirSync(path.dirname(file),{recursive:true});const key=crypto.randomBytes(32),keyId=crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(file,JSON.stringify({version:1,keys:{[keyId]:key.toString('base64')}})+'\n',{flag:'wx',mode:0o600});key.fill(0);
  console.log('Offline model key created. Keep it separate from the application and source archives.');
}
