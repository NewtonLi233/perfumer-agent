/** Model-facing file capabilities. No shell, host paths, or linked files. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const reserved = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;
const internal = /^(?:\.perfumer-jobs|job-.*\.json|result-.*\.json|cancel-.*)$/i;
const scientificState = /^(?:relaxation-state\.json|relaxed_structure\.json|qe-last-structure\.json)$/i;
const executableFile = /\.(?:exe|com|dll|bat|cmd|ps1|vbs|wsf|js|mjs|cjs|py|pyc|pyd|pth|so|dylib|x)$/i;
const fail = (message, code='WORKSPACE_BOUNDARY') => { throw Object.assign(new Error(message), {code}); };
export const belowWorkspace = (root, target) => {
  const relative = path.relative(root, target);
  return !!relative && relative !== '..' && !relative.startsWith('..'+path.sep) && !path.isAbsolute(relative);
};
const identity = (a,b) => a.dev===b.dev && a.ino===b.ino;

/** Check every ancestor, including the workspace itself (junctions included). */
export function assertUnlinkedPath(absolute, {allowMissing=false}={}) {
  const parsed=path.parse(path.resolve(absolute)); let current=parsed.root;
  for (const part of path.resolve(absolute).slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current=path.join(current,part);
    let stat;
    try { stat=fs.lstatSync(current,{bigint:true}); }
    catch(error) { if(allowMissing && error.code==='ENOENT') return; throw error; }
    if(stat.isSymbolicLink()) fail('Linked paths are not allowed in a conversation workspace.');
    if(stat.isFile() && stat.nlink!==1n) fail('Hard-linked files are not allowed in a conversation workspace.');
  }
}

