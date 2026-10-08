"""Band-structure inference for the pooled_point (pointwise) model.

Adapted from band_package/predict.py (feature pipeline: MACE descriptors, spglib
symmetry, ASE auto k-path -- reused verbatim), with a loader that rebuilds the
CURRENT training architecture exactly as band_overfit/train.py does:

    build_model(head_name, width, n_layer, cutoff, n_material=0, mace_dim=256,
                use_symm=True)          # head_name = "split_point" (no demean, no code)

Differences vs the old band_model.pt loader:
  * head comes from ckpt args["head_name"] (split_point / split)
  * no MaterialCode table -- the deployable model
  * both band conventions were trained (conv-balance), so the caller picks the
    band_convention token (vb=1 semiconductor / fermi=2 metal)
"""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import numpy as np
import torch

BAND8 = Path(__file__).resolve().parent.parent.parent.parent / "band8-prediction"
if str(BAND8) not in __import__("sys").path:
    __import__("sys").path.insert(0, str(BAND8))

# BAND8 must precede band_package in sys.path: band_infer needs the TRAINING
# repo's exp.band3 (it has the split_point head); band_package ships its own
# older copy without it.

# Pre-import the ENTIRE exp.* tree from BAND8 before bp_predict executes: predict.py
# inserts band_package at sys.path[0] during its own exec, and if any exp.band3.* module
# is first imported at that moment it caches band_package's copy (whose build_model lacks
# the split_point head) for the whole process. Pre-importing pins every exp.* module to
# the training repo's versions.
for _pre in ("exp", "exp.band2", "exp.band2.features", "exp.band3", "exp.band3.data",
             "exp.band3.evaluate", "exp.band3.features", "exp.band3.losses",
             "exp.band3.models", "exp.band3.preprocess"):
    try:
        __import__(_pre)
    except ImportError:
        pass

_BP = Path(__file__).resolve().parent.parent.parent.parent / "band_package"
_spec = importlib.util.spec_from_file_location("bp_predict", _BP / "predict.py")
bp_predict = importlib.util.module_from_spec(_spec)
spec_loaded = _spec.loader.exec_module(bp_predict)
# predict.py's exec put band_package at sys.path[0]; push BAND8 back to the front so
# `from exp.band3.models import build_model` resolves to the TRAINING repo's copy
# (the only one with the split_point head).
__import__("sys").path.insert(0, str(BAND8))

from exp.band3.models import build_model  # noqa: E402
from exp.band3.evaluate import predict_material, Normaliser  # noqa: E402
from exp.band3.preprocess import BAND_IDS  # noqa: E402
from exp.band3.features import CATEGORICAL_ORDER  # noqa: E402

CKPT = Path(__file__).resolve().parent.parent.parent.parent / "band_overfit" / "checkpoints" / "pooled_point.pt"
MACE_MODEL = _BP / "models" / "mace_model.model"
MACE_NORM = _BP / "models" / "mace_norm.npz"

_auto = bp_predict.auto_kpath
build_record = bp_predict.build_record

_MODEL_CACHE = None


def load_model(device="cpu"):
    """Load the pooled_point checkpoint once; rebuild the exact training architecture."""
    global _MODEL_CACHE
    if _MODEL_CACHE is not None:
        return _MODEL_CACHE
    state = torch.load(CKPT, map_location=device, weights_only=False)
    a = state["args"]
    head = a.get("head_name", "split")
    w = state["model"].get("encoder.mace_proj.0.weight")
    mace_dim = int(w.shape[1]) if w is not None else 0
    use_symm = any(k.startswith("encoder.sg_emb") for k in state["model"])
    model = build_model(head, a["width"], a["n_layer"], a["cutoff"], "full",
                        n_material=0, mace_dim=mace_dim, use_symm=use_symm).to(device)
    model.load_state_dict(state["model"])          # strict: exact architecture match
    model.eval()
    norm = Normaliser(**state["norm"])
    _MODEL_CACHE = (model, norm, state)
    return _MODEL_CACHE


def convention_token(convention: str) -> int:
    return {"vb": 1, "fermi": 2}[convention]


