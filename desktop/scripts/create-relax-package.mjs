/** Publisher utility; never creates a key or copies a private key into the package.
 * node create-relax-package.mjs --model FILE --private-key PRIVATE_PEM --version 1.1.0 --out NEW_FOLDER
 * Optional --asset-url https://publisher.example/model enables the same manifest on an HTTPS update channel.
 * Publish the public-key SHA256 fingerprint through an independent trusted channel.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import updates from '../relax-model-updates.cjs';
const options={};
for(let i=2;i<process.argv.length;i+=2){const key=process.argv[i];if(!['--model','--private-key','--version','--out','--asset-url'].includes(key)||!process.argv[i+1]||Object.hasOwn(options,key))throw Error('Expected --model, --private-key, --version, --out; optional --asset-url');options[key]=process.argv[i+1];}
for(const key of ['--model','--private-key','--version','--out'])if(!options[key])throw Error('Missing '+key);
const model=path.resolve(options['--model']),destination=path.resolve(options['--out']),privateKey=crypto.createPrivateKey(fs.readFileSync(options['--private-key']));
if(privateKey.asymmetricKeyType!=='ed25519')throw Error('An Ed25519 signing key is required');
const publisher=updates._test.publisherKey(crypto.createPublicKey(privateKey).export({type:'spki',format:'pem'}));
const asset={key:'relax_model',size:fs.statSync(model).size,sha256:await updates._test.hash(model)};
if(options['--asset-url'])asset.url=updates._test.publicURL(options['--asset-url']);
const release={schema:1,model:'perfumer-relax',version:options['--version'],compatibility:updates.COMPATIBILITY,assets:[asset]},bytes=Buffer.from(JSON.stringify(release));
const envelope={payload:bytes.toString('base64'),signature:crypto.sign(null,bytes,privateKey).toString('base64')};
updates._test.parseEnvelope(envelope,publisher);fs.mkdirSync(destination);
const file=path.join(destination,'Perfumer-relax-model.model');fs.copyFileSync(model,file,fs.constants.COPYFILE_EXCL);
if(await updates._test.hash(file)!==asset.sha256)throw Error('Model changed during packaging; package was not completed');
fs.writeFileSync(path.join(destination,'publisher.pem'),publisher.publicKey,{flag:'wx'});
fs.writeFileSync(path.join(destination,'manifest.json'),JSON.stringify(envelope,null,2)+'\n',{flag:'wx'});
console.log(JSON.stringify({directory:destination,version:release.version,publicKeySHA256:publisher.fingerprint,modelSHA256:asset.sha256,validation:'Runtime compatibility and scientific accuracy have not been validated by this packaging utility.'},null,2));
