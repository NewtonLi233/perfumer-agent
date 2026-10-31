import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tests=[
  "test-band-v2-worker.mjs",
  "test-band-display.mjs",
  "test-band-analysis.mjs",
  "test-band-memory.mjs",
  "test-material-identity.mjs",
  "test-result-lifecycle.mjs",
  "test-result-panes.mjs",
  "test-history-replay.mjs",
  "test-ui-selection-state.mjs",
  "test-symmetry-label-layout.mjs",
  "test-context.mjs",
  "test-memory.mjs",
  "test-memory-context.mjs",
  "test-portable.mjs",
  "test-portable-http.mjs",
  "test-delete-sessions.mjs",
  "test-ui-delete.mjs",
  "test-ui-presentation.mjs",
  "test-ui-state.mjs",
  "test-backend-repair-20261019.mjs",
  "test-motion-summary.mjs",
  "test-presentation-settings.mjs",
  "test-model-runtime.mjs",
  "test-runs.mjs",
  "test-run-budget.mjs",
  "test-run-budget-http.mjs",
  "test-recovery.mjs",
  "test-storage.mjs",
  "test-session-isolation.mjs",
  "test-session-lifecycle.mjs",
  "test-ui-context.mjs",
  "test-ui-lifecycle.mjs",
  "test-ui-motion.mjs",
  "test-ui-usability.mjs",
  "test-agent-transport-guard.mjs",
  "test-llm-providers.mjs",
  "test-llm-connection-http.mjs",
  "test-llm-context.mjs",
  "test-ui-llm-context.mjs",
  "test-ui-settings-loading.mjs",
  "test-chat-attachments.mjs",
  "test-context-settings.mjs",
  "test-error-diagnostics.mjs",
  "test-library-discovery-tools.mjs",
  "test-relax-display.mjs",
  "test-response.mjs",
  "test-result-zip-http.mjs",
  "test-result-zip.mjs",
  "test-selected-language.mjs",
  "test-short-titles.mjs",
  "test-structure-viewer.mjs",
  "test-web-tools.mjs",
  "test-google-search.mjs",
  "test-materials-project.mjs",
  "test-defensive-boundaries.mjs",
  "test-owned-process.mjs",
  "test-runner-cancellation.mjs"
];
const dataRoot=fs.mkdtempSync(path.join(os.tmpdir(),'perfumer-release-tests-'));
// This integration suite launches four real Python workers. Cold starts on
// hosted Windows runners can exceed the usual two-minute suite allowance.
const suiteTimeouts=new Map([['test-band-v2-worker.mjs',300000],['test-library-discovery-tools.mjs',300000]]);
const failures=[];
try { for (const test of tests) {
  const timeout=suiteTimeouts.get(test)||120000,started=performance.now();
  console.log(`\nRUN ${test} (timeout ${timeout/1000}s)`);
  const result=spawnSync(process.execPath,['scripts/'+test],{cwd:root,stdio:'inherit',windowsHide:true,timeout,
    env:{...process.env,PERFUMER_DATA_DIR:dataRoot}});
  if(result.error || result.status!==0) {
    failures.push(test);
    console.error(`FAIL ${test}: ${JSON.stringify({elapsed_ms:Math.round(performance.now()-started),timeout_ms:timeout,
      exit_code:result.status,signal:result.signal,error:result.error?{code:result.error.code,message:result.error.message}:undefined})}`);
  }
} } finally { fs.rmSync(dataRoot,{recursive:true,force:true}); }
if(failures.length)throw new Error('Failed suites: '+failures.join(', '));
console.log('Release regression suite passed. No real LLM or QE jobs were submitted.');