export function resolveWorkspacePath(workspace, supplied, {internalAccess=false,allowMissing=false,writeAccess=false}={}) {
  if(typeof supplied!=='string'||!supplied||supplied.length>2048||/[\x00-\x1f\x7f]/.test(supplied)) fail('Provide a valid workspace-relative file path.');
  const root=path.resolve(workspace);
  // Absolute paths are permitted only when they name a file inside this workspace.
  // Reject device/UNC paths and alternate Windows drives on every platform.
  if(/^(?:\\\\|\/\/|[a-z]:[^\\/])/i.test(supplied)) fail('Device, network and drive-relative paths are not allowed.');
  // A leading ./ is the same file; models often write it.
  const normalized=supplied.replace(/\\/g,'/').replace(/^(?:\.\/)+/,'');
  const target=path.isAbsolute(normalized)?path.resolve(normalized):path.resolve(root,normalized);
  if(!belowWorkspace(root,target)) fail('The file is outside this conversation workspace. Upload it to this conversation first.');
  const parts=path.relative(root,target).split(path.sep);
  if(!internalAccess && writeAccess && executableFile.test(parts.at(-1))) fail('Model file tools write scientific data and text, not executable files.');
  // Validate the original spelling too, so normalization cannot conceal traversal.
  if(normalized.split('/').some(part=>part==='.'||part==='..')) fail('Dot path segments are not allowed.');
  for(const part of parts) {
    if(!part||/[<>:"|?*]/.test(part)||/[. ]$/.test(part)||/~\d/.test(part)||reserved.test(part)||Buffer.byteLength(part)>255) fail('The workspace file path is unsafe or not portable (including Windows short-name aliases).');
    if(!internalAccess && internal.test(part)) fail('Internal calculation control files are not model-editable.');
    if(!internalAccess && writeAccess && scientificState.test(part)) fail('Verified calculation state is read-only to model file tools.');
  }
  assertUnlinkedPath(root);
  const realRoot=fs.realpathSync(root);
  assertUnlinkedPath(target,{allowMissing});
  let nearest=target;
  while(!fs.existsSync(nearest)) nearest=path.dirname(nearest);
  const real=fs.realpathSync(nearest);
  if(real!==realRoot && !belowWorkspace(realRoot,real)) fail('The canonical file path is outside the workspace.');
  return {root,target,relative:parts.join('/'),realRoot};
}

export function readWorkspaceFile(workspace, supplied, options={}) {
  try { return readExistingWorkspaceFile(workspace, supplied, options); }
  catch(error) {
    // The host path stays out of the message a model or user reads.
    if(error?.code==='ENOENT') throw Object.assign(new Error(`File not found in this conversation: ${supplied}`),{code:'ENOENT'});
    throw error;
  }
}

function readExistingWorkspaceFile(workspace, supplied, {maxBytes=2*1024*1024,internalAccess=false}={}) {
  const resolved=resolveWorkspacePath(workspace,supplied,{internalAccess});
  const before=fs.lstatSync(resolved.target,{bigint:true});
  if(!before.isFile()||before.nlink!==1n) fail('Only regular unlinked workspace files can be read.');
  if(before.size>BigInt(maxBytes)) fail(`File exceeds the ${maxBytes}-byte read limit. Use a smaller file or a scientific tool.`, 'WORKSPACE_FILE_TOO_LARGE');
  const fd=fs.openSync(resolved.target,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));
  try {
    const opened=fs.fstatSync(fd,{bigint:true});
    resolveWorkspacePath(workspace,supplied,{internalAccess});
    const after=fs.lstatSync(resolved.target,{bigint:true});
    if(!identity(opened,before)||!identity(after,opened)||opened.nlink!==1n||!opened.isFile()) fail('File changed while opening it. Retry.');
    const bytes=Buffer.alloc(Number(opened.size)); let offset=0;
    while(offset<bytes.length) { const count=fs.readSync(fd,bytes,offset,bytes.length-offset,offset); if(!count) fail('File changed while reading it.'); offset+=count; }
    const final=fs.fstatSync(fd,{bigint:true});
    if(final.size!==opened.size||final.mtimeNs!==opened.mtimeNs||final.ctimeNs!==opened.ctimeNs||final.nlink!==1n) fail('File changed while reading it. Retry.');
    return bytes;
  } finally { fs.closeSync(fd); }
}

export function writeWorkspaceFile(workspace, supplied, content, {maxBytes=2*1024*1024,internalAccess=false,exclusive=false}={}) {
  const bytes=Buffer.isBuffer(content)?content:Buffer.from(String(content),'utf8');
  if(bytes.length>maxBytes) fail('Workspace write exceeds the permitted byte limit.','WORKSPACE_FILE_TOO_LARGE');
  let resolved=resolveWorkspacePath(workspace,supplied,{internalAccess,allowMissing:true,writeAccess:true});
  const parent=path.dirname(resolved.target);
  fs.mkdirSync(parent,{recursive:true});
  resolved=resolveWorkspacePath(workspace,supplied,{internalAccess,allowMissing:true,writeAccess:true});
  // Never truncate a path while opening it: validate its inode before writing.
  let fd,created=false;
  try {
    try { fd=fs.openSync(resolved.target,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|(fs.constants.O_NOFOLLOW||0),0o600); created=true; }
    catch(error) { if(error.code!=='EEXIST'||exclusive) throw error; fd=fs.openSync(resolved.target,fs.constants.O_WRONLY|(fs.constants.O_NOFOLLOW||0)); }
    const opened=fs.fstatSync(fd,{bigint:true});
    resolveWorkspacePath(workspace,supplied,{internalAccess,writeAccess:true});
    const current=fs.lstatSync(resolved.target,{bigint:true});
    if(!opened.isFile()||opened.nlink!==1n||!identity(opened,current)) fail('Only regular unlinked workspace files can be written.');
    fs.ftruncateSync(fd,0); fs.writeFileSync(fd,bytes); fs.fsyncSync(fd);
  } finally { if(fd!==undefined) fs.closeSync(fd); }
  return {path:resolved.relative,bytes:bytes.length,created};
}

/** One list for the upload hint, the tool descriptions and this check. The worker recognises the format from the content. */
export const STRUCTURE_EXTENSIONS=['.json','.cif','.vasp','.poscar','.contcar','.xyz','.extxyz','.xsf','.in','.pwi','.out','.pwo','.txt',''];
export const STRUCTURE_FORMATS='CIF, POSCAR/CONTCAR, extended XYZ with a lattice, XSF, Quantum ESPRESSO pw.x input (.in/.pwi) or output (.out/.pwo), and JSON';
function listStructureFiles(workspace) {
  const found=[];
  for(const folder of ['uploads','prepared']) {
    try { for(const entry of fs.readdirSync(path.join(workspace,folder),{withFileTypes:true})) if(entry.isFile()&&found.length<20) found.push(folder+'/'+entry.name); }
    catch {}
  }
  return found;
}

/** Snapshot geometry inputs before a worker parses them. Library assets use their separate fixed configuration. */
export function snapshotStructureInput(workspace, spec, jobDirectory) {
  // GeSi was a built-in example up to 1.6.0 and stays readable for conversations saved then.
  if(spec===undefined || ['Si','WSe2','Al','GaAs','GeSi'].includes(spec)) return spec;
  if(spec && typeof spec==='object' && !Array.isArray(spec)) return structuredClone(spec);
  if(typeof spec!=='string') fail('structure_spec must be a structure object, example name or workspace file.');
  if(spec.trimStart().startsWith('{')) { JSON.parse(spec); return spec; }
  let bytes;
  try { bytes=readWorkspaceFile(workspace,spec,{maxBytes:16*1024*1024}); }
  catch(error) {
    if(error?.code!=='ENOENT') throw error;
    if(/^(?:mp-(?:\d+|[a-z]{1,12})|(?:(?:[A-Z][a-z]?|[()\[\]])\d*(?:\.\d+)?)+)$/.test(spec.trim()))
      fail(`"${spec}" is a formula or material ID, not a structure file. Find it with search_material_library and load it with load_material_library_structure, or use a built-in example (GaAs, WSe2, Si, Al).`,'STRUCTURE_NOT_FOUND');
    const files=listStructureFiles(workspace);
    fail(`STRUCTURE_NOT_FOUND: ${spec} is not a file in this conversation. `+(files.length?`Files here: ${files.join(', ')}.`
      :'No structure file has been uploaded yet: ask the user for one, or use search_material_library.'),'STRUCTURE_NOT_FOUND');
  }
  const extension=path.extname(spec).toLowerCase();
  if(!STRUCTURE_EXTENSIONS.includes(extension)&&!/^(?:poscar|contcar)/i.test(path.basename(spec)))
    fail(`STRUCTURE_FILE: ${path.basename(spec)} is not a recognised structure file. Supported: ${STRUCTURE_FORMATS}. Rename it or convert it to CIF or POSCAR.`,'STRUCTURE_FILE');
  const name='input-'+crypto.randomUUID()+(extension||'.vasp');
  const relative=path.relative(workspace,path.join(jobDirectory,name)).split(path.sep).join('/');
  writeWorkspaceFile(workspace,relative,bytes,{maxBytes:16*1024*1024,internalAccess:true,exclusive:true});
  return relative;
}

/** A scientific worker may write known outputs; pre-existing links anywhere in its workspace fail closed. */
export function assertWorkspaceTreeUnlinked(workspace) {
  assertUnlinkedPath(workspace); let count=0;
  const visit=folder=>{for(const entry of fs.readdirSync(folder,{withFileTypes:true})) {
    if(++count>20000) fail('Too many workspace entries for a safe calculation.');
    const file=path.join(folder,entry.name),stat=fs.lstatSync(file,{bigint:true});
    if(stat.isSymbolicLink()||(stat.isFile()&&stat.nlink!==1n)) fail('Remove linked workspace files before calculation.');
    if(stat.isDirectory()) visit(file); else if(!stat.isFile()) fail('Special files are not allowed in calculation workspaces.');
  }}; visit(workspace);
}
