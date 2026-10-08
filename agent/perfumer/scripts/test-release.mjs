import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tests=['test-band-display.mjs','test-context.mjs','test-memory.mjs','test-memory-context.mjs',
  'test-portable.mjs','test-portable-http.mjs','test-delete-sessions.mjs','test-ui-delete.mjs',
  'test-ui-presentation.mjs','test-motion-summary.mjs','test-presentation-settings.mjs'];
const dataRoot=fs.mkdtempSync(path.join(os.tmpdir(),'perfumer-release-tests-'));
try { for (const test of tests) {
  const result=spawnSync(process.execPath,['scripts/'+test],{cwd:root,stdio:'inherit',windowsHide:true,
    env:{...process.env,PERFUMER_DATA_DIR:dataRoot}});
  if(result.error)throw result.error;
  if(result.status!==0)throw new Error(`${test} failed with status ${result.status}`);
} } finally { fs.rmSync(dataRoot,{recursive:true,force:true}); }
console.log('Release regression suite passed. No real LLM or QE jobs were submitted.');
