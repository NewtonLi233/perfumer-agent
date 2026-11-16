"""Band-gap analysis of a predicted 12-band window.

The vb window holds six occupied bands (energy zero at the valence band maximum)
and six empty bands. A fermi window is split at the Fermi level (energy zero).
Band numbers are the one-based global band indices of the window, so "band 4"
is the fourth band counted from the lowest one. Locations are reported on the
sampled path: a labelled high-symmetry point, or a fraction of the way between
two labelled points. The JavaScript twin is src/band-summary.mjs; both must give
the same numbers.
"""
from __future__ import annotations

import numpy as np

SCHEMA = 'perfumer-band-analysis-v4'
ZERO_EV = 1e-6           # separations within this are zero
DIRECT_EV = 1e-3         # a direct gap this close to the band gap makes the gap direct
TIE_EV = 1e-4            # equal extrema at several k points
HC_EV_NM = 1239.84198


def gap_class(gap):
    if gap is None:
        return None
    if gap <= ZERO_EV:
        return 'semimetal_or_metal'
    if gap < .5:
        return 'narrow_gap_semiconductor'
    if gap < 3.:
        return 'semiconductor'
    if gap < 5.:
        return 'wide_gap_semiconductor'
    return 'insulator'


def point_name(name):
    return 'Γ' if str(name) in ('G', 'Gamma', 'GAMMA', '\\Gamma') else str(name)


class PathInfo:
    """Names k points of the sampled path."""

    def __init__(self, n_k, kpath=None):
        kpath = kpath or {}
        self.n_k = n_k
        self.labels = {}
        for name, indices in (kpath.get('labels') or {}).items():
            for i in indices if isinstance(indices, (list, tuple)) else [indices]:
                if isinstance(i, (int, np.integer)) and 0 <= i < n_k:
                    self.labels.setdefault(int(i), point_name(name))
        x = kpath.get('x')
        self.x = [float(v) for v in x] if isinstance(x, (list, tuple)) and len(x) == n_k else list(range(n_k))
        self.starts = sorted({0, *[int(b) for b in (kpath.get('breaks') or []) if 0 < int(b) < n_k]})
        q = kpath.get('kpoints')
        self.q = np.asarray(q, dtype=float) if q is not None and len(q) == n_k else None

    def segment(self, i):
        start = max(s for s in self.starts if s <= i)
        ends = [s for s in self.starts if s > i]
        return start, (ends[0] - 1 if ends else self.n_k - 1)

    def where(self, i):
        i = int(i)
        out = {'k_index': i}
        if self.q is not None:
            out['k_fractional'] = [round(float(v), 6) for v in self.q[i]]
        if i in self.labels:
            out['point'] = self.labels[i]
            return out
        start, end = self.segment(i)
        before = [j for j in self.labels if start <= j < i]
        after = [j for j in self.labels if i < j <= end]
        if before and after:
            a, b = max(before), min(after)
            span = self.x[b] - self.x[a]
            out['between'] = [self.labels[a], self.labels[b]]
            out['fraction'] = round((self.x[i] - self.x[a]) / span, 3) if span > 0 else None
        return out

    def points(self, indices):
        """Distinct labelled names among tied k indices."""
        names = []
        for i in indices:
            name = self.labels.get(int(i))
            if name and name not in names:
                names.append(name)
        return names


def band_number(ranks, spin, column):
    if ranks is not None:
        return int(ranks[spin][column])
    return int(column) + 1


def edge(spin, column, k, ranks, path, value, ties):
    return {'energy_ev': float(value), 'band': band_number(ranks, spin, column), 'spin': int(spin),
            **path.where(k), **({'also_at': ties} if len(ties) > 1 else {})}


