"""Shared cases for test-band-analysis-parity.mjs: prints the inputs and python/band_analysis.py results as JSON."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'python'))
import numpy as np
from band_analysis import analyse_bands


def case(p, convention, ranks, labels, x, breaks, kpoints):
    return dict(p=np.asarray(p, float).tolist(), convention=convention, ranks=ranks, labels=labels, x=list(map(float, x)),
                breaks=breaks, kpoints=np.asarray(kpoints, float).tolist())


rng = np.random.default_rng(20261116)
cases = []
for trial in range(36):
    spins, count = 1 + trial % 2, 25
    values = np.sort(rng.normal(0, 3, (spins, count, 12)), axis=2)
    if trial % 3 == 0:
        values[:, :, 6:] += 1.5
    cases.append(case(values, 'fermi' if trial % 4 == 1 else 'vb', [list(range(3 + s, 15 + s)) for s in range(spins)],
                      {'G': [0, 24], 'X': [8], 'L': [16]}, np.linspace(0, 2, count), [12], rng.random((count, 3))))
# A gapped fermi window whose spin channels hold 6 and 7 occupied bands.
values = np.sort(rng.normal(0, 1, (2, 17, 12)), axis=2)
values[0, :, :6] -= 6
values[0, :, 6:] += 6
values[1, :, :7] -= 5
values[1, :, 7:] += 7
cases.append(case(values, 'fermi', [list(range(1, 13)), list(range(2, 14))], {'G': [0, 16], 'M': [8]}, np.arange(17), [], rng.random((17, 3))))
# The band edge exactly 1/16 of the way between two named points, and tied extrema.
values = np.tile(np.linspace(-6, 5, 12), (1, 17, 1))
values[0, 1, 5] = 0.5
values[0, 9, 6] = 0.6
values[0, 12, 6] = 0.6
cases.append(case(values, 'vb', None, {'G': [0], 'X': [16]}, np.arange(17), [], np.zeros((17, 3))))
# One k point, overlapping bands, and a metal crossing the Fermi level.
cases.append(case(np.linspace(-3, 3, 12).reshape(1, 1, 12), 'vb', None, {'G': [0]}, [0], [], [[0, 0, 0]]))
values = np.sort(rng.normal(0, 2, (1, 9, 12)), axis=2)
cases.append(case(values, 'fermi', [list(range(5, 17))], {'G': [0], 'K': [4], 'M': [8]}, np.linspace(0, 1, 9), [5], rng.random((9, 3))))
results = [analyse_bands(c['p'], c['convention'], c['ranks'], {'labels': c['labels'], 'x': c['x'], 'breaks': c['breaks'], 'kpoints': c['kpoints']})
           for c in cases]
json.dump({'cases': cases, 'results': results}, sys.stdout, default=float)
