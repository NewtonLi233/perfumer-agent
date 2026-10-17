"""Band-structure inference for Perfumer-band model v1.0 and compatible releases.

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

import hashlib
import importlib
import importlib.util
import json
import os
import sys
from pathlib import Path

import numpy as np
import torch

ROOT = Path(__file__).resolve().parents[3]
BAND8 = Path(os.environ.get("PERFUMER_BAND8_ROOT", ROOT / "band8-prediction")).resolve()
sys.path.insert(0, str(BAND8))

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
    _module = importlib.import_module(_pre)
    _origins = ([Path(_module.__file__)] if _module.__file__ else
                [Path(path) for path in _module.__path__])
    if not _origins or not all(path.resolve().is_relative_to(BAND8) for path in _origins):
        raise ImportError(f"Wrong training module {_pre}: {_module.__file__}; expected {BAND8}")

_BP = Path(os.environ.get("PERFUMER_BAND_PACKAGE_ROOT", ROOT / "band_package")).resolve()
_spec = importlib.util.spec_from_file_location("bp_predict", _BP / "predict.py")
bp_predict = importlib.util.module_from_spec(_spec)
spec_loaded = _spec.loader.exec_module(bp_predict)
# predict.py's exec put band_package at sys.path[0]; push BAND8 back to the front so
# `from exp.band3.models import build_model` resolves to the TRAINING repo's copy
# (the only one with the split_point head).
sys.path.insert(0, str(BAND8))

from exp.band3.models import build_model  # noqa: E402
from exp.band3.evaluate import predict_material, Normaliser  # noqa: E402
from exp.band3.preprocess import BAND_IDS, FERMI_BAND_IDS  # noqa: E402
from exp.band3.features import CATEGORICAL_ORDER  # noqa: E402

_BRANDED_CHECKPOINT = ROOT / 'models' / 'Perfumer-band-model.pt'
_LEGACY_CHECKPOINT = ROOT / 'models' / 'pooled_point_lr1e4_final.pt'
CKPT = Path(os.environ.get('PERFUMER_BAND_CHECKPOINT',
    _BRANDED_CHECKPOINT if _BRANDED_CHECKPOINT.exists() or not _LEGACY_CHECKPOINT.exists() else _LEGACY_CHECKPOINT)).resolve()
MACE_MODEL = Path(os.environ.get("PERFUMER_BAND_FEATURE_MODEL",
    os.environ.get("PERFUMER_MACE_MODEL", _BP / "models" / "mace_model.model"))).resolve()
MACE_NORM = Path(os.environ.get("PERFUMER_MACE_NORM", _BP / "models" / "mace_norm.npz")).resolve()
from band_identity import release_identity
MODEL_RELEASE = release_identity()
EXPECTED_CHECKPOINT_SHA256 = MODEL_RELEASE['checkpoint_sha256']
EXPECTED_MACE_SHA256 = "b25e6621e140d565a4796421209ad045259de06bdb5d37009e380064d8091e95"
EXPECTED_MACE_NORM_SHA256 = "fcbf2e1d88b33929c48382627a420905b2bf57ee0fa084b0bd473769539a66fc"
MODEL_VERSION = MODEL_RELEASE['label']
FEATURE_VERSION = "perfumer-descriptor256-canonical-periodic-v2"

_auto = bp_predict.auto_kpath
build_record = bp_predict.build_record

_MODEL_CACHE = None
_MODEL_CACHE_KEY = None


def sha256_file(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(8 * 1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def verified_asset(path, expected_sha256, name):
    path = Path(path).resolve()
    if not path.is_file():
        raise FileNotFoundError(f"{name} is missing: {path}; no fallback model is allowed")
    digest = sha256_file(path)
    if digest != expected_sha256:
        raise ValueError(f"{name} SHA256 mismatch at {path}: expected {expected_sha256}, got {digest}")
    return {"path": str(path), "sha256": digest, "size_bytes": path.stat().st_size}


def load_model(device="cpu"):
    """Strictly load the selected, verified release; never substitute other weights."""
    global _MODEL_CACHE, _MODEL_CACHE_KEY
    checkpoint = verified_asset(CKPT, EXPECTED_CHECKPOINT_SHA256, "Band checkpoint")
    mace = verified_asset(MACE_MODEL, EXPECTED_MACE_SHA256, "Perfumer Band descriptor model")
    mace_norm = verified_asset(MACE_NORM, EXPECTED_MACE_NORM_SHA256, "Perfumer Band descriptor normalisation")
    device = torch.device(device)
    source_paths = {"feature_builder": _BP / "predict.py", "periodic_geometry": _BP / "periodic_geometry.py",
        **{name: BAND8 / name for name in ("exp/band2/features.py", "exp/band3/models.py",
           "exp/band3/data.py", "exp/band3/evaluate.py", "exp/band3/features.py", "exp/band3/preprocess.py")}}
    source_hashes = {name: sha256_file(path) for name, path in source_paths.items()}
    feature_hash = hashlib.sha256(json.dumps(source_hashes, sort_keys=True).encode()).hexdigest()
    cache_key = (checkpoint["path"], checkpoint["sha256"], str(device), feature_hash,
                 mace["path"], mace["sha256"], mace_norm["path"], mace_norm["sha256"])
    if _MODEL_CACHE is not None and _MODEL_CACHE_KEY == cache_key:
        return _MODEL_CACHE
    state = torch.load(CKPT, map_location="cpu", weights_only=True)
    a = state["args"]
    head = a["head_name"]
    w = state["model"].get("encoder.mace_proj.0.weight")
    mace_dim = int(w.shape[1]) if w is not None else 0
    use_symm = any(k.startswith("encoder.sg_emb") for k in state["model"])
    if (head, a["width"], a["n_layer"], float(a["cutoff"]), mace_dim, use_symm) != (
            "split_point", 1024, 8, 6.0, 256, True):
        raise ValueError("The selected Perfumer-band model has an incompatible architecture")
    if any(key.startswith("code.") for key in state["model"]):
        raise ValueError("Material-ID lookup weights are not allowed in the production model")
    model = build_model(head, a["width"], a["n_layer"], a["cutoff"], "full",
                        n_material=0, mace_dim=mace_dim, use_symm=use_symm, k_chunk=32).float()
    model.load_state_dict(state["model"], strict=True)
    if any(not torch.isfinite(parameter).all() for parameter in model.parameters()):
        raise ValueError('Band checkpoint contains non-finite model weights')
    model = model.to(device).eval()
    norm = Normaliser(**state["norm"])
    if not np.isfinite([norm.mu, norm.sigma]).all() or norm.sigma <= 0:
        raise ValueError("Checkpoint energy normalisation must be finite with positive sigma")
    # Return metadata without retaining a second full set of checkpoint tensors.
    metadata = {key: value for key, value in state.items() if key != "model"}
    metadata.update(mace_dim=mace_dim, use_symm=use_symm)
    metadata["provenance"] = {"model_version": MODEL_VERSION, "checkpoint": checkpoint,
        "model_release_version": MODEL_RELEASE['version'], "model_compatibility": MODEL_RELEASE['compatibility'],
        "weight_branch": "model", "strict_load": True,
        "architecture": {"head": head, "width": a["width"], "n_layer": a["n_layer"],
            "cutoff_A": float(a["cutoff"]), "descriptor_dim": mace_dim, "use_symm": use_symm,
            "n_material": 0, "parameter_count": sum(p.numel() for p in model.parameters())},
        "energy_normalisation": dict(state["norm"]), "inference_device": str(device),
        "dtype": "float32", "encoder_k_chunk": 32,
        "feature_version": FEATURE_VERSION, "feature_code_sha256": feature_hash,
        "geometry_protocol": bp_predict.geometry_protocol(),
        "feature_sources_sha256": source_hashes, "training_code_root": str(BAND8),
        "feature_package_root": str(_BP), "descriptor_model": mace, "descriptor_normalisation": mace_norm,
        "descriptor_device": "cpu", "torch_version": torch.__version__}
    _MODEL_CACHE_KEY = cache_key
    _MODEL_CACHE = (model, norm, metadata)
    return _MODEL_CACHE


def convention_token(convention: str) -> int:
    return {"vb": 1, "fermi": 2}[convention]


def predict_bands(structure: dict, convention: str = "vb", n_kpoints: int = 60,
                  kpath_frac: list | None = None, n_spin: int = 1,
                  device: str = "cpu", smooth: bool = False, library_input: dict | None = None) -> dict:
    """structure: {'lattice': 3x3, 'sites': [{'element','frac'}...]}. Returns a
    JSON-ready dict with unchanged sampled predictions and derived analysis.

    ``smooth`` is retained only as a request to the frontend to draw interpolated
    connecting curves. It must never filter, resample or modify model outputs.
    """
    if convention not in {"vb", "fermi"}:
        raise ValueError("convention must be 'vb' or 'fermi'")
    if n_spin not in {1, 2}:
        raise ValueError("n_spin must be 1 or 2; the production worker supports one channel")
    if library_input is not None:
        from library_band_input import parse_input, build_record as build_library_record
        archived = parse_input(library_input)
        structure, convention, n_spin = archived['structure'], archived['convention'], archived['n_spin']
    model, norm, state = load_model(device)
    lattice = np.asarray(structure["lattice"], np.float64)
    species = [s["element"] for s in structure["sites"]]
    frac = np.asarray([s["frac"] for s in structure["sites"]], np.float64)

    labels: dict[str, list[int]] = {}
    path_axis = None
    path_breaks = None
    if library_input is not None:
        kpath_frac = archived['original_kfrac']
        path_breaks = np.flatnonzero(archived['breaks']).tolist()
        increments = np.linalg.norm(np.diff(archived['original_kcart'], axis=0), axis=1)
        increments[archived['breaks'][1:]] = 0
        path_axis = np.concatenate([[0.], np.cumsum(increments)]).tolist()
    elif kpath_frac is None:
        kpath_frac, labels, path_axis, path_breaks = auto_kpath_labelled(lattice, n_kpoints, structure.get("pbc", [True, True, True]))
    karr = np.asarray(kpath_frac, np.float64)
    if karr.ndim != 2 or karr.shape[1] != 3 or not len(karr) or not np.isfinite(karr).all():
        raise ValueError("kpath_frac must contain finite fractional reciprocal coordinates with shape (K, 3)")

    if library_input is not None:
        rec, archived = build_library_record(library_input, sys.modules[__name__], state)
    else:
        rec = build_record(lattice, species, frac, karr,
                           n_spin=n_spin, use_mace=bool(mace_dim_of(state)),
                           use_symm=use_symm_of(state),
                           mace_model=MACE_MODEL, mace_norm=MACE_NORM,
                           cutoff=float(state["args"]["cutoff"]))
    # set the band_convention token for this query
    rec.set_tokens[CATEGORICAL_ORDER.index("band_convention")] = convention_token(convention)

    pred = predict_material(model, rec, norm, torch.device(device))  # (S, K, 12) eV
    if pred.shape != (n_spin, len(karr), 12) or not np.isfinite(pred).all():
        raise ValueError("Band model returned invalid shape or non-finite predictions")

    # cumulative |dk| for the plotting x-axis (segment breaks preserved)
    reciprocal = 2 * np.pi * np.linalg.inv(lattice).T
    dk = np.linalg.norm(np.diff(karr, axis=0) @ reciprocal, axis=1)
    x = path_axis if path_axis is not None else np.concatenate([[0.0], np.cumsum(dk)]).tolist()
    analysis = analyse_bands(pred, convention)

    breaks = path_breaks if path_breaks is not None else _segment_breaks(karr)

    from ase import Atoms
    from structures import fingerprint
    result = {
        "model_version": state.get("provenance", {}).get("model_version"),
        "model_provenance": state.get("provenance", {}),
        "structure_fingerprint": fingerprint(structure),
        "band_axis_semantics": "energy_rank_at_each_k",
        "calculation_parameters": {"convention": convention, "n_spin": n_spin,
            "n_kpoints_requested": n_kpoints, "n_kpoints_actual": len(karr),
            "kpath_source": "ASE automatic" if path_axis is not None else "explicit fractional k-points",
            "cutoff_A": float(state["args"]["cutoff"]), "symprec_A": 0.001,
            "condition_protocol": "structure_only_unknown_DFT_conditions",
            "known_categorical_conditions": {"band_convention": convention,
                "spin_representation": "scalar" if n_spin == 1 else "collinear"},
            "unknown_categorical_conditions": [name for name in CATEGORICAL_ORDER
                if name not in {"band_convention", "spin_representation"}],
            "numeric_DFT_conditions": "all unknown", "feature_device": "cpu",
            "geometry_protocol": bp_predict.geometry_protocol(),
            "site_Hubbard_U": "zero placeholder; hubbard_enabled remains unknown",
            "inference_device": str(device), "explicit_SOC": False,
            "production_support": "one scalar channel; no magnetic ground-state search or SOC"},
        "convention": convention,
        "input_structure": {"lattice": lattice.tolist(), "pbc": structure.get("pbc", [True, True, True]),
                            "sites": [{"element": s, "frac": f} for s, f in
                                      zip(species, frac.tolist())],
                            "formula": Atoms(species).get_chemical_formula()},
        "band_ids": list(FERMI_BAND_IDS if convention == 'fermi' else BAND_IDS),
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
        **({'analysis_by_spin': analysis['spin_channels'], 'channel_ids': ['up', 'down']} if n_spin == 2 else {}),
        "analysis_source": "raw model predictions at the original sampled k-points",
        "note": "12 bands are energy RANKS at each k (VB0 rank 5 / CB0 rank 6 under the "
                "vb convention; E_F-centred ranks under fermi). Energies in eV on the "
                "model's own reference scale.",
    }
    if library_input is not None:
        from exp.band3.features import NUMERIC_FIELDS
        parameters = result['calculation_parameters']
        parameters.update(n_kpoints_requested=None, kpath_source='material library original full path',
            condition_protocol='archived_input_only_known_conditions',
            known_categorical_conditions={name: int(value) for name, value in zip(CATEGORICAL_ORDER, rec.set_tokens) if value},
            unknown_categorical_conditions=[name for name, value in zip(CATEGORICAL_ORDER, rec.set_tokens) if not value],
            numeric_DFT_conditions={name: {'value': float(value), 'known': bool(known)}
                for name, value, known in zip(NUMERIC_FIELDS, rec.set_values, rec.set_known)},
            numeric_condition_encoding='training-scaled values with separate known flags',
            site_Hubbard_U='original per-site archived input; known flags retained',
            input_engine='Materials Project / VASP; not a QE input deck',
            preserved_input_fields=['structure', 'physical_conditions', 'k_geometry', 'band_request', 'target_kind'],
            feature_protocol='canonical periodic geometry v2; archived conditions and full path; no target values or material-ID lookup',
            production_support='archived scalar or collinear channels; no magnetic ground-state search or SOC')
        result['model_provenance'] = {**result['model_provenance'],
            'feature_version': 'perfumer-descriptor256-library-canonical-periodic-v2',
            'library_feature_source_sha256': sha256_file(Path(__file__).with_name('library_band_input.py'))}
        result['library_model_input'] = library_input
    return result


def mace_dim_of(state):
    if "mace_dim" in state:
        return state["mace_dim"]
    w = state["model"].get("encoder.mace_proj.0.weight")
    return int(w.shape[1]) if w is not None else 0


def use_symm_of(state):
    if "use_symm" in state:
        return state["use_symm"]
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
    if pred.shape[0] > 1:
        channels = [analyse_bands(pred[i:i+1], convention) for i in range(len(pred))]
        # Retain per-channel results and aggregate both channels on the shared reference.
        most = max(range(len(channels)), key=lambda i: max(channels[i]['band_dispersion_ev']))
        out = dict(channels[most])
        out.update(spin_channels=channels, analysis_scope='all collinear channels on the shared energy reference',
            most_dispersive_spin=most, mean_abs_energy_ev=round(float(np.abs(pred).mean()), 3))
        if convention == 'vb':
            vbmax, cbmin = float(pred[:, :, 5].max()), float(pred[:, :, 6].min())
            out.update(vbm_ev=round(vbmax, 4), cbm_ev=round(cbmin, 4),
                band_gap_ev=round(max(0., cbmin-vbmax), 4), is_metallic_by_prediction=bool(cbmin <= vbmax+1e-3))
        else:
            crossing = [{'spin': i, 'rank': rank} for i, channel in enumerate(channels) for rank in channel['bands_crossing_fermi']]
            out.update(spin_rank_channels_crossing_fermi=crossing,
                bands_crossing_fermi=sorted({item['rank'] for item in crossing}),
                n_bands_crossing_fermi=len(crossing), is_metallic_by_prediction=bool(crossing))
        return out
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
        out["energy_reference"] = "model-predicted Fermi zero (0 eV); no post-hoc alignment"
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
