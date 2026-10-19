const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const fields = {
  python: ['Python executable', 'file'], shell: ['Git Bash (bash.exe or sh.exe)', 'file'],
  band_checkpoint: ['Perfumer-band model checkpoint (.pt)', 'file'], mace_model: ['Band feature model (.model)', 'file'],
  mace_norm: ['Band feature normalization (.npz)', 'file'], relax_model: ['Perfumer relax model v1.0 (.model)', 'file'],
  material_library: ['Input-only material library folder', 'directory'], qe_config: ['QE configuration (.json)', 'file'],
};
const optionalFields = Object.fromEntries(['shell','material_library','qe_config'].map(key=>[key,fields[key]]));
const scienceFiles = [
  {key:'band_checkpoint',name:'Perfumer-band model v1.0',path:'models/Perfumer-band-model.pt',size:472277751,sha256:'46547ea61b910038a5d11e87d60b7695c495542a29b796dc4d4131070afd7101'},
  {key:'relax_model',name:'Perfumer relax model v1.0',path:'models/Perfumer-relax-model.model',size:44431951,sha256:'b25e6621e140d565a4796421209ad045259de06bdb5d37009e380064d8091e95'},
  {key:'mace_norm',name:'Band feature normalization',path:'models/band-normalization.npz',size:2360,sha256:'fcbf2e1d88b33929c48382627a420905b2bf57ee0fa084b0bd473769539a66fc'},
];
function bundled(root) {
  if(!fs.existsSync(path.join(root,'SCIENCE-BUNDLE.json')))return null;
  const selected={python:path.join(root,'runtime','python','python.exe')};
  for(const file of scienceFiles)selected[file.key]=path.join(root,file.path);
  for(const file of require('./model-vault.cjs').manifest(root))selected[file.key]=path.join(root,file.path);
  selected.mace_model=selected.relax_model;
  return selected;
}
function read(file) { return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}; }
function validate(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Settings must be an object.');
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (!Object.hasOwn(fields,key)) throw Error('Unknown setting: ' + key);
    if (typeof val !== 'string' || val.includes('\0')) throw Error('Invalid path: ' + key);
    if (!val.trim()) continue;
    if (!path.isAbsolute(val)) throw Error(fields[key][0] + ' must use an absolute path.');
    const stat = fs.statSync(val);
    if (fields[key][1] === 'directory' ? !stat.isDirectory() : !stat.isFile()) throw Error('Invalid file type: ' + key);
    out[key] = path.normalize(val);
  }
  return out;
}
function save(file, data) {
  const clean = validate(data), temp = file + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(clean, null, 2)); fs.renameSync(temp, file); return clean;
}
function environment(root, data, settings, managedData=data) {
  // A verified release selection is captured once at backend startup. Changing
  // the selection later never changes paths used by already running jobs.
  const release=require('./model-updates.cjs').resolveSelection(root,managedData);
  const relaxRelease=require('./relax-model-updates.cjs').resolveSelection(root,managedData);
  settings={...settings,...bundled(root),...release.settings,...relaxRelease.settings};
  // Desktop settings are deliberate; never inherit a source launcher's production paths/port.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => {
    const k=key.toUpperCase();return !k.startsWith('PERFUMER_')&&!['NODE_OPTIONS','NODE_PATH','ELECTRON_RUN_AS_NODE','PYTHONPATH','PYTHONHOME','VIRTUAL_ENV'].includes(k);
  }));
  Object.assign(env, {ELECTRON_RUN_AS_NODE:'1', PERFUMER_DESKTOP:'1', PERFUMER_HOST:'127.0.0.1', PERFUMER_PORT:'0',
    PERFUMER_DATA_DIR:data, PYTHONDONTWRITEBYTECODE:'1', PERFUMER_QE_CONFIG:settings.qe_config || path.join(managedData,'qe-config.json')});
  const keys = {python:'PYTHON', shell:'SHELL', band_checkpoint:'BAND_CHECKPOINT', mace_model:'MACE_MODEL', mace_norm:'MACE_NORM', relax_model:'RELAX_MODEL', material_library:'MATERIAL_LIBRARY_DIR'};
  for (const [key, suffix] of Object.entries(keys)) if (settings[key]) env['PERFUMER_'+suffix] = settings[key];
  if(settings.mace_model)env.PERFUMER_BAND_FEATURE_MODEL=settings.mace_model;
  if(release.contract)env.PERFUMER_BAND_RELEASE=JSON.stringify(release.contract);
  if(relaxRelease.contract)env.PERFUMER_RELAX_RELEASE=JSON.stringify(relaxRelease.contract);
  if(require('./model-vault.cjs').manifest(root).length)env.PERFUMER_MODEL_KEYRING=require('./model-vault.cjs').keyringPath(managedData);
  // No automatic discovery or launch of Ollama; the LLM endpoint belongs to the user.
  return env;
}
function run(exe, args, {cwd, log, timeout=120000, onChild}={}) {
  return new Promise((resolve,reject) => {
    const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!['PYTHONHOME','PYTHONPATH','VIRTUAL_ENV'].includes(key.toUpperCase())&&!key.toUpperCase().startsWith('PIP_')));
    const child = spawn(exe,args,{cwd,windowsHide:true,env:{...env,PYTHONDONTWRITEBYTECODE:'1',PYTHONUTF8:'1',PYTHONIOENCODING:'utf-8',PIP_CONFIG_FILE:process.platform==='win32'?'NUL':'/dev/null'},stdio:['ignore','pipe','pipe']});
    onChild?.(child);
    let output='',timedOut=false; const capture=b=>{output=(output+b.toString()).slice(-12000); log?.(b.toString());};
    child.stdout.on('data',capture); child.stderr.on('data',capture);
    const timer=setTimeout(()=>{
      timedOut=true;
      if(process.platform==='win32'){
        const killer=spawn('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
        killer.once('error',()=>child.kill());
      }else child.kill('SIGKILL');
    },timeout);
    child.once('error',e=>{clearTimeout(timer);reject(e);});
    child.once('close',code=>{clearTimeout(timer);timedOut?reject(Error('Dependency command timed out.')):code===0?resolve(output.trim()):reject(Error(output||`Command exited with ${code}`));});
  });
}
module.exports={fields,optionalFields,scienceFiles,bundled,read,validate,save,environment,run};