def predict_bands(structure: dict, convention: str = "vb", n_kpoints: int = 60,
                  kpath_frac: list | None = None, n_spin: int = 1,
                  device: str = "cpu", smooth: bool = False) -> dict:
    """structure: {'lattice': 3x3, 'sites': [{'element','frac'}...]}. Returns a
    JSON-ready dict with unchanged sampled predictions and derived analysis.

    ``smooth`` is retained only as a request to the frontend to draw interpolated
    connecting curves. It must never filter, resample or modify model outputs.
    """
    model, norm, state = load_model(device)
    lattice = np.asarray(structure["lattice"], np.float64)
    species = [s["element"] for s in structure["sites"]]
    frac = np.asarray([s["frac"] for s in structure["sites"]], np.float64)

    labels: dict[str, list[int]] = {}
    path_axis = None
    path_breaks = None
    if kpath_frac is None:
        kpath_frac, labels, path_axis, path_breaks = auto_kpath_labelled(lattice, n_kpoints, structure.get("pbc", [True, True, True]))

    rec = build_record(lattice, species, frac, np.asarray(kpath_frac, np.float64),
                       n_spin=n_spin, use_mace=bool(mace_dim_of(state)),
                       use_symm=use_symm_of(state),
                       mace_model=MACE_MODEL, mace_norm=MACE_NORM)
    # set the band_convention token for this query
    rec.set_tokens[CATEGORICAL_ORDER.index("band_convention")] = convention_token(convention)

    pred = predict_material(model, rec, norm, torch.device(device))  # (S, K, 12) eV

    # cumulative |dk| for the plotting x-axis (segment breaks preserved)
    karr = np.asarray(kpath_frac, np.float64)
    reciprocal = 2 * np.pi * np.linalg.inv(lattice).T
    dk = np.linalg.norm(np.diff(karr, axis=0) @ reciprocal, axis=1)
    x = path_axis if path_axis is not None else np.concatenate([[0.0], np.cumsum(dk)]).tolist()
    analysis = analyse_bands(pred, convention)

    breaks = path_breaks if path_breaks is not None else _segment_breaks(karr)

    from ase import Atoms
    return {
        "convention": convention,
        "input_structure": {"lattice": lattice.tolist(), "pbc": structure.get("pbc", [True, True, True]),
                            "sites": [{"element": s, "frac": f} for s, f in
                                      zip(species, np.round(frac, 6).tolist())],
                            "formula": Atoms(species).get_chemical_formula()},
        "band_ids": list(BAND_IDS),
        "n_spin": int(pred.shape[0]),
        "kpoints_frac": karr.tolist(),
        "kpath_x": x,
        "kpath_x_unit": "1/Angstrom",
        "segment_breaks": breaks,
        "highsym_labels": labels,
        # Preserve every sampled value, including its original floating-point
        # precision. Any intermediate curve belongs only to browser rendering.
        "eigenvalues_ev": pred.tolist(),
        **({"raw_eigenvalues_ev": pred.tolist()} if smooth else {}),
        "smoothed": False,
        "display_smoothing": {"requested": bool(smooth), "applied": False,
            "method": "none", "requested_renderer": "frontend_interpolation",
            "sample_values_unchanged": True, "max_change_ev": 0.0,
            "scope": "connect existing samples only; no resampling or new predictions"},
        "analysis": analysis,
        "analysis_source": "raw model predictions at the original sampled k-points",
        "note": "12 bands are energy RANKS at each k (VB0 rank 5 / CB0 rank 6 under the "
                "vb convention; E_F-centred ranks under fermi). Energies in eV on the "
                "model's own reference scale.",
    }


def mace_dim_of(state):
    w = state["model"].get("encoder.mace_proj.0.weight")
    return int(w.shape[1]) if w is not None else 0


def use_symm_of(state):
    return any(k.startswith("encoder.sg_emb") for k in state["model"])


def _segment_breaks(karr: np.ndarray) -> list[int]:
    """Indices where consecutive k-points coincide (high-symmetry junction duplicates)."""
    breaks = []
    for i in range(1, len(karr)):
        if np.allclose(karr[i], karr[i - 1], atol=1e-6):
            breaks.append(i)
    return breaks



def auto_kpath_labelled(lattice: np.ndarray, npoints: int = 60, pbc=(True, True, True)):
    """ASE standard high-symmetry path + per-point labels where available."""
    from ase.cell import Cell
    bp = Cell(np.asarray(lattice, np.float64)).bandpath(npoints=npoints, pbc=pbc)
    kpts = np.asarray(bp.kpts, np.float64)
    labels: dict[str, list[int]] = {}
    try:
        # get_linear_kpoint_axis returns the ordered path labels (a LIST, not a
        # dict) + their x positions; special_points has name -> fractional k.
        _x_axis, _X_special, order = bp.get_linear_kpoint_axis()
        for name in dict.fromkeys(order):
            kv = np.asarray(bp.special_points[name], np.float64)
            d = np.linalg.norm(kpts - kv[None, :], axis=1)
            indices = np.where(d < 1e-6)[0].tolist()
            if indices:
                labels[name] = indices
    except Exception:                                          # noqa: BLE001
        pass
    x_axis, _, _ = bp.get_linear_kpoint_axis()
    breaks = (np.where(np.diff(x_axis) < 1e-10)[0] + 1).tolist()
    return kpts, labels, x_axis.tolist(), breaks


def analyse_bands(pred: np.ndarray, convention: str) -> dict:
    """Derived numbers the agent (or the demo mode) can quote directly."""
    out: dict = {}
    if pred.shape[0] > 1:                                      # collinear: spin-up only
        pred = pred[:1]
    e = pred[0]                                                # (K, 12)
    if convention == "vb":
        vbmax = float(e[:, 5].max())
        cbmin = float(e[:, 6].min())
        out["band_gap_ev"] = round(max(0.0, cbmin - vbmax), 4)
        out["vbm_ev"] = round(vbmax, 4)
        out["cbm_ev"] = round(cbmin, 4)
        out["is_metallic_by_prediction"] = bool(cbmin <= vbmax + 1e-3)
        out["energy_reference"] = "model scale (VB0/CB0 from rank 5/6)"
    else:
        e_f = 0.0
        crossing = [int(b) for b in range(12)
                    if (e[:, b].min() <= e_f <= e[:, b].max())]
        out["bands_crossing_fermi"] = crossing
        out["n_bands_crossing_fermi"] = len(crossing)
        out["is_metallic_by_prediction"] = len(crossing) > 0
    disp = e.max(axis=0) - e.min(axis=0)
    out["band_dispersion_ev"] = [round(float(v), 3) for v in disp]
    out["most_dispersive_band"] = int(disp.argmax())
    out["mean_abs_energy_ev"] = round(float(np.abs(e).mean()), 3)
    return out
