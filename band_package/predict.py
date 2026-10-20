"""Standalone band-structure inference: crystal structure + k-path -> predicted bands.

Self-contained. Everything this script needs (model code, checkpoint, MACE potential) lives
under this folder; it does not read anything from the training repository it was cut from.

Two things a checkpoint from this project needs beyond the structure itself, both computed
here on the fly for a NEW material (never read from a cache built for the training set):

  * MACE descriptors  -- per-atom invariants from a small pretrained potential
                          (`models/mace_model.model`), standardised with the mu/sd the
                          checkpoint was trained against (`models/mace_norm.npz`).
  * symmetry features -- space group + per-k little-group order, from spglib. Purely a
                          function of the structure and the chosen k-points.

Physical-condition metadata the training set carried (SCF tolerance, smearing, Hubbard U,
...) is NOT required: every one of those fields is legal to leave as "unknown" (the model was
trained on plenty of unknown-flagged records), so a bare structure is enough.

Usage:
    python predict.py --structure examples/silicon.json --kpath examples/silicon_kpath.json \\
        --out prediction.json

    python predict.py --structure examples/silicon.json --auto-kpath 60 --out prediction.json

    python predict.py --help
"""
from __future__ import annotations

import argparse
import json
import sys
import warnings
import os
from pathlib import Path

import numpy as np
import torch

PKG_ROOT = Path(__file__).resolve().parent
if str(PKG_ROOT) not in sys.path:
    sys.path.insert(0, str(PKG_ROOT))
AGENT_PYTHON = PKG_ROOT.parent / 'agent' / 'perfumer' / 'python'
if str(AGENT_PYTHON) not in sys.path:
    sys.path.append(str(AGENT_PYTHON))
from model_assets import torch_load_asset, mace_calculator, open_verified_asset
from bounded_geometry import check_cancelled

DESCRIPTOR_SHA256 = 'b25e6621e140d565a4796421209ad045259de06bdb5d37009e380064d8091e95'
NORM_SHA256 = 'fcbf2e1d88b33929c48382627a420905b2bf57ee0fa084b0bd473769539a66fc'

from periodic_geometry import canonical_periodic_geometry, geometry_protocol

from exp.band2.features import periodic_graph
from exp.band3.data import MaterialRecord
from exp.band3.evaluate import Normaliser, predict_material
from exp.band3.features import (CATEGORICAL_ORDER, ELEM_INDEX, N_CATEGORICAL, N_NUMERIC,
                                atom_scalars, element_indices)
from exp.band3.models import build_model
from exp.band3.preprocess import BAND_IDS, CRYSTAL_INDEX, N_BAND

DEFAULT_CKPT = PKG_ROOT / "models" / "band_model.pt"
DEFAULT_MACE_MODEL = PKG_ROOT / "models" / "mace_model.model"
DEFAULT_MACE_NORM = PKG_ROOT / "models" / "mace_norm.npz"


# --------------------------------------------------------------------------- checkpoint

