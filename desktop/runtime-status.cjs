const fs = require('node:fs');
const S = require('./settings.cjs');

function createRuntimeStatus({root, run, log = () => {}}) {
  let checked, pending;
  function snapshot() {
    const included = S.bundled(root);
    if (!included || !fs.existsSync(included.python)) return {state: 'missing', message: 'Bundled runtime missing. Reinstall the complete desktop package.'};
    return checked || {state: 'included', message: 'Scientific Python is included. Import verification is optional and runs only when requested.'};
  }
  function check() {
    if (pending) return pending;
    const included = S.bundled(root);
    if (!included || !fs.existsSync(included.python)) return Promise.resolve(snapshot());
    checked = {state: 'checking', message: 'Checking scientific imports… You can keep using your workspace.'};
    pending = (async () => {
      try {
        const diagnostic = await run(included.python, ['-c', "import sys, importlib.metadata as m; import numpy, scipy, ase, spglib, h5py, torch, mace; from mace.calculators import MACECalculator; print('Ready — Python '+sys.version.split()[0]+'; PyTorch '+m.version('torch')+'; MACE '+m.version('mace-torch'))"], {timeout: 45000});
        log(diagnostic);
        const marker = diagnostic.lastIndexOf('Ready — Python');
        if (marker < 0) throw Error('Runtime did not report readiness.');
        checked = {state: 'ready', message: 'Perfumer relax model v1.0 scientific runtime is ready.', checkedAt: new Date().toISOString()};
      } catch (error) {
        log(error.stack || error.message);
        checked = {state: 'failed', message: 'Scientific runtime check failed. See the diagnostic log.'};
      } finally { pending = null; }
      return checked;
    })();
    return pending;
  }
  return {snapshot, check};
}
module.exports = {createRuntimeStatus};
