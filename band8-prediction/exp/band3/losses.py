"""Losses. `L = L_energy + lambda_edge * L_edge (+ a small curvature term)`, per the spec.

L_energy is a Huber on the absolute VBM-referenced energy, over positions that are BOTH a
valid label and not padding. Huber rather than plain MAE because the placement term spans
2.5 eV while dispersion is 0.23 eV, so early in training the residuals are large and an
L1 gradient of constant magnitude makes the placement fit noisy; the quadratic region near
zero is where the dispersion signal lives.

L_edge is the reason the model cannot win by predicting flat bands. On the curated
neighbour pairs, both of which lie in one segment:

    |(E_pred[j] - E_pred[i]) - (E_true[j] - E_true[i])|

A flat-band predictor scores 0.0179 eV here (measured, test split) and cannot do better,
because its every difference is exactly zero while the true differences are not. This term
never crosses a path break: `data.collate` only emits pairs from `x_neighbor_edges`, which
`preprocess.parse_record` has already asserted lie within one segment.

L_curve is second-difference smoothing and it is deliberately weighted near zero by default.
Over-smoothing would erase exactly what is interesting -- real crossings, narrow bands, and
near-degenerate structure -- so it exists to be swept, not to be trusted.

L_order is a hinge on rank ordering. The labels are energy-ranked at each k, so a correct
prediction is non-decreasing along the band axis; this penalises inversions rather than
architecturally forbidding them, because forcing monotonicity would also force it through
exact degeneracies where the internal order carries no physical meaning.
"""
from __future__ import annotations

import torch
import torch.nn.functional as Fn


def energy_loss(pred: torch.Tensor, y: torch.Tensor, mask: torch.Tensor,
                delta: float = 0.5,
                mat_w: torch.Tensor | None = None) -> torch.Tensor:
    """Huber on the valid, non-padded labels. `mat_w` is a per-material weight, (M,).

    WHY A PER-MATERIAL WEIGHT EXISTS. A pooled metal+semiconductor batch holds two tasks
    whose label SCALES differ: the metals' dispersion amplitude is ~0.54 eV against ~0.16 eV
    for the semiconductors. The loss is computed on raw eV, so the same RELATIVE error on a
    metal produces a ~3.4x larger residual and a ~3.4x larger gradient. With half the pool
    being metals, the semiconductor half -- the half that reached +11.53% -- is being
    outvoted by amplitude rather than by count. `mat_w` lets a caller equalise the two, and
    passing None keeps the previous behaviour exactly.

    The weight is applied per LABEL via its material row, and the result is renormalised by
    the summed weights rather than the label count, so the scale of the loss (and hence the
    meaning of --lr) does not shift with the batch's mix.
    """
    if not mask.any():
        return pred.sum() * 0.0
    if mat_w is None:
        return Fn.huber_loss(pred[mask], y[mask], delta=delta)
    per = Fn.huber_loss(pred, y, delta=delta, reduction="none")
    # `per` is computed over the FULL padded tensor, including positions the caller
    # intends `mask` to zero out. Padded slots can legitimately hold NaN/Inf (e.g. a
    # rare bf16 over/underflow reaching an unmasked-but-invalid k slot), and 0 * nan =
    # nan, not 0 -- so multiplying by mask directly does not remove it, it propagates
    # into the sum and from there into every gradient. torch.where selects the zero
    # WITHOUT multiplying through the NaN, which is what actually discards it.
    per = torch.where(mask, per, torch.zeros_like(per))
    w = mat_w.view(-1, *([1] * (per.dim() - 1))).expand_as(per)
    wm = w * mask
    return (per * wm).sum() / wm.sum().clamp(min=1e-12)


def edge_loss(pred: torch.Tensor, y: torch.Tensor, mask: torch.Tensor,
              edge_mat: torch.Tensor, edge_i: torch.Tensor,
              edge_j: torch.Tensor) -> torch.Tensor:
    """Finite-difference dispersion loss on the curated in-segment neighbour pairs."""
    if edge_mat.numel() == 0:
        return pred.sum() * 0.0
    pi, pj = pred[edge_mat, :, edge_i, :], pred[edge_mat, :, edge_j, :]
    yi, yj = y[edge_mat, :, edge_i, :], y[edge_mat, :, edge_j, :]
    ok = mask[edge_mat, :, edge_i, :] & mask[edge_mat, :, edge_j, :]
    if not ok.any():
        return pred.sum() * 0.0
    return ((pj - pi) - (yj - yi)).abs()[ok].mean()


def curvature_loss(pred: torch.Tensor, y: torch.Tensor,
                   mask: torch.Tensor) -> torch.Tensor:
    """Second difference along k, matched to the label's own. Auxiliary only.

    Matched to the label rather than driven to zero: a plain |d2E| penalty would flatten
    genuine band curvature, which is signal. Uses adjacent slots, which are adjacent in the
    path only inside a segment -- so this is an approximation, and the reason its weight
    defaults to 0.
    """
    if pred.shape[2] < 3:
        return pred.sum() * 0.0
    d2p = pred[:, :, 2:] - 2 * pred[:, :, 1:-1] + pred[:, :, :-2]
    d2y = y[:, :, 2:] - 2 * y[:, :, 1:-1] + y[:, :, :-2]
    ok = mask[:, :, 2:] & mask[:, :, 1:-1] & mask[:, :, :-2]
    if not ok.any():
        return pred.sum() * 0.0
    return (d2p - d2y).abs()[ok].mean()


