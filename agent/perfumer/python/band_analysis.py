"""Band-group metrics from the model's original, independently regressed columns."""
from __future__ import annotations

import numpy as np


def analyse_bands(pred, convention, fixed_ranks=None):
    p = np.asarray(pred, dtype=np.float64)
    if convention not in {'vb', 'fermi'} or p.ndim != 3 or p.shape[0] not in {1, 2} or p.shape[1] < 1 or p.shape[2] != 12 or not np.isfinite(p).all():
        raise ValueError('Analysis requires finite (1 or 2, K, 12) predictions and a known convention.')
    delta = np.diff(p, axis=2)
    tolerance = 1e-6
    violations = delta < -tolerance
    count = int(violations.sum())
    dispersion = np.ptp(p, axis=1)
    spin, band = np.unravel_index(dispersion.argmax(), dispersion.shape)
    out = dict(schema_version='perfumer-band-analysis-v3',
        validity=dict(status='predicted', reasons=[]),
        rank_order=dict(intended='energy_rank_at_each_k', observed_consistent=count == 0,
            adjacent_violation_count=count, adjacent_pair_count=int(delta.size),
            max_inversion_ev=float(max(0., -delta.min())), tolerance_ev=tolerance,
            role='diagnostic', architecturally_enforced=False,
            affects_band_group_analysis=False),
        energy_reference='model_reference_zero', fermi_energy_ev=None,
        fermi_level_independently_verified=False, occupation_evidence='unavailable',
        classification='reference_zero_crossings', band_gap_ev=None, band_overlap_ev=None,
        is_metallic_by_prediction=None,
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
        # split_point regresses each rank independently. Within-group inversions
        # do not invalidate these group extrema; sorting would change the labels.
        out['classification'] = 'predicted_positive_gap' if gap > tolerance else 'predicted_band_overlap' if gap < -tolerance else 'predicted_near_zero'
        if gap > tolerance:
            out.update(band_gap_ev=gap, eligible_for_gap_target=True)
        elif gap < -tolerance:
            out['band_overlap_ev'] = -gap
        out['interpretation'] = ('Predicted gap: minimum of all six conduction outputs minus maximum of all six valence outputs, '
            'across the supplied spin channels and sampled path. Negative separation is band-group overlap. '
            'Band-group assignment follows the vb model convention.')
    else:
        crossing = [{'spin': int(s), 'rank': int(b)} for s in range(len(p)) for b in range(12)
            if p[s, :, b].min() <= 0 <= p[s, :, b].max()]
        out.update(spin_rank_channels_crossing_model_zero=crossing,
            bands_crossing_model_zero=sorted({item['rank'] for item in crossing}),
            n_channels_crossing_model_zero=len(crossing),
            interpretation='Counts of predicted spin/column channels spanning the model reference zero along the sampled path.')
    if fixed_ranks is not None:
        out['rank_order'].update(intended='fixed_global_energy_rank', architecturally_enforced=True,
                                 role='Hermitian eigenvalue order')
        out.update(requested_band_indices=fixed_ranks, band_gap_ev=None, band_overlap_ev=None,
                   eligible_for_gap_target=False, occupation_evidence='caller_requested_window_only',
                   energy_reference='shared_vbm_zero' if convention == 'vb' else 'fermi_zero')
        if convention == 'vb':
            out.update(classification='requested_group_separation',
                interpretation='Separation of the requested lower-six and upper-six global-rank groups; occupations are not independently established.')
    if len(p) > 1:
        out['spin_channels'] = [analyse_bands(channel[None, ...], convention,
            [fixed_ranks[i]] if fixed_ranks is not None else None) for i, channel in enumerate(p)]
    return out
