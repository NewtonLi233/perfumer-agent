"""Evaluation on the FULL actual path, and the normalisation that inference must invert.

Two things this file is careful about.

**No resampling at evaluation.** `sampling_mode = full_actual_path` and the spec forbids
interpolating, sparsifying or re-gridding. Training samples a k window for batching, but a
scored prediction always covers every k-point of the record, one material at a time so a
823-point path does not have to be padded against a 50-point one.

**The target normalisation is stored and inverted here.** The model is trained on
(E - mu) / sigma with mu, sigma fitted on TRAIN labels only; every number this module
reports is in raw eV, having inverted it. The spec's requirement 8 is that the parameters
are saved and the transform is reversible, so they live in the checkpoint next to the
weights and `Normaliser.decode` is the only path back.

The metrics are the same four as the baselines, computed by the same code path, so a model
row and a baseline row in the report are directly comparable:

  MAE       macro over materials, on absolute VBM-referenced energies
  shapeMAE  after removing each band's own k-mean from BOTH sides -- the honest bar
  nbrMAE    finite differences on the curated in-segment neighbour pairs
  rankViol  fraction of adjacent band pairs predicted out of energy order
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import torch

from exp.band3 import features as F
from exp.band3.data import Batch, MaterialRecord, collate


@dataclass
class Normaliser:
    """Target standardisation, fitted on train labels only and invertible."""
    mu: float
    sigma: float

    @classmethod
    def fit(cls, records: list[MaterialRecord]) -> "Normaliser":
        v = np.concatenate([r.y_eigenvalues_ev[r.y_valid_mask].ravel() for r in records])
        return cls(float(v.mean()), float(v.std()) or 1.0)

    def encode(self, y: torch.Tensor) -> torch.Tensor:
        return (y - self.mu) / self.sigma

    def decode(self, y: torch.Tensor) -> torch.Tensor:
        return y * self.sigma + self.mu

    def state_dict(self) -> dict:
        return {"mu": self.mu, "sigma": self.sigma}


def _demean(a: np.ndarray, m: np.ndarray) -> np.ndarray:
    w = m.astype(np.float64)
    s = (a * w).sum(axis=1, keepdims=True)
    n = w.sum(axis=1, keepdims=True).clip(min=1)
    return a - s / n


@torch.no_grad()
def predict_material(model, rec: MaterialRecord, norm: Normaliser, device,
                     k_shuffle_seed: int | None = None) -> np.ndarray:
    """(S, K, B) prediction in raw eV over the material's ENTIRE actual k-path."""
    model.eval()
    b = collate([rec], k_window=0).to(device)
    gen = None
    if k_shuffle_seed is not None:
        gen = torch.Generator(device=device).manual_seed(k_shuffle_seed)
    out = model(b.view, n_spin_max=rec.n_spin, k_shuffle=gen)
    return norm.decode(out)[0, :rec.n_spin].float().cpu().numpy().astype(np.float64)


