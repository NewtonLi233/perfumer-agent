/** Standard ZIP downloads from recorded result files only. No workspace crawl. */
import fs from 'node:fs';
import path from 'node:path';
import {deflateRaw} from 'node:zlib';
import {promisify} from 'node:util';
import {validateSessionId} from './storage.mjs';

const deflate = promisify(deflateRaw);
export const RESULT_ZIP_LIMITS = Object.freeze({files:512, fileBytes:32*1024*1024, totalBytes:64*1024*1024});
const RESERVED = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;
const SECRET = /^(?:\.env(?:\..*)?|\.(?:npmrc|pypirc|netrc)|(?:[a-z0-9_-]+[-_])?config(?:\..*)?|settings\.json|credentials?(?:\..*)?|secrets?(?:\..*)?|(?:api[-_]?keys?|tokens?)(?:\..*)?|id_rsa|id_ed25519)$/i;
const EXCLUDED_DIRS = new Set(['.git','.ssh','.aws','.azure','node_modules','models','runtime']);
const MODEL = /\.(?:gguf|safetensors|onnx|pt|pth|ckpt|model)$/i;
let generating = false;

export class ResultDownloadError extends Error {
  constructor(message, code='INVALID_RESULT_PATH', status=400) {
    super(message); this.name='ResultDownloadError'; this.code=code; this.status=status;
  }
}
const fail=(message,code,status)=>{throw new ResultDownloadError(message,code,status);};
const below=(root,target)=>{const relative=path.relative(root,target);return !!relative&&relative!=='..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative);};

export function resultPathParts(relative) {
  if(typeof relative!=='string'||!relative||relative.length>2048||relative.includes('\\'))
    fail('Invalid result file path.');
  const parts=relative.split('/');
  for(const part of parts) {
    if(!part||part==='.'||part==='..'||/[<>:"|?*\x00-\x1f\x7f]/.test(part)||/[. ]$/.test(part)
      ||RESERVED.test(part)||Buffer.byteLength(part)>255)fail('Result file path is unsafe or not portable.');
    if(SECRET.test(part)||EXCLUDED_DIRS.has(part.toLowerCase()))
      fail('Application settings, credentials and model files are not calculation downloads.','EXCLUDED_RESULT_FILE');
  }
  if(MODEL.test(relative))fail('Model files are not calculation downloads.','EXCLUDED_RESULT_FILE');
  return parts;
}

function assertUnlinked(absolute) {
  const root=path.parse(absolute).root;
  let current=root;
  for(const part of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
    current=path.join(current,part);
    if(fs.lstatSync(current).isSymbolicLink())
      fail('Symbolic links and junctions are not allowed in result downloads.','LINKED_RESULT_PATH');
  }
}

/** Open the verified inode, so streaming never follows a later final-path swap. */
export function openResultFile(workspace, relative) {
  const parts=resultPathParts(relative), root=path.resolve(workspace), target=path.resolve(root,...parts);
  if(!below(root,target))fail('Result file is outside this conversation workspace.');
  let fd;
  try {
    assertUnlinked(target);
    // BigInt identity fields avoid losing low inode bits on Windows filesystems.
    const rootBefore=fs.lstatSync(root,{bigint:true}),rootReal=fs.realpathSync(root),real=fs.realpathSync(target),before=fs.lstatSync(target,{bigint:true});
    if(!rootBefore.isDirectory())fail('The conversation workspace must be a directory.');
    if(!before.isFile()||!below(rootReal,real))fail('Only regular files inside the conversation workspace can be downloaded.');
    if(before.nlink>1n)fail('Hard-linked result files are not allowed.','LINKED_RESULT_PATH');
    fd=fs.openSync(target,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));
    const identity=fs.fstatSync(fd,{bigint:true});
    assertUnlinked(target);
    const current=fs.lstatSync(target,{bigint:true}),rootAfter=fs.lstatSync(root,{bigint:true});
    if(!identity.isFile()||identity.dev!==before.dev||identity.ino!==before.ino||identity.size!==before.size
      ||identity.mtimeNs!==before.mtimeNs||identity.ctimeNs!==before.ctimeNs||identity.nlink!==1n
      ||current.isSymbolicLink()||!current.isFile()||current.dev!==identity.dev||current.ino!==identity.ino
      ||current.nlink!==identity.nlink||current.size!==identity.size||current.mtimeNs!==identity.mtimeNs||current.ctimeNs!==identity.ctimeNs
      ||rootAfter.isSymbolicLink()||!rootAfter.isDirectory()||rootAfter.dev!==rootBefore.dev||rootAfter.ino!==rootBefore.ino
      ||fs.realpathSync(root)!==rootReal||!below(rootReal,fs.realpathSync(target)))
      fail('Result files changed while preparing the download. Retry after the calculation finishes.','RESULT_FILES_CHANGED',409);
    return {fd,stat:fs.fstatSync(fd),identity,target,relative:parts.join('/')};
  } catch(error) {
    if(fd!==undefined)fs.closeSync(fd);
    if(error.code==='ENOENT'||error.code==='ENOTDIR')fail('A recorded result file is missing.','RESULT_FILE_MISSING',404);
    throw error;
  }
}

export function artifactDownloadUrl(session, relative) {
  validateSessionId(session);
  return '/artifacts/'+[session,...resultPathParts(relative)].map(encodeURIComponent).join('/')+'?download=1';
}

/** The recorded relative path and the local URL must describe the same file. */
export function validateRecordedDownload(session, file) {
  if(!file||typeof file!=='object'||file.url!==artifactDownloadUrl(session,file.path))
    fail('The recorded download URL does not match this conversation and relative file path.','RESULT_URL_MISMATCH');
  return file.path;
}

export function resultArchiveUrl(session, scope='all') {
  validateSessionId(session);
  if(!['all','latest'].includes(scope))fail('Result archive scope must be all or latest.','INVALID_ARCHIVE_SCOPE');
  return `/api/sessions/${encodeURIComponent(session)}/results.zip`+(scope==='latest'?'?scope=latest':'');
}

const CRC_TABLE=Uint32Array.from({length:256},(_,value)=>{
  for(let bit=0;bit<8;bit++)value=value&1?0xedb88320^(value>>>1):value>>>1;
  return value>>>0;
});
function crc32(bytes) {let crc=0xffffffff;for(const byte of bytes)crc=CRC_TABLE[(crc^byte)&255]^(crc>>>8);return (crc^0xffffffff)>>>0;}
function dosDateTime(mtime) {
  const date=new Date(Math.max(Date.UTC(1980,0,1),Math.min(Date.UTC(2107,11,31,23,59,58),Number(mtime))));
  return {time:(date.getUTCHours()<<11)|(date.getUTCMinutes()<<5)|(date.getUTCSeconds()>>1),
    date:((date.getUTCFullYear()-1980)<<9)|((date.getUTCMonth()+1)<<5)|date.getUTCDate()};
}

/** ZIP32 with UTF-8 paths and raw DEFLATE; limits keep all fields below ZIP64. */
export async function createResultArchive(workspace, session, files, limits=RESULT_ZIP_LIMITS) {
  validateSessionId(session);
  if(generating)fail('Another results ZIP is being prepared. Please retry shortly.','RESULT_ARCHIVE_BUSY',429);
  if(!Array.isArray(files)||!files.length)fail('This conversation has no recorded result downloads.','NO_RESULT_DOWNLOADS',404);
  const maxFiles=Math.min(limits.files??RESULT_ZIP_LIMITS.files,RESULT_ZIP_LIMITS.files);
  const maxFileBytes=Math.min(limits.fileBytes??RESULT_ZIP_LIMITS.fileBytes,RESULT_ZIP_LIMITS.fileBytes);
  const maxTotalBytes=Math.min(limits.totalBytes??RESULT_ZIP_LIMITS.totalBytes,RESULT_ZIP_LIMITS.totalBytes);
  generating=true;
  try {
    const paths=new Map(), portablePaths=new Set();
    for(const file of files) {
      const relative=validateRecordedDownload(session,file);
      if(paths.has(relative))continue;
      const key=relative.normalize('NFC').toLowerCase();
      if(portablePaths.has(key))fail('Result filenames collide on a portable filesystem.','RESULT_PATH_COLLISION');
      portablePaths.add(key);paths.set(relative,file);
      if(paths.size>maxFiles)fail(`Results ZIP exceeds the ${maxFiles}-file limit.`,'RESULT_ARCHIVE_TOO_LARGE',413);
    }
    const local=[],central=[];
    let offset=0,total=0;
    for(const relative of paths.keys()) {
      const opened=openResultFile(workspace,relative);
      let bytes;
      try {
        if(opened.stat.size>maxFileBytes||total+opened.stat.size>maxTotalBytes)
          fail('Results ZIP exceeds the permitted file or total byte limit. Download individual files instead.','RESULT_ARCHIVE_TOO_LARGE',413);
        // A bounded read prevents a concurrently growing file bypassing limits.
        bytes=Buffer.alloc(opened.stat.size);
        let read=0;
        while(read<bytes.length) {
          const count=fs.readSync(opened.fd,bytes,read,bytes.length-read,read);
          if(!count)fail('A result file changed during the download.','RESULT_FILES_CHANGED',409);
          read+=count;
        }
        const after=fs.fstatSync(opened.fd,{bigint:true});
        if(after.size!==opened.identity.size||after.mtimeNs!==opened.identity.mtimeNs||after.ctimeNs!==opened.identity.ctimeNs)
          fail('A result file changed during the download.','RESULT_FILES_CHANGED',409);
      } finally {fs.closeSync(opened.fd);}
      total+=bytes.length;
      const compressed=await deflate(bytes,{level:6}),name=Buffer.from(relative,'utf8'),crc=crc32(bytes),stamp=dosDateTime(opened.stat.mtimeMs);
      const header=Buffer.alloc(30);
      header.writeUInt32LE(0x04034b50,0);header.writeUInt16LE(20,4);header.writeUInt16LE(0x800,6);
      header.writeUInt16LE(8,8);header.writeUInt16LE(stamp.time,10);header.writeUInt16LE(stamp.date,12);
      header.writeUInt32LE(crc,14);header.writeUInt32LE(compressed.length,18);header.writeUInt32LE(bytes.length,22);header.writeUInt16LE(name.length,26);
      local.push(header,name,compressed);
      const entry=Buffer.alloc(46);
      entry.writeUInt32LE(0x02014b50,0);entry.writeUInt16LE(20,4);entry.writeUInt16LE(20,6);entry.writeUInt16LE(0x800,8);
      entry.writeUInt16LE(8,10);entry.writeUInt16LE(stamp.time,12);entry.writeUInt16LE(stamp.date,14);entry.writeUInt32LE(crc,16);
      entry.writeUInt32LE(compressed.length,20);entry.writeUInt32LE(bytes.length,24);entry.writeUInt16LE(name.length,28);entry.writeUInt32LE(offset,42);
      central.push(entry,name);offset+=header.length+name.length+compressed.length;
    }
    const centralSize=central.reduce((sum,part)=>sum+part.length,0),end=Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50,0);end.writeUInt16LE(paths.size,8);end.writeUInt16LE(paths.size,10);
    end.writeUInt32LE(centralSize,12);end.writeUInt32LE(offset,16);
    return {buffer:Buffer.concat([...local,...central,end]),filename:`${session}-results.zip`,fileCount:paths.size,uncompressedBytes:total};
  } finally {generating=false;}
}
