/** Bounded data-only ZIP/TAR import. No subprocess, archive commands or execution. */
import fs from 'node:fs';
import path from 'node:path';
import {inflateRawSync,gunzipSync} from 'node:zlib';
import {StorageError,safeUploadName,validateSessionId} from './storage.mjs';
import {assertUnlinkedPath,resolveWorkspacePath,writeWorkspaceFile} from './workspace-boundary.mjs';

export const UPLOAD_ARCHIVE_LIMITS=Object.freeze({entries:1000,fileBytes:32*1024*1024,totalBytes:128*1024*1024,ratio:1000,depth:16});
const fail=(message,code='INVALID_UPLOAD_ARCHIVE')=>{throw new StorageError(message,code,400);};
export const isUploadArchive=name=>/\.(?:zip|tar|tar\.gz|tgz)$/i.test(name);
const crcTable=Uint32Array.from({length:256},(_,n)=>{for(let i=0;i<8;i++)n=n&1?0xedb88320^(n>>>1):n>>>1;return n>>>0;});
const crc32=bytes=>{let crc=0xffffffff;for(const byte of bytes)crc=crcTable[(crc^byte)&255]^(crc>>>8);return (crc^0xffffffff)>>>0;};
const utf8=bytes=>{try{return new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{fail('Archive filenames must use valid UTF-8.');}};
function archivePath(name,directory=false){
  if(typeof name!=='string'||!name||name.length>2048||name.includes('\\')||/^[\/]/.test(name))fail('Archive contains an unsafe path.','ARCHIVE_PATH_BOUNDARY');
  const value=directory?name.replace(/\/$/,''):name;
  const parts=value.normalize('NFC').split('/');
  if(parts.length>UPLOAD_ARCHIVE_LIMITS.depth||parts.some(part=>!part||part==='.'||part==='..'||safeUploadName(part)!==part||/~\d/.test(part)||Buffer.byteLength(part)>255))
    fail('Archive contains an unsafe or nonportable path.','ARCHIVE_PATH_BOUNDARY');
  return parts.join('/');
}
function limitsFor(requested={}){
  return Object.fromEntries(Object.entries(UPLOAD_ARCHIVE_LIMITS).map(([key,maximum])=>[key,
    Number.isSafeInteger(requested[key])&&requested[key]>0?Math.min(requested[key],maximum):maximum]));
}
function collector(limits){
  let total=0,count=0;
  const records=[],occupied=new Map();
  return {records,add(name,data,directory=false){
    if(++count>limits.entries)fail('Archive has too many entries.','ARCHIVE_ENTRY_LIMIT');
    const original=archivePath(name,directory),parts=original.split('/');
    if(data.length>limits.fileBytes||(total+=data.length)>limits.totalBytes)fail('Archive exceeds the expanded-size limit.','ARCHIVE_SIZE_LIMIT');
    for(let i=1;i<parts.length;i++){
      const parent=parts.slice(0,i).join('/').toLowerCase();
      if(occupied.get(parent)==='file')fail('Archive paths conflict.');
      occupied.set(parent,'directory');
    }
    let relative=original,key=relative.toLowerCase();
    if(directory){if(occupied.get(key)==='file')fail('Archive paths conflict.');occupied.set(key,'directory');return;}
    if(occupied.get(key)==='directory')fail('Archive paths conflict.');
    const ext=path.posix.extname(original),stem=ext?original.slice(0,-ext.length):original;
    for(let n=2;occupied.has(key);n++){relative=`${stem} (${n})${ext}`;key=relative.toLowerCase();}
    occupied.set(key,'file');records.push({relative,original_name:name,data});
  }};
}
function zipRecords(bytes,limits){
  let end=-1;
  for(let i=bytes.length-22;i>=Math.max(0,bytes.length-65557);i--)if(bytes.readUInt32LE(i)===0x06054b50&&i+22+bytes.readUInt16LE(i+20)===bytes.length){end=i;break;}
  if(end<0)fail('The ZIP directory is missing or truncated.');
  const count=bytes.readUInt16LE(end+10),size=bytes.readUInt32LE(end+12),offset=bytes.readUInt32LE(end+16);
  if(bytes.readUInt16LE(end+4)||bytes.readUInt16LE(end+6)||bytes.readUInt16LE(end+8)!==count||count===65535||offset===0xffffffff||size===0xffffffff)
    fail('Multi-volume and ZIP64 archives are not supported.');
  if(count>limits.entries)fail('Archive has too many entries.','ARCHIVE_ENTRY_LIMIT');
  if(offset+size!==end)fail('The ZIP directory bounds are invalid.');
  const entries=[],ranges=[];let cursor=offset,total=0;
  for(let i=0;i<count;i++){
    if(cursor+46>end||bytes.readUInt32LE(cursor)!==0x02014b50)fail('The ZIP directory is invalid.');
    const flags=bytes.readUInt16LE(cursor+8),method=bytes.readUInt16LE(cursor+10),crc=bytes.readUInt32LE(cursor+16),compressed=bytes.readUInt32LE(cursor+20),expanded=bytes.readUInt32LE(cursor+24);
    const nameLength=bytes.readUInt16LE(cursor+28),extraLength=bytes.readUInt16LE(cursor+30),commentLength=bytes.readUInt16LE(cursor+32),attributes=bytes.readUInt32LE(cursor+38),local=bytes.readUInt32LE(cursor+42);
    if(flags&1||flags&64||![0,8].includes(method)||bytes.readUInt16LE(cursor+34))fail('Encrypted or unsupported ZIP entry.');
    if(cursor+46+nameLength+extraLength+commentLength>end||compressed===0xffffffff||expanded===0xffffffff)fail('Invalid ZIP entry bounds.');
    const rawName=bytes.subarray(cursor+46,cursor+46+nameLength);
    let name;
    try{name=new TextDecoder('utf-8',{fatal:true}).decode(rawName);}catch{
      if(flags&0x800)fail('Invalid UTF-8 ZIP filename.');
      // Legacy Chinese Windows ZIP writers may omit the UTF-8 flag.
      try{name=new TextDecoder('gb18030',{fatal:true}).decode(rawName);}catch{fail('Unsupported ZIP filename encoding.');}
    }
    const directory=name.endsWith('/'),mode=attributes>>>16,type=mode&0xf000;
    if((type&&type!==(directory?0x4000:0x8000))||(attributes&0x400))fail('Archive links and special files are forbidden.','ARCHIVE_LINK_REJECTED');
    for(let x=cursor+46+nameLength;x<cursor+46+nameLength+extraLength;){
      if(x+4>cursor+46+nameLength+extraLength)fail('Invalid ZIP extra field.');
      const kind=bytes.readUInt16LE(x),length=bytes.readUInt16LE(x+2);x+=4;
      if(x+length>cursor+46+nameLength+extraLength)fail('Invalid ZIP extra field.');
      if(kind===0x000d||kind===0x0001)fail('ZIP link metadata and ZIP64 entries are unsupported.','ARCHIVE_LINK_REJECTED');
      x+=length;
    }
    archivePath(name,directory);
    if(expanded>limits.fileBytes||(total+=expanded)>limits.totalBytes||expanded>Math.max(1,compressed)*limits.ratio)
      fail('Archive exceeds the expanded-size or compression-ratio limit.','ARCHIVE_SIZE_LIMIT');
    if(local+30>offset||bytes.readUInt32LE(local)!==0x04034b50||bytes.readUInt16LE(local+6)!==flags||bytes.readUInt16LE(local+8)!==method)fail('Invalid ZIP local entry.');
    const localName=bytes.readUInt16LE(local+26),localExtra=bytes.readUInt16LE(local+28),start=local+30+localName+localExtra;
    if(start+compressed>offset||!rawName.equals(bytes.subarray(local+30,local+30+localName)))fail('ZIP entry data is outside its bounds.');
    if(!(flags&8)&&(bytes.readUInt32LE(local+14)!==crc||bytes.readUInt32LE(local+18)!==compressed||bytes.readUInt32LE(local+22)!==expanded))fail('ZIP entry metadata does not match.');
    ranges.push([local,start+compressed]);entries.push({name,directory,method,crc,expanded,start,compressed});cursor+=46+nameLength+extraLength+commentLength;
  }
  if(cursor!==end)fail('Unexpected ZIP directory contents.');
  ranges.sort((a,b)=>a[0]-b[0]);for(let i=1;i<ranges.length;i++)if(ranges[i][0]<ranges[i-1][1])fail('ZIP entries overlap.');
  const output=collector(limits);
  for(const entry of entries){
    const encoded=bytes.subarray(entry.start,entry.start+entry.compressed);let data;
    try{data=entry.method===0?encoded:inflateRawSync(encoded,{maxOutputLength:Math.max(1,entry.expanded)});}catch{fail('ZIP entry cannot be expanded within its declared size.','ARCHIVE_SIZE_LIMIT');}
    if(data.length!==entry.expanded||crc32(data)!==entry.crc||entry.directory&&data.length)fail('ZIP entry checksum or size is invalid.');
    output.add(entry.name,data,entry.directory);
  }
  return output.records;
}
const tarText=bytes=>utf8(bytes.subarray(0,bytes.indexOf(0)<0?bytes.length:bytes.indexOf(0)));
const tarNumber=bytes=>{const text=tarText(bytes).trim();if(!/^[0-7]*$/.test(text))fail('Invalid TAR numeric field.');const n=parseInt(text||'0',8);if(!Number.isSafeInteger(n))fail('Invalid TAR size.');return n;};
function tarRecords(bytes,limits){
  const output=collector(limits);let cursor=0,entries=0,pax=null,longName=null;
  while(cursor+512<=bytes.length){
    const header=bytes.subarray(cursor,cursor+512);cursor+=512;
    if(header.every(byte=>byte===0)){if(bytes.subarray(cursor).some(byte=>byte!==0))fail('Unexpected data after TAR end marker.');break;}
    if(++entries>limits.entries)fail('Archive has too many entries.','ARCHIVE_ENTRY_LIMIT');
    const checksum=tarNumber(header.subarray(148,156));let sum=0;for(let i=0;i<512;i++)sum+=i>=148&&i<156?32:header[i];
    if(sum!==checksum)fail('TAR header checksum is invalid.');
    const size=tarNumber(header.subarray(124,136)),type=String.fromCharCode(header[156]||48);
    if(size>limits.fileBytes||cursor+size>bytes.length)fail('TAR entry exceeds its size limit.','ARCHIVE_SIZE_LIMIT');
    const data=bytes.subarray(cursor,cursor+size);cursor+=Math.ceil(size/512)*512;
    if(cursor>bytes.length)fail('Truncated TAR entry.');
    if(type==='x'){
      if(pax||size>65536)fail('Invalid TAR extended metadata.');pax={};let pos=0;
      while(pos<data.length){const space=data.indexOf(32,pos),length=Number(data.subarray(pos,space).toString());
        if(space<0||!Number.isSafeInteger(length)||length<5||pos+length>data.length||data[pos+length-1]!==10)fail('Invalid TAR extended metadata.');
        const record=utf8(data.subarray(space+1,pos+length-1)),equal=record.indexOf('=');if(equal<1)fail('Invalid TAR extended metadata.');
        const key=record.slice(0,equal),value=record.slice(equal+1);
        if(/link|sparse/i.test(key))fail('TAR link and sparse metadata are forbidden.','ARCHIVE_LINK_REJECTED');
        if(!['path','size','mtime','atime','ctime','uid','gid','uname','gname','charset','comment'].includes(key))fail('Unsupported TAR extended metadata.');
        pax[key]=value;pos+=length;
      }continue;
    }
    if(type==='L'){if(longName||size>2048)fail('Invalid TAR long filename.');longName=tarText(data);continue;}
    if(!['0','5'].includes(type)||tarText(header.subarray(157,257)))fail('Archive links and special files are forbidden.','ARCHIVE_LINK_REJECTED');
    if(pax?.size!==undefined&&Number(pax.size)!==size)fail('TAR entry size disagrees with extended metadata.');
    const prefix=tarText(header.subarray(345,500)),base=tarText(header.subarray(0,100)),name=pax?.path||longName||(prefix?prefix+'/'+base:base);
    if(type==='5'&&size)fail('TAR directory has unexpected data.');
    output.add(name,data,type==='5');pax=null;longName=null;
  }
  if(pax||longName||cursor<bytes.length&&bytes.subarray(cursor).some(byte=>byte!==0))fail('Truncated TAR archive.');
  return output.records;
}
export function parseUploadArchive(bytes,name,options={}){
  const limits=limitsFor(options);bytes=Buffer.from(bytes);
  if(/\.zip$/i.test(name))return zipRecords(bytes,limits);
  if(/\.(?:tar\.gz|tgz)$/i.test(name)){
    const compressedSize=bytes.length;
    try{bytes=gunzipSync(bytes,{maxOutputLength:limits.totalBytes+limits.entries*1024});}catch{fail('Gzip expansion exceeds its limit or is invalid.','ARCHIVE_SIZE_LIMIT');}
    if(bytes.length>Math.max(1,compressedSize)*limits.ratio)fail('Archive exceeds the compression-ratio limit.','ARCHIVE_SIZE_LIMIT');
  }else if(!/\.tar$/i.test(name))fail('Supported archives: ZIP, TAR and TAR.GZ.','UNSUPPORTED_ARCHIVE');
  return tarRecords(bytes,limits);
}
/** Validate/decompress everything before creating the unique extraction folder. */
export function extractUploadArchive(workspacesRoot,sessionId,archive,records){
  validateSessionId(sessionId);
  const workspace=path.resolve(workspacesRoot,sessionId);assertUnlinkedPath(workspace);
  const base=safeUploadName(archive.filename.replace(/\.(?:tar\.gz|tgz|zip|tar)$/i,'')).slice(0,80)+'-extracted';
  let folder;
  for(let i=1;i<=10000;i++){
    const relative='uploads/'+base+(i===1?'':` (${i})`),resolved=resolveWorkspacePath(workspace,relative,{allowMissing:true,internalAccess:true});
    try{fs.mkdirSync(resolved.target);folder=relative;break;}catch(error){if(error.code!=='EEXIST')throw error;}
  }
  if(!folder)fail('Too many archives share this filename.');
  const files=[];
  for(const record of records){
    const relative=folder+'/'+record.relative;
    writeWorkspaceFile(workspace,relative,record.data,{maxBytes:UPLOAD_ARCHIVE_LIMITS.fileBytes,internalAccess:true,exclusive:true});
    files.push({path:relative,filename:path.posix.basename(relative),original_name:record.original_name,size:record.data.length,archive_path:archive.path});
  }
  return {extraction_directory:folder,extracted_files:files};
}
