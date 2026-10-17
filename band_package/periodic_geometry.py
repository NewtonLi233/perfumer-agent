"""Versioned input gauge for the deployed, representation-dependent band checkpoint.

This fixes the input convention, not the Bloch architecture or its accuracy. For
a fixed lattice basis the finite set of all atom-anchored cells is independent of
common translation, integer site representatives and site order. Its least
lexicographic member is therefore a deterministic representative. No rotations,
primitive-cell reduction, target energies or material IDs enter this selection.
"""
from __future__ import annotations

import numpy as np

GEOMETRY_PROTOCOL = 'periodic-atom-anchor-lexicographic-v1'
FRACTIONAL_GRID = 10 ** 10


def canonical_periodic_geometry(species, frac, u_by_site=None):
    """Return (species, frac, site U, original indices) in the canonical input gauge.

    Quantize relative positions at 1e-10 fractional units before comparing
    candidates, so floating-point cancellation cannot choose another anchor at a
    symmetry tie. The maximum displacement of a coordinate is half a grid unit.
    This precision contract is explicit; it is not a symmetry/geometry repair.
    Site-associated Hubbard values follow the permutation and break coincident
    site ties. Inputs and the user's exported structure remain unchanged.
    """
    species = list(species)
    frac = np.asarray(frac, dtype=np.float64)
    n = len(species)
    u = np.zeros(n, dtype=np.float64) if u_by_site is None else np.asarray(u_by_site, dtype=np.float64)
    if not n or frac.shape != (n, 3) or u.shape != (n,):
        raise ValueError('Nonempty (N, 3) fractional coordinates and N site values are required')
    if not np.isfinite(frac).all() or not np.isfinite(u).all():
        raise ValueError('Coordinates and site values must be finite')
    # Reducing first prevents integer overflow for ordinary unwrapped inputs.
    wrapped = np.remainder(frac, 1.0)
    names = sorted(set(species))
    z = np.asarray([names.index(s) for s in species], dtype=np.int64)
    # Every canonical row list starts with the least element. Only that element's
    # anchors can be lexicographic minima, avoiding unnecessary candidates.
    best_key = best = None
    for anchor in np.flatnonzero(z == 0):
        ticks = np.rint(np.remainder(wrapped - wrapped[anchor], 1.0) * FRACTIONAL_GRID).astype(np.int64) % FRACTIONAL_GRID
        order = np.lexsort((u, ticks[:, 2], ticks[:, 1], ticks[:, 0], z))
        key = tuple((int(z[i]), *(int(v) for v in ticks[i]), float(u[i])) for i in order)
        if best_key is None or key < best_key:
            best_key = key
            best = (order, ticks[order])
    order, ticks = best
    return [species[i] for i in order], ticks.astype(np.float64) / FRACTIONAL_GRID, u[order].copy(), order


def geometry_protocol():
    return dict(name=GEOMETRY_PROTOCOL, fractional_quantum=1 / FRACTIONAL_GRID,
        invariance_scope=['common fractional origin', 'integer periodic site representatives', 'atom order'],
        lattice_basis_preserved=True, site_conditions_permuted=True,
        checkpoint_architecture_changed=False, checkpoint_retrained=False,
        accuracy_status='Accuracy of this revised input protocol has not been established against held-out DFT targets.')
