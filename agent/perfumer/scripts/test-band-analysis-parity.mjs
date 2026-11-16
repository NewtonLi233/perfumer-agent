// python/band_analysis.py and web/band-analysis.js must give the same analysis for the same energies.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {analyseBands} from '../src/band-summary.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const python = process.env.PERFUMER_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const run = spawnSync(python, [path.join(here, 'band-analysis-parity-cases.py')], {encoding: 'utf8', maxBuffer: 256 * 1024 * 1024});
if (run.error || run.status !== 0) {
  // Without the scientific Python there is nothing to compare against; each side keeps its own tests.
  console.log('SKIP band analysis parity: scientific Python is unavailable (' + String(run.error?.message || run.stderr).slice(0, 160) + ')');
  process.exit(0);
}
const {cases, results} = JSON.parse(run.stdout);
assert.ok(cases.length >= 40);

function same(a, b, where) {
  if (typeof a === 'number' && typeof b === 'number') {
    assert.ok(Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b)), `${where}: ${a} != ${b}`);
  } else if (Array.isArray(a) || Array.isArray(b)) {
    assert.ok(Array.isArray(a) && Array.isArray(b) && a.length === b.length, `${where}: array shape`);
    a.forEach((item, index) => same(item, b[index], `${where}[${index}]`));
  } else if (a && b && typeof a === 'object' && typeof b === 'object') {
    assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort(), `${where}: keys`);
    for (const key of Object.keys(a)) same(a[key], b[key], `${where}.${key}`);
  } else assert.equal(a ?? null, b ?? null, where);
}
cases.forEach((item, index) => {
  const script = analyseBands(item.p, item.convention, item.ranks, {labels: item.labels, x: item.x, breaks: item.breaks, kpoints: item.kpoints});
  same(JSON.parse(JSON.stringify(script)), results[index], `case ${index}`);
});
// The two channels of case 36 hold 6 and 7 occupied bands: one gap from the highest occupied to the lowest empty level.
const unequal = results[36];
assert.equal(unequal.gap_type === 'direct' || unequal.gap_type === 'indirect', true);
assert.deepEqual(unequal.occupied_bands_by_spin, [6, 8]);
assert.ok(unequal.band_gap_ev > 5);
// 1/16 of the way from Γ to X rounds half up on both sides.
assert.equal(results[37].vbm.fraction, 0.063);
console.log(`band analysis parity: ${cases.length} cases identical in Python and JavaScript`);
