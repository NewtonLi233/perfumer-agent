/** Explicit integration test against an existing task-owned QE test profile. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import qe from '../qe-installer.cjs';
const [profile,python]=process.argv.slice(2);
assert(profile&&python,'Pass an isolated test profile and bundled Python.');
const installer=qe.createInstaller({dataDir:profile,python});
installer.state=JSON.parse(fs.readFileSync(installer.stateFile));
assert.equal(installer.state.state,'ready');
installer.operation='install';
await installer.ownedDistribution();
const token=installer.state.ownerToken,root=qe._test.linuxPath(installer.root);
const base=['--distribution',installer.distribution,'--user','root','--exec'];
function start(input){
  let ready;const started=new Promise(resolve=>ready=resolve);
  const completion=qe._test.command(installer.wsl,[...base,'/usr/bin/setsid','--wait','/bin/bash','-s','--',root,token],
    {input,timeout:150000,onOutput:text=>{if(text.includes('TEST_READY'))ready();}}).then(output=>({output}),error=>({error:error.message}));
  return {started,completion};
}
const user=start(String.raw`set -eu
test "$(cat /etc/perfumer-qe-owner)" = "$2"
exec 9>/tmp/perfumer-qe.lock
flock -n 9
printf '%s\n' "$$" > "/tmp/perfumer-qe-test-job-$2.pid"
echo TEST_READY
sleep 120
`);
let setup,result;
try{
  await user.started;
  const source=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../qe-assets/provision.sh');
  await assert.rejects(qe._test.command(installer.wsl,[...base,'/usr/bin/setsid','--wait','/bin/bash','-s','--',root,token],
    {input:fs.readFileSync(source,'utf8').replaceAll('\r\n','\n'),timeout:15000}),/A QE calculation is running/);
  setup=start(String.raw`set -eu
test "$(cat /etc/perfumer-qe-owner)" = "$2"
printf '%s\n' "$$" > "/tmp/perfumer-qe-install-$2.pid"
echo TEST_READY
sleep 120
`);
  await setup.started;
  await installer.stopOwned();
  const stopped=await setup.completion;assert(stopped.error,'Owned setup group should have been stopped.');
  const survives=await qe._test.command(installer.wsl,[...base,'/bin/bash','-c',
    'read -r pid < "/tmp/perfumer-qe-test-job-$1.pid"; kill -0 "$pid"; grep -Fq -- "$1" "/proc/$pid/cmdline"; echo USER_JOB_SURVIVED','perfumer-test',token]);
  assert.match(survives,/USER_JOB_SURVIVED/);
  result={success:true,distribution:installer.distribution,repairBlockedByCalculationLock:true,ownedSetupGroupStopped:true,unrelatedJobSurvived:true};
}finally{
  // This uniquely named sleep fixture was created above; never terminate a distro.
  await qe._test.command(installer.wsl,[...base,'/bin/bash','-c',
    'test "$(cat /etc/perfumer-qe-owner)" = "$1"; file="/tmp/perfumer-qe-test-job-$1.pid"; if test -f "$file"; then read -r pid < "$file"; if test -f "/proc/$pid/cmdline" && grep -Fq -- "$1" "/proc/$pid/cmdline"; then kill -TERM -- "-$pid" || true; fi; rm -f -- "$file"; fi','perfumer-test-cleanup',token],{timeout:10000});
  await user.completion;
}
fs.writeFileSync(path.join(profile,'qe-lifecycle-integration-result.json'),JSON.stringify(result,null,2));
console.log('PASS '+JSON.stringify(result));
