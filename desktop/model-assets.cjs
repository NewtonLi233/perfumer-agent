'use strict';
const fs=require('node:fs');
const crypto=require('node:crypto');

// The bundled weights are ready to use. Verification checks the published
// scientific identities without consulting user configuration or credentials.
async function verifyAssets({files,included}){
  const results=[];
  for(const file of files){
    let verified=false;
    try{
      const selected=included[file.key];
      if(fs.statSync(selected).size!==file.size)throw Error('Model size mismatch');
      const hash=crypto.createHash('sha256');
      for await(const block of fs.createReadStream(selected))hash.update(block);
      if(hash.digest('hex')!==file.sha256)throw Error('Model hash mismatch');
      verified=true;
    }catch{}
    results.push({name:file.name,status:verified?'verified':'hashMismatch'});
  }
  return results;
}
module.exports={verifyAssets};
