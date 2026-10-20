/** Explicit integration check; creates only a fresh task-owned WSL distribution. */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import qe from '../qe-installer.cjs';
const {createInstaller,DOWNLOADS}=qe;
const profile=process.argv[2],python=process.argv[3],cache=process.argv[4];
assert(profile&&path.isAbsolute(profile)&&python&&path.isAbsolute(python),'Pass isolated profile and bundled Python paths.');
const installer=createInstaller({dataDir:profile,python});
if(cache){
  const destination=path.join(profile,'runtime','qe','downloads');fs.mkdirSync(destination,{recursive:true});
  for(const item of DOWNLOADS)if(fs.existsSync(path.join(cache,item.name))&&!fs.existsSync(path.join(destination,item.name)))fs.copyFileSync(path.join(cache,item.name),path.join(destination,item.name));
}
let last='';
console.log('TEST_PROFILE '+profile);console.log('TEST_DISTRO '+installer.distribution);
const result=await installer.install({onProgress:state=>{
  const message=state.phase+' '+state.message;
  if(message!==last){last=message;console.log(message);}
}});
assert.equal(result.state,'ready');assert.equal(result.verification.scf_run,true);
assert.equal(result.verification.success,true);assert.equal(result.defaultActivated,true);
const checked=await installer.verify();assert.equal(checked.verification.success,true);
const source=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../agent/perfumer/python');
const preflight=await qe._test.command(python,['-B','-X','utf8','-c',
  "import os,sys,json;sys.path.insert(0,sys.argv[1]);os.environ['PERFUMER_QE_CONFIG']=sys.argv[2];from ase.build import bulk;from structures import to_structure;from qe_infer import preflight_pseudopotentials;config,metadata,species=preflight_pseudopotentials(to_structure(bulk('Si','diamond',a=5.43)));print(json.dumps({'success':True,'species':species,'mpi_ranks':config['mpi_ranks'],'pw_executable':config['pw_executable'],'pseudo':metadata['Si']['filename']}))",
  source,result.configPath],{timeout:60000});
const preflightResult=JSON.parse(preflight.trim());assert.equal(preflightResult.success,true);assert.deepEqual(preflightResult.species,['Si']);
fs.writeFileSync(path.join(profile,'qe-installer-integration-result.json'),JSON.stringify({result,checked,preflight:preflightResult},null,2));
console.log('PASS '+JSON.stringify({state:result.state,distribution:result.distribution,verification:result.verification,configPath:result.configPath}));
console.log('RETAINED test distribution; remove only this recorded test distro after parent review.');
