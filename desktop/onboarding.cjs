const fs=require('node:fs');
const path=require('node:path');
function createOnboarding(file){
  function read(){
    try{const value=JSON.parse(fs.readFileSync(file,'utf8'));return {status:['deferred','completed'].includes(value.status)?value.status:'pending',step:[1,2,3].includes(value.step)?value.step:1,updatedAt:value.updatedAt||null};}
    catch{return {status:'pending',step:1,updatedAt:null};}
  }
  function save(change){
    const next={...read(),...change,updatedAt:new Date().toISOString()};
    if(!['pending','deferred','completed'].includes(next.status)||![1,2,3].includes(next.step))throw Error('Invalid onboarding state');
    fs.mkdirSync(path.dirname(file),{recursive:true});const temp=file+'.tmp';fs.writeFileSync(temp,JSON.stringify(next,null,2));fs.renameSync(temp,file);return next;
  }
  return {read,needsIntroduction:()=>read().status==='pending',step:step=>save({step}),defer:()=>save({status:'deferred'}),complete:()=>save({status:'completed',step:3})};
}
module.exports={createOnboarding};
