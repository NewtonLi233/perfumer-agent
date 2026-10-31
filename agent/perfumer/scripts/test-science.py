"""Portable scientific logic regressions. No model inference, LLM, or QE jobs."""
from pathlib import Path
import os
import subprocess
import sys

root = Path(__file__).resolve().parent
tests = [
    'test-band-autoselect.py', 'test-band-target-protocol.py', 'test-standard-request-entrypoints.py',
    'test-qe-band-context.py', 'test-electronic-prior.py', 'test-training-condition-templates.py',
    'test-training-band-context.py', 'test-relaxation-lineage.py', 'test-worker-training-lineage.py',
    'test-band-v2.py', 'test-atomic-motion.py', 'test-band-smoothing.py', 'test-band-analysis.py', 'test-material-library.py',
    'test-library-discovery.py', 'test-worker-library.py',
    'test-worker-band-guards.py', 'test-lr1e4-science-guards.py',
]
failed = []
for name in tests:
    print('\nRUN ' + name, flush=True)
    result = subprocess.run([sys.executable, '-X', 'utf8', str(root / name)],
                            env={**os.environ, 'PYTHONUTF8': '1'}, timeout=180)
    if result.returncode:
        failed.append(name)
if failed:
    sys.exit('Failed suites: ' + ', '.join(failed))
print('Scientific logic regressions passed; optional installed-corpus tests may skip.')