def order_loss(pred: torch.Tensor, mask: torch.Tensor,
               margin: float = 0.0) -> torch.Tensor:
    """Hinge on rank inversions: penalise E[b+1] < E[b] - margin."""
    d = pred[..., 1:] - pred[..., :-1]
    ok = mask[..., 1:] & mask[..., :-1]
    if not ok.any():
        return pred.sum() * 0.0
    return Fn.relu(margin - d)[ok].mean()


def gap_loss(pred: torch.Tensor, y: torch.Tensor, mask: torch.Tensor,
             eps: float = 0.002) -> torch.Tensor:
    """Match the LOG of the gap between adjacent ranks, so band crossings are rewarded.

    Why this term is needed at all. Under `energy_rank_at_each_k` the 12 ranks are sorted at
    every k, so a crossing between two bands appears as the gap g_b(k) = E[b+1] - E[b] dipping
    to ~0 and rising again. Nothing in `energy_loss` or `edge_loss` rewards reproducing that:
    both are minimised perfectly well by twelve smooth, mutually parallel curves that never
    approach each other. Measured on the best model, that is exactly what happens -- the true
    band structure has a median of 72 (train) / 111 (test) gap minima below 0.1 eV and the
    prediction produces 18 / 16, a recall of 0.05.

    The fix is a change of scale, not a new penalty. Under an L1 loss on energies, being wrong
    by 0.05 eV about a 0.02 eV gap (a crossing that should be there and is not) costs the same
    as being wrong by 0.05 eV about a 3 eV gap (irrelevant). Taking the log makes the error
    RELATIVE, so a gap that should be near zero and is predicted at 0.5 eV is penalised
    heavily. `eps` sets where the log flattens out, and getting it wrong defeats the purpose.
    Measured on this drop the median adjacent-rank gap is 0.138 eV, but 20.6% of gaps are below
    0.02 eV and 13% below 0.001 eV -- and those tiny gaps ARE the crossings. An earlier version
    used eps = 0.02, which put 21% of gaps into the flat part of the log and so suppressed the
    gradient exactly where it was meant to be strongest. eps must sit below the CROSSING scale,
    not below the typical scale.

    Only within-rank pairs are compared, and only where BOTH labels are valid.
    """
    gp = pred[..., 1:] - pred[..., :-1]
    gt = y[..., 1:] - y[..., :-1]
    ok = mask[..., 1:] & mask[..., :-1]
    if not ok.any():
        return pred.sum() * 0.0
    # Ranks are sorted, so the true gap is >= 0; the prediction is not constrained, and
    # clamping keeps the log finite while still pushing a negative (inverted) prediction up.
    lp = torch.log(gp.clamp(min=0.0) + eps)
    lt = torch.log(gt.clamp(min=0.0) + eps)
    return (lp - lt).abs()[ok].mean()


def fft_loss(pred: torch.Tensor, y: torch.Tensor, mask: torch.Tensor,
             segments: list, n_freq: int = 8) -> torch.Tensor:
    """L1 on the low-frequency rFFT coefficients of each band, computed PER SEGMENT.

    Adapted from Bandformer (arXiv:2411.16483v2), which predicts `FFT[E - E_F]` real and
    imaginary parts directly and takes an L1 loss on each, then inverts. Their reasoning is
    that bands along a continuous k-path are oscillatory signals whose dispersion is carried
    by a few low-frequency components, so the frequency domain is both a more compact and a
    smoother place to fit.

    TWO THINGS HAD TO CHANGE for this drop, and both are forced rather than stylistic:

    1. **Per segment, not per path.** Bandformer resamples every material onto one continuous
       Eulerian (Latimer-Munro) k-path of a fixed 128 points, so a single FFT is well defined.
       Our spec forbids resampling (`full_actual_path`: no interpolation, no re-gridding) and
       our paths carry genuine breaks (`path_break_before`). An FFT across a discontinuity
       produces Gibbs ringing that contaminates every frequency bin, so the transform is taken
       within each segment separately.

    2. **A loss term, not the output parameterisation.** Bandformer's network emits FFT
       coefficients. Making that change here would alter the target and break comparability
       with every previous result, so this is added as an auxiliary term on top of the
       existing energy loss -- which also makes it possible to measure what the frequency
       domain is worth on its own.

    Segments shorter than 4 points are skipped: their rFFT has too few bins for a
    low-frequency comparison to mean anything. `n_freq` bins are compared, dropping bin 0,
    which is the segment mean and is already covered by the energy and placement terms.
    """
    if not segments:
        return pred.sum() * 0.0
    terms = []
    for m_idx, a, b in segments:
        n = b - a + 1
        if n < 4:
            continue
        p = pred[m_idx, :, a:b + 1, :]                 # (S, n, B)
        t = y[m_idx, :, a:b + 1, :]
        ok = mask[m_idx, :, a:b + 1, :].all(dim=1)     # (S, B): whole segment valid
        if not ok.any():
            continue
        # rFFT along the k axis. Normalised by segment length so segments of different
        # lengths contribute comparably rather than long ones dominating.
        fp = torch.fft.rfft(p, dim=1) / n
        ft = torch.fft.rfft(t, dim=1) / n
        k = min(n_freq + 1, fp.shape[1])
        d = (fp[:, 1:k] - ft[:, 1:k])                  # skip bin 0 = segment mean
        terms.append((d.real.abs() + d.imag.abs()).mean(dim=1)[ok].mean())
    if not terms:
        return pred.sum() * 0.0
    return torch.stack(terms).mean()


