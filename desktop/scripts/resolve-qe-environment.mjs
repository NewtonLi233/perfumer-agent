// Maintainer-only lock preparation in an explicitly supplied, owned test distro.
import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns/promises';
import assert from 'node:assert/strict';
import qe from '../qe-installer.cjs';
const root=path.resolve(process.argv[2]);
const state=JSON.parse(fs.readFileSync(path.join(root,'installer-state.json')));
assert(/^Perfumer-QE-[0-9a-f]{12}$/.test(state.distribution));
const wsl=path.win32.join(process.env.SystemRoot,'System32','wsl.exe');
const owner=await qe._test.command(wsl,['-d',state.distribution,'-u','root','--exec','cat','/etc/perfumer-qe-owner']);
assert.equal(owner.trim(),state.ownerToken);
const {address}=await dns.lookup('conda.anaconda.org',{family:4});assert(/^[0-9.]+$/.test(address));
const linux=qe._test.linuxPath(root);
const script=String.raw`set -e
mkdir -p /opt/perfumer-tools
cp "$1/tools/micromamba" /opt/perfumer-tools/micromamba
chmod 755 /opt/perfumer-tools/micromamba
printf '%s\n' "$2 conda.anaconda.org # perfumer-repository" >> /etc/hosts
export MAMBA_ROOT_PREFIX=/opt/perfumer-mamba
/opt/perfumer-tools/micromamba create --dry-run --json --no-rc -y -p /opt/perfumer-qe -c conda-forge --override-channels 'qe=7.5=h19104ac_2' > "$1/qe-conda-plan.json"
`;
console.log(await qe._test.command(wsl,['-d',state.distribution,'-u','root','--exec','bash','-s','--',linux,address],{input:script,timeout:600000,onOutput:console.log}));
const plan=JSON.parse(fs.readFileSync(path.join(root,'qe-conda-plan.json')));
assert.equal(plan.success,true);
console.log(JSON.stringify({packages:plan.actions.FETCH.length,bytes:plan.actions.FETCH.reduce((n,item)=>n+item.size,0)},null,2));