def gapped(p, split, ranks, path):
    """Edges and gaps for columns [0, split) occupied and [split, 12) empty."""
    occ, emp = p[:, :, :split], p[:, :, split:]
    vbm, cbm = float(occ.max()), float(emp.min())
    s_v, k_v, c_v = np.unravel_index(occ.argmax(), occ.shape)
    s_c, k_c, c_c = np.unravel_index(emp.argmin(), emp.shape)
    gap = cbm - vbm
    out = {'vbm_ev': vbm, 'cbm_ev': cbm, 'band_edge_separation_ev': gap,
           'occupied_bands': band_number(ranks, s_v, split - 1),
           'vbm': edge(s_v, c_v, k_v, ranks, path, vbm, path.points(np.flatnonzero(occ[s_v].max(axis=1) >= vbm - TIE_EV))),
           'cbm': edge(s_c, split + c_c, k_c, ranks, path, cbm, path.points(np.flatnonzero(emp[s_c].min(axis=1) <= cbm + TIE_EV)))}
    if gap > ZERO_EV:
        out.update(band_gap_ev=gap, band_overlap_ev=None, is_metallic_by_prediction=False,
                   absorption_edge_nm=HC_EV_NM / gap)
    else:
        out.update(band_gap_ev=0.0, band_overlap_ev=max(0.0, -gap), is_metallic_by_prediction=True,
                   absorption_edge_nm=None)
    out['electronic_character'] = gap_class(gap)
    per_k = emp.min(axis=2) - occ.max(axis=2)          # [spin, k]: same-spin vertical gaps
    s_d, k_d = np.unravel_index(per_k.argmin(), per_k.shape)
    direct = float(per_k[s_d, k_d])
    out.update(direct_gap_ev=direct, direct_gap_at={**path.where(k_d), 'spin': int(s_d),
        'valence_band': band_number(ranks, s_d, int(occ[s_d, k_d].argmax())),
        'conduction_band': band_number(ranks, s_d, split + int(emp[s_d, k_d].argmin()))},
        direct_absorption_edge_nm=HC_EV_NM / direct if direct > ZERO_EV else None)
    out['gap_type'] = None if gap <= ZERO_EV else 'direct' if direct - gap <= DIRECT_EV else 'indirect'
    return out


def analyse_bands(pred, convention, fixed_ranks=None, kpath=None):
    p = np.asarray(pred, dtype=np.float64)
    if convention not in {'vb', 'fermi'} or p.ndim != 3 or p.shape[0] not in {1, 2} or p.shape[1] < 1 or p.shape[2] != 12 or not np.isfinite(p).all():
        raise ValueError('Analysis requires finite (1 or 2, K, 12) predictions and a known convention.')
    ranks = [list(map(int, row)) for row in fixed_ranks] if fixed_ranks is not None else None
    path = PathInfo(p.shape[1], kpath)
    dispersion = np.ptp(p, axis=1)
    spin, column = np.unravel_index(dispersion.argmax(), dispersion.shape)
    out = dict(schema_version=SCHEMA, convention=convention,
               energy_reference='valence_band_maximum' if convention == 'vb' else 'fermi_level',
               n_spin=int(p.shape[0]), band_numbers=ranks[0] if ranks else list(range(1, 13)),
               band_gap_ev=None, band_overlap_ev=None, gap_type=None, is_metallic_by_prediction=None,
               electronic_character=None,
               most_dispersive_band=band_number(ranks, spin, column), most_dispersive_spin=int(spin),
               most_dispersive_width_ev=float(dispersion[spin, column]),
               band_dispersion_ev=dispersion[spin].tolist())
    if convention == 'vb':
        out.update(gapped(p, 6, ranks, path))
    else:
        crossing = sorted({band_number(ranks, s, b) for s in range(len(p)) for b in range(12)
                           if p[s, :, b].min() <= 0 <= p[s, :, b].max()})
        out['bands_crossing_fermi'] = crossing
        if crossing:
            out.update(band_gap_ev=0.0, is_metallic_by_prediction=True, electronic_character='metal')
        else:
            below = (p.max(axis=1) < 0).sum(axis=1)            # occupied columns per spin
            if len(set(below.tolist())) == 1 and 0 < below[0] < 12:
                out.update(gapped(p, int(below[0]), ranks, path))
    out['eligible_for_gap_target'] = out.get('band_gap_ev') is not None
    out['eligible_for_metallicity_target'] = out.get('is_metallic_by_prediction') is not None
    if len(p) > 1:
        out['spin_channels'] = [analyse_bands(channel[None, ...], convention,
            [ranks[i]] if ranks is not None else None, kpath) for i, channel in enumerate(p)]
    return out