def load_checkpoint(path, device, expected_sha256=None):
    """Rebuild the exact architecture a checkpoint was trained with, from the checkpoint
    itself -- mirrors exp/band3/infer.py::load_checkpoint in the source repo, so a model
    saved by that codebase loads identically here."""
    if expected_sha256 is None:
        raise ValueError('The standalone loader requires an independently verified checkpoint SHA256.')
    state = torch_load_asset(path, expected_sha256, map_location=device, weights_only=True)
    a = state["args"]
    w = state["model"].get("encoder.mace_proj.0.weight")
    mace_dim = int(w.shape[1]) if w is not None else 0
    n_orb = a.get("n_orb", 16)
    eig_rank = a.get("eig_rank", 4)
    sp = state["model"].get("head.spread")
    if sp is not None:
        n_orb = int(sp.shape[0])
        es = state["model"].get("head.edge_strength.2.bias")
        if es is not None:
            eig_rank = max(1, int(es.shape[0]) // 2)
    use_symm = any(k.startswith("encoder.sg_emb") for k in state["model"])
    n_cat = len([k for k in state["model"]
                 if k.startswith("encoder.conditions.emb.") and k.endswith(".weight")])
    edge_dir = a.get("edge_dir", "cart")
    gw = state["model"].get("encoder.layers.0.gate.0.weight")
    if gw is not None and int(gw.shape[1]) == 32 and edge_dir != "none":
        edge_dir = "none"
    model = build_model(a["head"], a["width"], a["n_layer"], a["cutoff"],
                        a["ablation"], mace_dim=mace_dim, n_orb=n_orb,
                        eig_rank=eig_rank, edge_dir=edge_dir,
                        n_categorical=n_cat or N_CATEGORICAL,
                        use_symm=use_symm).to(device)
    sd = state["model"]
    ew = sd.get("encoder.elem.weight")
    if ew is not None:
        cur = model.encoder.elem.weight
        if ew.shape[0] < cur.shape[0]:
            grown = cur.detach().clone()
            grown[:ew.shape[0]] = ew
            sd = dict(sd)
            sd["encoder.elem.weight"] = grown
        elif ew.shape[0] > cur.shape[0]:
            raise ValueError(
                f"checkpoint has {ew.shape[0]} element rows but the current table has "
                f"{cur.shape[0]}")
    model.load_state_dict(sd)
    model.eval()
    norm = Normaliser(**state["norm"])
    metadata = {key: state[key] for key in ('args', 'norm', 'step', 'epoch', 'n_train_materials', 'val') if key in state}
    metadata["mace_dim"] = mace_dim
    metadata["use_symm"] = use_symm
    return model, norm, metadata


# --------------------------------------------------------------------------- feature prep

_mace_calc = None


def _mace_descriptors(species: list[str], frac: np.ndarray, lattice: np.ndarray,
                      model_path: Path) -> np.ndarray:
    global _mace_calc
    if _mace_calc is None:
        warnings.filterwarnings("ignore")
        from ase import Atoms as _Atoms      # noqa: F401  (imported for the calculator only)
        _mace_calc = mace_calculator(model_path, DESCRIPTOR_SHA256, device="cpu", default_dtype="float64")
    from ase import Atoms
    atoms = Atoms(symbols=species, scaled_positions=frac, cell=lattice, pbc=True)
    check_cancelled()
    d = np.asarray(_mace_calc.get_descriptors(atoms), np.float32)
    if not np.isfinite(d).all():
        raise ValueError("Perfumer Band descriptor model produced a non-finite descriptor for this structure")
    return d


def _symmetry(lattice: np.ndarray, frac: np.ndarray, species: list[str],
             kfrac: np.ndarray, symprec: float = 1e-3) -> tuple[int, np.ndarray]:
    import spglib
    uniq = {s: n for n, s in enumerate(sorted(set(species)))}
    cell = (lattice, frac, [uniq[s] for s in species])
    try:
        ds = spglib.get_symmetry_dataset(cell, symprec=symprec)
    except Exception:                                              # noqa: BLE001
        ds = None
    if ds is None:
        return 0, np.ones(len(kfrac), np.int64)
    rotations = np.asarray(ds.rotations, np.int64)
    orders = np.empty(len(kfrac), np.int64)
    for i, k in enumerate(kfrac):
        d = np.einsum("j,rjl->rl", k, rotations) - k
        orders[i] = int(np.all(np.abs(d - np.round(d)) < 1e-4, axis=-1).sum())
    return int(ds.number), orders


def build_record(lattice, species: list[str], frac, kpoints_frac, *,
                 n_spin: int = 1, u_by_site=None, crystal_system: str | None = None,
                 use_mace: bool = True, use_symm: bool = True,
                 mace_model: Path = DEFAULT_MACE_MODEL, mace_norm: Path = DEFAULT_MACE_NORM,
                 cutoff: float = 6.0, symprec: float = 1e-3) -> MaterialRecord:
    """Raw structure + a chosen k-path -> the MaterialRecord the model consumes.

    `lattice` (3,3) Angstrom row vectors. `frac` (N,3) fractional coordinates. `species` list
    of N element symbols. `kpoints_frac` (K,3) fractional reciprocal-lattice coordinates --
    exactly the k-path you want predictions at, in order; no interpolation happens here, the
    model runs on this path as given.

    Physical-condition metadata (SCF tolerance, Hubbard, smearing, ...) is left fully
    "unknown" -- legal input, see the module docstring.
    """
    lattice = np.asarray(lattice, np.float64)
    frac = np.asarray(frac, np.float64)
    n_atom = len(species)
    if frac.shape != (n_atom, 3):
        raise ValueError(f"frac shape {frac.shape} != ({n_atom}, 3)")
    for e in species:
        if e not in ELEM_INDEX:
            raise ValueError(f"element {e!r} outside the model's element table")
    kfrac = np.asarray(kpoints_frac, np.float64)
    K = kfrac.shape[0]
    if kfrac.shape[1:] != (3,):
        raise ValueError(f"kpoints_frac shape {kfrac.shape} != (K, 3)")
    if lattice.shape != (3, 3) or not np.isfinite(lattice).all() or abs(np.linalg.det(lattice)) < 1e-9:
        raise ValueError("lattice must be finite and nonsingular")
    recip = 2 * np.pi * np.linalg.inv(lattice).T
    kcart = kfrac @ recip

    u_by_site = (np.zeros(n_atom) if u_by_site is None
                else np.asarray(u_by_site, np.float64))
    species, frac, u_by_site, _ = canonical_periodic_geometry(species, frac, u_by_site)

    src, dst, shift, vec = periodic_graph(lattice, frac, cutoff=cutoff, max_neigh=32)

    set_values = np.zeros(N_NUMERIC, np.float32)
    set_known = np.zeros(N_NUMERIC, np.float32)
    set_tokens = np.zeros(N_CATEGORICAL, np.int64)
    if crystal_system is not None:
        set_tokens[CATEGORICAL_ORDER.index("crystal_system")] = CRYSTAL_INDEX.get(
            crystal_system, 0)
    set_tokens[CATEGORICAL_ORDER.index("spin_representation")] = 1 if n_spin == 1 else 2
    # This checkpoint's training pool is single-convention ("vb", shared_vbm_zero
    # semiconductors); token 1 is the only value it was ever trained against.
    set_tokens[CATEGORICAL_ORDER.index("band_convention")] = 1

    atom_mace = None
    if use_mace:
        d = _mace_descriptors(species, frac, lattice, mace_model)
        with open_verified_asset(mace_norm, NORM_SHA256) as stream, np.load(stream, allow_pickle=False) as z:
            atom_mace = ((d - z["mu"]) / z["sd"]).astype(np.float32)

    sg, k_little = 0, np.ones(K, np.int64)
    if use_symm:
        sg, k_little = _symmetry(lattice, frac, species, kfrac, symprec)

    return MaterialRecord(
        material_id="query", formula="".join(sorted(set(species))), split="query",
        lattice=lattice.astype(np.float32), frac=frac.astype(np.float32),
        atom_z=element_indices(species),
        atom_scalar=atom_scalars(species, u_by_site, lattice, frac),
        edge_src=src, edge_dst=dst,
        edge_shift=shift.astype(np.float32), edge_vec=vec.astype(np.float32),
        kfrac=kfrac.astype(np.float32), kcart=kcart.astype(np.float32),
        recip=recip.astype(np.float32),
        segments=np.array([[0, K - 1]], np.int64),
        neighbor_edges=(np.stack([np.arange(K - 1), np.arange(1, K)], axis=1).astype(np.int64)
                       if K > 1 else np.zeros((0, 2), np.int64)),
        set_values=set_values, set_known=set_known, set_tokens=set_tokens,
        n_spin=n_spin, atom_mace=atom_mace, sg=sg, k_little=k_little,
        y_eigenvalues_ev=np.zeros((n_spin, K, N_BAND), np.float32),
        y_valid_mask=np.zeros((n_spin, K, N_BAND), bool),
    )


def auto_kpath(lattice: np.ndarray, npoints: int = 60) -> np.ndarray:
    """A standard high-symmetry path for this lattice, via ASE. Fractional k-points."""
    from ase.cell import Cell
    bp = Cell(np.asarray(lattice, np.float64)).bandpath(npoints=npoints)
    return np.asarray(bp.kpts, np.float64)


# --------------------------------------------------------------------------- CLI

def _load_structure(path: str) -> dict:
    d = json.loads(Path(path).read_text())
    if "lattice" not in d or "sites" not in d:
        raise ValueError(f"{path}: expected keys 'lattice' (3x3) and 'sites' "
                         f"([{{'element': .., 'frac': [x,y,z]}}, ...])")
    return d


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--structure", required=True,
                    help="JSON file: {'lattice': [[..],[..],[..]], "
                         "'sites': [{'element': 'Si', 'frac': [x,y,z]}, ...]}")
    ap.add_argument("--kpath", default=None,
                    help="JSON file holding a (K,3) list of fractional k-points. "
                         "Mutually exclusive with --auto-kpath.")
    ap.add_argument("--auto-kpath", type=int, default=0, metavar="N",
                    help="generate a standard N-point high-symmetry path for this lattice "
                         "via ASE instead of reading --kpath.")
    ap.add_argument("--n-spin", type=int, default=1, choices=[1, 2],
                    help="1 = scalar (non-spin-polarised), 2 = collinear (up/down).")
    ap.add_argument("--ckpt", default=str(DEFAULT_CKPT))
    ap.add_argument("--sha256", required=True, help="Trusted plaintext checkpoint SHA256")
    ap.add_argument("--mace-model", default=str(DEFAULT_MACE_MODEL))
    ap.add_argument("--mace-norm", default=str(DEFAULT_MACE_NORM))
    ap.add_argument("--device", default="cpu")
    ap.add_argument("--out", default=None, help="write the prediction JSON here")
    args = ap.parse_args()

    if bool(args.kpath) == bool(args.auto_kpath):
        raise SystemExit("pass exactly one of --kpath or --auto-kpath")

    device = torch.device(args.device if (args.device != "cuda" or torch.cuda.is_available())
                          else "cpu")
    struct = _load_structure(args.structure)
    lattice = np.asarray(struct["lattice"], np.float64)
    species = [s["element"] for s in struct["sites"]]
    frac = np.asarray([s["frac"] for s in struct["sites"]], np.float64)
    u_by_site = np.asarray([s.get("hubbard_u_ev", 0.0) for s in struct["sites"]], np.float64)
    crystal_system = struct.get("crystal_system")

    if args.auto_kpath:
        kpoints_frac = auto_kpath(lattice, args.auto_kpath)
        print(f"auto k-path: {len(kpoints_frac)} points")
    else:
        kpoints_frac = np.asarray(json.loads(Path(args.kpath).read_text()), np.float64)

    from resource_budget import plan_structure
    resource_plan = plan_structure(struct, len(kpoints_frac))
    model, norm, state = load_checkpoint(args.ckpt, device, args.sha256)
    if not hasattr(model.encoder, 'k_chunk'):
        raise ValueError('This standalone architecture cannot enforce the bounded k-chunk inference contract.')
    model.encoder.k_chunk = resource_plan['encoder_k_chunk']
    print(f"loaded verified checkpoint {args.ckpt}")

    rec = build_record(lattice, species, frac, kpoints_frac, n_spin=args.n_spin,
                       u_by_site=u_by_site, crystal_system=crystal_system,
                       use_mace=bool(state["mace_dim"]), use_symm=state["use_symm"],
                       mace_model=Path(args.mace_model), mace_norm=Path(args.mace_norm))

    pred = predict_material(model, rec, norm, device)   # (n_spin, K, 12) eV on model reference
    print(f"predicted {pred.shape[1]} k-points x {pred.shape[2]} bands "
          f"x {pred.shape[0]} spin channel(s)")

    out = {
        "schema_version": "band-package-v1",
        "material": rec.formula,
        "resource_usage_plan": resource_plan,
        "n_spin": args.n_spin,
        "band_ids": list(BAND_IDS),
        "kpoints_fractional": kpoints_frac.tolist(),
        "eigenvalues_ev": pred.tolist(),
        "energy_reference": "model_reference_zero",
        "training_target_reference": "shared_vbm_zero",
        "band_axis_semantics": "predicted_nominal_energy_rank_columns",
        "intended_band_axis_semantics": "energy_rank_at_each_k",
        "note": "Unmodified predicted columns on the model energy reference. Their nominal "
                "rank targets can be violated; no independent occupations or Fermi level are established.",
    }
    from band_analysis import analyse_bands
    out['analysis'] = analyse_bands(pred, 'vb')
    text = json.dumps(out, indent=2)
    if args.out:
        Path(args.out).write_text(text)
        print(f"wrote {args.out}")
    else:
        print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
