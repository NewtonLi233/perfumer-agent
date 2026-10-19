"""Analysis of unmodified model outputs, separate from occupation/DFT evidence."""
from __future__ import annotations

import numpy as np


def analyse_bands(pred, convention):
    p = np.asarray(pred, dtype=np.float64)
    if convention not in {'vb', 'fermi'} or p.ndim != 3 or p.shape[0] not in {1, 2} or p.shape[1] < 1 or p.shape[2] != 12 or not np.isfinite(p).all():
        raise ValueError('Analysis requires finite (1 or 2, K, 12) predictions and a known convention.')
    delta = np.diff(p, axis=2)
    tolerance = 1e-6
    violations = delta < -tolerance
    count = int(violations.sum())
    dispersion = np.ptp(p, axis=1)
    spin, band = np.unravel_index(dispersion.argmax(), dispersion.shape)
    reasons = []
    if count:
        reasons.append('Predicted columns violate their intended energy-rank order; no sorting or band reassignment has been applied.')
    reasons.append('Model reference zero is not an independently calculated Fermi level; occupations and metallicity have not been established.')
    out = dict(schema_version='perfumer-band-analysis-v2',
        validity=dict(status='rank_inconsistent' if count else 'conditional', reasons=reasons),
        rank_order=dict(intended='energy_rank_at_each_k', observed_consistent=count == 0,
            adjacent_violation_count=count, adjacent_pair_count=int(delta.size),
            max_inversion_ev=float(max(0., -delta.min())), tolerance_ev=tolerance),
        energy_reference='model_reference_zero', fermi_energy_ev=None,
        fermi_level_independently_verified=False, occupation_evidence='unavailable',
        classification='indeterminate', band_gap_ev=None, is_metallic_by_prediction=None,
        eligible_for_gap_target=False, eligible_for_metallicity_target=False,
        band_dispersion_ev=dispersion[spin].tolist(), most_dispersive_band=int(band),
        most_dispersive_spin=int(spin), mean_abs_energy_ev=float(np.abs(p).mean()),
        analysis_scope='all supplied spin channels and sampled k points; finite path and model output only',
        sample_values_modified=False)
    if convention == 'vb':
        vb = float(p[:, :, :6].max())
        cb = float(p[:, :, 6:].min())
        gap = cb - vb
        out.update(nominal_vbm_ev=vb, nominal_cbm_ev=cb, nominal_indirect_gap_ev=gap,
            nominal_min_direct_gap_ev=float((p[:, :, 6:].min(axis=2) - p[:, :, :6].max(axis=2)).min()),
            nominal_band_groups=dict(valence_columns=list(range(6)), conduction_columns=list(range(6, 12))),
            diagnostics=dict(fixed_columns_indirect_gap_ev=float(p[:, :, 6].min() - p[:, :, 5].max()),
                fixed_columns_method='diagnostic only: minimum column 6 minus maximum column 5'))
        if not count:
            out['classification'] = 'conditional_positive_gap' if gap > tolerance else 'conditional_band_overlap' if gap < -tolerance else 'unresolved_near_zero'
            if gap > tolerance:
                out.update(band_gap_ev=gap, eligible_for_gap_target=True)
        out['interpretation'] = ('The signed nominal gap compares ALL six nominal valence and six nominal conduction outputs. '
            'A negative value is nominal band-group overlap, not a validated metallic classification. '
            'A positive gap is conditional on the model band-group assignment, not proof of a semiconductor.')
    else:
        crossing = [{'spin': int(s), 'rank': int(b)} for s in range(len(p)) for b in range(12)
            if p[s, :, b].min() <= 0 <= p[s, :, b].max()]
        out.update(spin_rank_channels_crossing_model_zero=crossing,
            bands_crossing_model_zero=sorted({item['rank'] for item in crossing}),
            n_channels_crossing_model_zero=len(crossing),
            interpretation='Crossings of the chosen model reference zero are diagnostics; they do not establish an independent Fermi surface or metallic ground state.')
    if len(p) > 1:
        out['spin_channels'] = [analyse_bands(channel[None, ...], convention) for channel in p]
    return out