def gap_profile_loss(pred: torch.Tensor, y: torch.Tensor, mask: torch.Tensor,
                     segments: list, eps: float = 0.002) -> torch.Tensor:
    """Match the SHAPE of each adjacent-rank gap along k, not just its pointwise value.

    WHY `gap_loss` FAILED and this is different. `gap_loss` compares log g_b(k) pointwise, and
    a model can reduce it by shrinking EVERY gap at EVERY k -- squeezing the twelve bands
    together globally -- without ever producing a local crossing. Measured: adding it changed
    crossing recall from 0.048 to 0.038-0.053, i.e. not at all, while making shapeMAE worse
    (0.174 -> 0.179) exactly as a global squeeze would.

    A crossing is a LOCAL event: g_b(k) dips and recovers. So the quantity to match is the
    derivative of the gap along k, which is zero-mean by construction and therefore cannot be
    improved by any global rescaling:

        d/dk log(g_b(k) + eps)

    Taking the log first keeps this scale-free, so a dip from 0.05 to 0.005 eV (a crossing)
    weighs as much as one from 5 to 0.5 eV, which is the property the pointwise version was
    trying and failing to deliver.

    Worth stating the size of the prize, because it justifies the extra term: labels within
    0.05 eV of a neighbouring rank are 52% of all labels and carry 43% of the flat-band line
    on the test split. Crossings are not a rare special case here.

    Per segment, since a difference across a path break is meaningless.
    """
    if not segments:
        return pred.sum() * 0.0
    terms = []
    for m_idx, a, b in segments:
        if b - a + 1 < 3:
            continue
        p = pred[m_idx, :, a:b + 1, :]
        t = y[m_idx, :, a:b + 1, :]
        ok = mask[m_idx, :, a:b + 1, :]
        gp = torch.log((p[..., 1:] - p[..., :-1]).clamp(min=0.0) + eps)
        gt = torch.log((t[..., 1:] - t[..., :-1]).clamp(min=0.0) + eps)
        okg = ok[..., 1:] & ok[..., :-1]
        # Derivative along k: the local structure of the gap profile.
        dp = gp[:, 1:] - gp[:, :-1]
        dt = gt[:, 1:] - gt[:, :-1]
        okd = okg[:, 1:] & okg[:, :-1]
        if not okd.any():
            continue
        terms.append((dp - dt).abs()[okd].mean())
    if not terms:
        return pred.sum() * 0.0
    return torch.stack(terms).mean()


def total_loss(pred, batch, w_edge: float = 1.0, w_curve: float = 0.0,
               w_order: float = 0.0, huber_delta: float = 0.5,
               w_gap: float = 0.0, w_fft: float = 0.0, n_freq: int = 8,
               w_gapd: float = 0.0, mat_w: torch.Tensor | None = None):
    """-> (loss, parts). `batch.loss_mask()` is the only mask used: valid AND not padding.

    `mat_w` (M,) reweights the ENERGY term per material -- see energy_loss. It is not applied
    to the edge/fft terms, which are already differences or normalised per segment and so do
    not carry the same amplitude bias.
    """
    mask = batch.loss_mask()
    e = energy_loss(pred, batch.y, mask, huber_delta, mat_w)
    g = edge_loss(pred, batch.y, mask, batch.edge_mat, batch.edge_i, batch.edge_j)
    c = curvature_loss(pred, batch.y, mask) if w_curve else pred.sum() * 0.0
    o = order_loss(pred, mask) if w_order else pred.sum() * 0.0
    gp = gap_loss(pred, batch.y, mask) if w_gap else pred.sum() * 0.0
    ff = (fft_loss(pred, batch.y, mask, batch.segments, n_freq)
          if w_fft else pred.sum() * 0.0)
    gd = (gap_profile_loss(pred, batch.y, mask, batch.segments)
          if w_gapd else pred.sum() * 0.0)
    loss = (e + w_edge * g + w_curve * c + w_order * o + w_gap * gp
            + w_fft * ff + w_gapd * gd)
    return loss, {"energy": e.detach().item(), "edge": g.detach().item(),
                  "curve": c.detach().item(), "order": o.detach().item(),
                  "gap": gp.detach().item(), "fft": ff.detach().item(),
                  "gapd": gd.detach().item()}
