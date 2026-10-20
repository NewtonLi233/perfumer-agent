"""Real CPU energy/force validation for a verified relaxation-model candidate.

The desktop must verify the signed release and digest before invoking this
module. Loading a MACE model is not a safe operation for untrusted model bytes.
This probe establishes runtime compatibility, not physical accuracy.
"""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
from pathlib import Path
import re
import sys
sys.path.insert(0, str(Path(__file__).resolve().parent))


def validate_relax_model(path, expected_sha256):
    import numpy as np
    if not isinstance(expected_sha256, str) or not re.fullmatch(r'[0-9a-f]{64}', expected_sha256):
        raise ValueError('A valid expected SHA256 is required')
    path = Path(path).resolve(strict=True)
    from model_assets import verified_asset, mace_calculator
    actual = verified_asset(path, expected_sha256, 'Relax model')['sha256']
    from ase import Atoms
    from mace.calculators import MACECalculator
    atoms = Atoms('Si2', scaled_positions=[[0, 0, 0], [.25, .25, .25]],
        cell=[[0, 2.71545, 2.71545], [2.71545, 0, 2.71545], [2.71545, 2.71545, 0]], pbc=True)
    calc = mace_calculator(path, expected_sha256, device='cpu', default_dtype='float64')
    supported = sorted(int(z) for z in getattr(getattr(calc, 'z_table', None), 'zs', []))
    if 14 not in supported:
        raise ValueError('Relax model must support the Si compatibility probe')
    atoms.calc = calc
    energy, forces = float(atoms.get_potential_energy()), np.asarray(atoms.get_forces())
    if not np.isfinite(energy) or forces.shape != (2, 3) or not np.isfinite(forces).all():
        raise ValueError('Relax model produced invalid energy or forces')
    return dict(valid=True, model_sha256=actual, compatibility='perfumer-relax-potential-v1',
        device='cpu', dtype='float64', probe='Si2 energy and forces', energy_ev=energy,
        forces_ev_per_A=forces.tolist(), supported_atomic_numbers=supported,
        accuracy_validated=False)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--model', required=True)
    parser.add_argument('--sha256', required=True)
    args = parser.parse_args()
    try:
        with contextlib.redirect_stdout(sys.stderr):
            result = validate_relax_model(args.model, args.sha256)
    except Exception as error:
        print(json.dumps(dict(valid=False, error=str(error))))
        return 1
    print(json.dumps(result))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