@torch.no_grad()
def evaluate(model, records: list[MaterialRecord], norm: Normaliser, device,
             k_shuffle_seed: int | None = None, limit: int = 0) -> dict:
    recs = records[:limit] if limit else records
    abs_err, shape_err, nbr_err, viol, dp_all, dy_all = [], [], [], [], [], []
    gap_err = []
    per_mat = []
    # Per band rank, because the ranks are not equally learnable and a single averaged
    # shapeMAE hides that. CB0 is a single near-parabolic edge with real curvature; the
    # deep valence ranks are dense, often near-degenerate and heavily mixed, so under
    # energy-rank sorting their dispersion is much closer to noise. Reporting only the mean
    # would let a genuine result at the band edges be diluted by ranks nothing can predict.
    from exp.band3.preprocess import N_BAND
    rank_shape = [[] for _ in range(N_BAND)]
    rank_flat = [[] for _ in range(N_BAND)]
    rank_pred = [[] for _ in range(N_BAND)]
    rank_true = [[] for _ in range(N_BAND)]
    # Per convention, because a pooled metal+semiconductor run has TWO tasks in it whose
    # flat-band lines differ by 3x (~0.51 eV for the fermi_zero metals against ~0.16 eV for
    # the shared_vbm_zero semiconductors). A single averaged shapeMAE over such a pool is not
    # interpretable at all: it moves when the mix changes, and a model that got worse at
    # semiconductors can look better simply by facing fewer of them. So the halves are always
    # reported separately, each against its OWN line. Single-convention pools emit one group,
    # which is the previous behaviour under a new key.
    by_conv: dict[str, dict[str, list]] = {}
    for r in recs:
        p = predict_material(model, r, norm, device, k_shuffle_seed)
        y = r.y_eigenvalues_ev.astype(np.float64)
        m = r.y_valid_mask
        ae = np.abs(p - y)[m]
        abs_err.append(ae)
        per_mat.append(ae.mean())

        dp, dy = _demean(p, m), _demean(y, m)
        shape_err.append(np.abs(dp - dy)[m])
        # `convention` is recovered from the record's own band_convention token rather than
        # from the pool manifest, so a pooled record is attributed to the right half even
        # though the manifest says "both".
        cv = {1: "vb", 2: "fermi"}.get(int(r.set_tokens[F.CATEGORICAL_ORDER.index(
            "band_convention")]) if r.set_tokens.shape[0] > F.CATEGORICAL_ORDER.index(
            "band_convention") else 0, "unknown")
        g = by_conv.setdefault(cv, {"shape": [], "flat": [], "n": 0})
        g["shape"].append(np.abs(dp - dy)[m])
        g["flat"].append(np.abs(dy)[m])
        g["n"] += 1
        dp_all.append(dp[m])
        dy_all.append(dy[m])
        for b in range(N_BAND):
            mm = m[..., b]
            rank_shape[b].append(np.abs(dp[..., b] - dy[..., b])[mm])
            rank_flat[b].append(np.abs(dy[..., b])[mm])   # the flat-band line for this rank
            rank_pred[b].append(dp[..., b][mm])
            rank_true[b].append(dy[..., b][mm])

        if len(r.neighbor_edges):
            i, j = r.neighbor_edges[:, 0], r.neighbor_edges[:, 1]
            ok = m[:, i, :] & m[:, j, :]
            nbr_err.append(np.abs((p[:, j] - p[:, i]) - (y[:, j] - y[:, i]))[ok])

        d = np.diff(p, axis=-1)
        ok = m[..., :-1] & m[..., 1:]
        viol.append(d[ok] < -1e-6)
        # Log-gap error: the crossing-sensitive quantity. Adjacent-rank gaps on a log scale,
        # so failing to bring two bands together where they should touch is penalised, which
        # neither shapeMAE nor rankViol notices. eps matches losses.gap_loss so the training
        # objective and this metric are on one scale; see that docstring for why 0.002 and not
        # 0.02. Reference points on this drop: a flat-band predictor scores 0.544, perfect is 0.
        gt = np.diff(y, axis=-1)
        gap_err.append(np.abs(np.log(np.clip(d, 0, None) + 0.002)
                              - np.log(np.clip(gt, 0, None) + 0.002))[ok])

    cat = lambda xs: np.concatenate(xs) if xs else np.zeros(1)
    from exp.band3.preprocess import BAND_IDS
    by_rank = {}
    for b, name in enumerate(BAND_IDS):
        sm, fl = cat(rank_shape[b]), cat(rank_flat[b])
        pr, tr = cat(rank_pred[b]), cat(rank_true[b])
        by_rank[name] = {
            "shapeMAE": float(sm.mean()),
            "flat_line": float(fl.mean()),
            "gain_pct": float((fl.mean() - sm.mean()) / max(fl.mean(), 1e-9) * 100),
            "pearson_r": float(np.corrcoef(pr, tr)[0, 1]) if pr.std() > 1e-12 else 0.0,
        }
    return {
        "MAE": float(np.mean(per_mat)),
        "MAE_micro": float(cat(abs_err).mean()),
        "shapeMAE": float(cat(shape_err).mean()),
        "nbrMAE": float(cat(nbr_err).mean()),
        "dispR": float(cat(dp_all).std() / max(cat(dy_all).std(), 1e-9)),
        "shape_pearson_r": float(np.corrcoef(cat(dp_all), cat(dy_all))[0, 1])
        if cat(dp_all).std() > 1e-12 else 0.0,
        "rankViol": float(cat(viol).mean()),
        "logGapMAE": float(cat(gap_err).mean()),
        "n_materials": len(recs),
        "by_rank": by_rank,
        "by_convention": {
            k: {"shapeMAE": float(cat(v["shape"]).mean()),
                "flat_line": float(cat(v["flat"]).mean()),
                "gain_pct": float((cat(v["flat"]).mean() - cat(v["shape"]).mean())
                                  / max(cat(v["flat"]).mean(), 1e-9) * 100),
                "n_materials": v["n"]}
            for k, v in sorted(by_conv.items())},
    }
