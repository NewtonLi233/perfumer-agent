"""JSONL -> per-material npz for the 20260831 band drop, with the legality boundary in the
key names.

Every array carries an `x_` or `y_` prefix and the prefix is load-bearing:

  x_*   an encoder may read it. Structure, pre-calculation physical conditions, k-path.
  y_*   it may not. The eigenvalues and the validity mask.

`data.py` asserts on the prefix before handing anything to a model, so a leak has to get
past a name AND an assertion.

WHY THIS IS A NEW PACKAGE RATHER THAN A FLAG ON exp/band2/preprocess.py. The v4 schema is
not the v3 schema with fields added; three things moved:

  * `common_dft_input` became `physical_conditions`, reorganised into nested groups
    (precision/occupations/spin/hubbard/pseudopotentials/electrostatics) each with a
    parallel `known_mask`.
  * `neighbor_edges` are plain `[i, j]` index pairs into the emitted k list. In v3 they
    were dicts keyed by CANDIDATE index needing a `selected_candidate_indices` remap.
  * The band axis is a fixed 12 (VB-5..VB0, CB0..CB+5) with the occupied/empty boundary
    at rank 5|6 in EVERY record. v3 had B in 54..728 with the window position varying,
    which is what made `target_band_indices_zero_based` a leak. That leak does not exist
    here -- there is no index array, the axis is the same 12 ranks for all materials.

WHAT THE TARGET IS, AND WHAT IT IS NOT. `energy_reference = shared_vbm_zero`: every value
is E_DFT minus ONE path-VBM per record, shared across all k and both spin channels. So the
target stored here is the absolute (VBM-referenced) energy and nothing is demeaned. The
spec forbids per-band demeaning as the target, and it is worth being precise about why the
model still has a dispersion term: `dispersion` is computed in the LOSS as a diagnostic and
auxiliary signal, from a prediction that is always assembled back into an absolute energy.
The npz never stores a demeaned label.

WHAT IS ACTUALLY ALIVE, surveyed over all 333 records, stated rather than hidden:

  live    electron_count                 184 distinct
          scf_energy_tolerance_ev         86 distinct
          hubbard.enabled                196 on / 137 off
          spin.representation            192 collinear / 141 scalar   (also S)
          occupations.width_ev           0.001 (299) / 0.01 (34)
          crystal_system                 7 categories, triclinic 123 .. hexagonal 2

  dead    plane_wave_cutoff_ev 520 everywhere; occupations mode/smearing gaussian;
          dimensionality 3; pbc (T,T,T); noncollinear/spin_orbit False; quantization axis.

  absent  xc_functional, total_charge_e, dispersion_correction, all four electrostatics
          fields, charge_density_cutoff, scf_k_mesh, hubbard.projector -- null in all 333.
          They occupy mask=0 columns so this code runs unchanged on a drop that has them.

  redundant, kept anyway
          hubbard U is a fixed per-element table (Mn 3.9, Fe 5.3, V 3.25, Co 3.32, Ni 6.2,
          W 6.2, Mo 4.38, Cr 3.7, everything else 0.0) and j_ev is always 0.0, so per-atom
          U is a deterministic function of element x enabled. It enters as an inductive
          bias, not as new signal.

  fully dead, dropped
          pseudopotentials.by_site -- type 'paw' and xc_functional 'PBE' on all 12546
          sites, the other three fields null. spin.initial_moments_mu_b -- 1.0 on every
          site of every record, so it is a constant, not a magnetic moment.

Written per material rather than as one dense block because K ranges 50..823 and S is 1 or
2; a padded (333, 2, 823, 12) array would be over half padding.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from collections import Counter
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_SRC = ROOT / "new/band_dataset_20260831.jsonl"
DEFAULT_OUT = ROOT / "data/band3"

SPLITS = ("train", "validation", "test")


class WrongConvention(ValueError):
    """This record uses the other band convention. Skip it, do not count it as a failure."""

BAND_IDS = ("VB-5", "VB-4", "VB-3", "VB-2", "VB-1", "VB0",
            "CB0", "CB+1", "CB+2", "CB+3", "CB+4", "CB+5")
# The 20260903 `dataset3` drop introduced a SECOND band convention in the same file, and it is
# a different physical task rather than a relabelling:
#
#   VB/CB + shared_vbm_zero    semiconductors. Median rank5->rank6 gap +1.735 eV -- there is a
#                              band gap, and the zero is the valence-band maximum.
#   fermi + fermi_zero         metals / near-metals. Median rank5->rank6 gap +0.001 eV -- the
#                              spectrum is continuous through the Fermi level, and the zero is
#                              E_F.
#
# Mixing them would ask one model to predict two differently-referenced quantities whose
# rank axes mean different things, so `--convention` selects one and the manifest records it.
FERMI_BAND_IDS = ("below_fermi_6", "below_fermi_5", "below_fermi_4", "below_fermi_3",
                  "below_fermi_2", "below_fermi_1", "at_or_above_fermi_1",
                  "at_or_above_fermi_2", "at_or_above_fermi_3", "at_or_above_fermi_4",
                  "at_or_above_fermi_5", "at_or_above_fermi_6")
CONVENTIONS = {
    "vb": (BAND_IDS, "shared_vbm_zero"),
    "fermi": (FERMI_BAND_IDS, "fermi_zero"),
}
N_BAND = len(BAND_IDS)
# The VB/CB boundary. Rank 5 is VB0 (highest occupied), rank 6 is CB0 (lowest empty). Under the
# fermi convention the same index is the below/at-or-above boundary, so the rank features are
# unchanged.
VB0_RANK = 5

CRYSTAL_SYSTEMS = ("triclinic", "monoclinic", "orthorhombic", "tetragonal",
                   "trigonal", "hexagonal", "cubic")
CRYSTAL_INDEX = {c: i + 1 for i, c in enumerate(CRYSTAL_SYSTEMS)}   # 0 = unknown


def _site_element(site: dict) -> str:
    sp = site["species"]
    if len(sp) != 1 or abs(float(sp[0].get("occu", 1.0)) - 1.0) > 1e-6:
        raise ValueError(f"partial occupancy is not handled: {sp}")
    return str(sp[0]["element"])


def parse_record(line: str, convention: str = "vb") -> dict:
    """One JSONL line -> a flat dict of npz arrays. Raises on any schema surprise.

    `convention` selects which band-id set and energy reference this record must carry;
    records written under the other convention raise `WrongConvention` so the caller can skip
    them, because a single drop may contain both.
    """
    outer = json.loads(line)
    if list(outer.keys()) != ["instruction", "input", "output"]:
        raise ValueError(f"unexpected outer keys: {list(outer.keys())}")
    xin = json.loads(outer["input"])
    yout = json.loads(outer["output"])

    st, pc, kg, br = (xin["structure"], xin["physical_conditions"],
                      xin["k_geometry"], xin["band_request"])

    if yout["band_axis_semantics"] != "energy_rank_at_each_k":
        raise ValueError(f"unexpected band axis: {yout['band_axis_semantics']}")
    if convention == "both":
        # Pooled mode: accept either convention and RECORD which one this is, so the model
        # can be told. The two are different physical tasks sharing an output shape -- rank 0
        # is "VB-5 relative to the shared VBM" under one and "6 bands below E_F relative to
        # E_F" under the other -- so pooling them without that token would train one output
        # slot on two unrelated quantities. `got` travels into the npz as a categorical
        # condition, exactly like crystal_system.
        got = next((c for c, (ids, _) in CONVENTIONS.items()
                    if tuple(yout["band_ids"]) == ids), None)
        if got is None:
            raise ValueError(f"band_ids match no known convention: {yout['band_ids'][:3]}")
        want_ids, want_ref = CONVENTIONS[got]
    else:
        got = convention
        want_ids, want_ref = CONVENTIONS[convention]
        if tuple(yout["band_ids"]) != want_ids:
            raise WrongConvention(f"band_ids are not the {convention} convention")
    if yout["energy_reference"] != want_ref:
        raise ValueError(f"unexpected energy reference: {yout['energy_reference']}")
    if br["num_valence_bands"] != 6 or br["num_conduction_bands"] != 6:
        raise ValueError("band_request does not ask for 6+6")
    if br["sampling_mode"] != "full_actual_path":
        raise ValueError(f"unexpected sampling mode: {br['sampling_mode']}")

    # ---------------------------------------------------------------- structure
    lattice = np.asarray(st["lattice"]["matrix"], np.float64)
    frac, species = [], []
    for site in st["sites"]:
        species.append(_site_element(site))
        frac.append(site["abc"])
    frac = np.asarray(frac, np.float64)
    n_atom = len(species)

    cs = st["crystal_system"]
    # `code` is a class label, not a magnitude -- it is carried as an index for an
    # embedding and must never be used as a continuous feature. known_mask decides
    # whether index 0 (unknown) is used instead.
    cs_known = bool(cs.get("known_mask", {}).get("category", False))
    cs_index = CRYSTAL_INDEX.get(cs.get("category"), 0) if cs_known else 0

    # ---------------------------------------------------------------- k-points
    kfrac = np.asarray(kg["kpoints_fractional"], np.float64)
    kcart = np.asarray(kg["kpoints_cartesian_inv_angstrom"], np.float64)
    recip = np.asarray(kg["reciprocal_lattice_inv_angstrom"], np.float64)
    K = kfrac.shape[0]
    if kcart.shape != (K, 3):
        raise ValueError(f"kcart {kcart.shape} inconsistent with kfrac {kfrac.shape}")
    # k_cart = k_frac @ B and A @ B.T = 2*pi*I, both asserted rather than assumed --
    # a drop that broke either would silently poison every Bloch phase.
    if np.abs(kfrac @ recip - kcart).max() > 1e-6:
        raise ValueError("k_cart != k_frac @ B")
    if np.abs(lattice @ recip.T - 2 * np.pi * np.eye(3)).max() > 1e-6:
        raise ValueError("A @ B.T != 2*pi*I")

    segments = np.asarray([[s["start_index"], s["end_index"]] for s in kg["segments"]],
                          np.int64)
    brk = np.asarray(kg["path_break_before"], bool)
    if brk.shape != (K,):
        raise ValueError("path_break_before length disagrees with the k list")

    # Every k index must belong to exactly one segment, and a segment must not straddle a
    # break. Both are what makes the neighbour loss safe to compute segment-wise.
    covered = np.zeros(K, np.int64)
    for a, b in segments:
        if not (0 <= a <= b < K):
            raise ValueError(f"segment [{a},{b}] outside the k list of length {K}")
        covered[a:b + 1] += 1
        if brk[a + 1:b + 1].any():
            raise ValueError(f"segment [{a},{b}] straddles a path break")

    # neighbour edges are plain [i, j] pairs in v4. They must be adjacent within one
    # segment; an edge crossing a break would make the dispersion difference meaningless.
    seg_of = np.full(K, -1, np.int64)
    for si, (a, b) in enumerate(segments):
        seg_of[a:b + 1] = si
    edges = []
    for e in kg["neighbor_edges"]:
        i, j = int(e[0]), int(e[1])
        if not (0 <= i < K and 0 <= j < K):
            raise ValueError(f"neighbour edge ({i},{j}) outside the k list")
        if seg_of[i] == -1 or seg_of[i] != seg_of[j]:
            raise ValueError(f"neighbour edge ({i},{j}) crosses a segment boundary")
        edges.append((i, j))
    edges = np.asarray(edges, np.int64) if edges else np.zeros((0, 2), np.int64)

    # ---------------------------------------------------------------- targets
    S = len(yout["channel_ids"])
    target = np.asarray(yout["eigenvalues_ev"], np.float32)
    mask = np.asarray(yout["label_valid_mask"], bool)
    if target.shape != (S, K, N_BAND):
        raise ValueError(f"eigenvalues {target.shape} != ({S},{K},{N_BAND})")
    if mask.shape != target.shape:
        raise ValueError("label_valid_mask shape disagrees with eigenvalues")
    if not np.isfinite(target[mask]).all():
        raise ValueError("non-finite value at a valid label")

    spin_repr = yout["spin_representation"]
    if spin_repr == "collinear" and S != 2:
        raise ValueError(f"collinear record with {S} channels")
    if spin_repr == "scalar" and S != 1:
        raise ValueError(f"scalar record with {S} channels")

    # ---------------------------------------------------------------- conditions
    # Values and their known flags travel together, always. `null + false` (unknown),
    # `0 + true` (known zero) and `false + true` (known off) must not collapse into one
    # class, so the encoder gets (value, known) pairs and never a filled-in default.
    hub = pc["hubbard"]
    hub_terms = hub.get("terms") or []
    u_by_site = np.zeros(n_atom, np.float64)
    for t in hub_terms:
        if float(t.get("j_ev") or 0.0) != 0.0:
            raise ValueError("non-zero Hubbard J is not handled")
        for si in t["site_indices"]:
            u_by_site[si] = float(t.get("u_effective_ev") or 0.0)

    prec, occ, spin = pc["precision"], pc["occupations"], pc["spin"]
    km = pc["known_mask"]

    def _kv(value, known) -> tuple[float, float]:
        """(value, known) with the value forced to 0 whenever it is not known."""
        if not known or value is None:
            return 0.0, 0.0
        return float(value), 1.0

    numeric = [
        _kv(pc.get("electron_count"), km.get("electron_count")),
        _kv(prec.get("scf_energy_tolerance_ev"), km.get("precision", {}).get(
            "scf_energy_tolerance_ev")),
        _kv(prec.get("plane_wave_cutoff_ev"), km.get("precision", {}).get(
            "plane_wave_cutoff_ev")),
        _kv(occ.get("width_ev"), km.get("occupations", {}).get("width_ev")),
        _kv(pc.get("total_charge_e"), km.get("total_charge_e")),
    ]
    set_values = np.asarray([v for v, _ in numeric], np.float64)
    set_known = np.asarray([k for _, k in numeric], np.float64)

    def _tri(value, known) -> int:
        """0 unknown, 1 known-off, 2 known-on. Keeps 'off' distinct from 'unknown'."""
        if not known or value is None:
            return 0
        return 2 if bool(value) else 1

    set_tokens = np.asarray([
        cs_index,
        _tri(hub.get("enabled"), km.get("hubbard", {}).get("enabled")),
        _tri(spin.get("noncollinear"), km.get("spin", {}).get("noncollinear")),
        _tri(spin.get("spin_orbit"), km.get("spin", {}).get("spin_orbit")),
        {"scalar": 1, "collinear": 2, "noncollinear": 3}.get(
            spin.get("representation"), 0),
        {None: 0, "smearing": 1, "fixed": 2, "tetrahedron": 3}.get(occ.get("mode"), 4),
        {None: 0, "gaussian": 1, "fermi": 2, "mp": 3}.get(occ.get("smearing"), 4),
        _tri(pc.get("dispersion_correction") is not None,
             km.get("dispersion_correction")),
        # Which band convention this record's 12 output slots follow. Not a leak: it is a
        # property of the REQUEST (which bands were asked for, relative to which zero), fully
        # determined by `band_ids` in the request contract, and it says nothing about the
        # eigenvalues themselves.
        {"vb": 1, "fermi": 2}[got],
    ], np.int64)

    # A stable identity for the split. NOT given to any model -- composition + lattice +
    # coordinates hashed, so two records of the same material land in the same split.
    ident = json.dumps([sorted(Counter(species).items()),
                        np.round(lattice, 5).tolist(),
                        np.round(np.sort(frac, axis=0), 5).tolist()], sort_keys=True)
    material_id = hashlib.sha1(ident.encode()).hexdigest()[:16]

    return {
        # ------------------------------------------------ x_: an encoder may read these
        "x_lattice": lattice.astype(np.float32),
        "x_frac": frac.astype(np.float32),
        "x_species": np.asarray(species),
        "x_u_by_site": u_by_site.astype(np.float32),
        "x_crystal_system": np.int64(cs_index),
        "x_kfrac": kfrac.astype(np.float32),
        "x_kcart": kcart.astype(np.float32),
        "x_recip": recip.astype(np.float32),
        "x_segments": segments,
        "x_path_break_before": brk,
        "x_neighbor_edges": edges,
        "x_set_values": set_values.astype(np.float32),
        "x_set_known": set_known.astype(np.float32),
        "x_set_tokens": set_tokens,
        "convention": got,
        "x_n_spin": np.int64(S),
        "x_n_atom": np.int64(n_atom),
        "x_n_kpoint": np.int64(K),
        # ------------------------------------------------ y_: targets, never an input
        "y_eigenvalues_ev": target,
        "y_valid_mask": mask,
        # ------------------------------------------------ bookkeeping, never a feature
        "material_id": material_id,
        "formula": "".join(f"{e}{n}" for e, n in sorted(Counter(species).items())),
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", nargs="+", default=[str(DEFAULT_SRC)],
                    help="one or more JSONL drops. Multiple drops are pooled and split "
                         "together, which is what you want when a later drop is NOT a "
                         "superset of an earlier one -- 20260903 shares zero materials with "
                         "20260831, so keeping them apart would waste 333 materials rather "
                         "than growing the training set.")
    ap.add_argument("--out", default=str(DEFAULT_OUT))
    ap.add_argument("--convention", default="vb", choices=[*sorted(CONVENTIONS), "both"],
                    help="which band convention to keep. A single drop may contain both: "
                         "20260903 dataset3 has 1602 vb records (semiconductors, "
                         "shared_vbm_zero) and 2747 fermi records (metals, fermi_zero). "
                         "They are different physical tasks and must be trained separately.")
    ap.add_argument("--val-frac", type=float, default=0.15)
    ap.add_argument("--test-frac", type=float, default=0.15)
    ap.add_argument("--test-count", type=int, default=None,
                    help="absolute number of TEST materials, overriding --test-frac. For a "
                         "pool where the fraction would be an awkward number (e.g. 'hold out "
                         "exactly 100 materials' on a 40k-material drop).")
    ap.add_argument("--val-count", type=int, default=None,
                    help="absolute number of VALIDATION materials, overriding --val-frac. "
                         "0 is legal and means no validation split: every material not held "
                         "out for test goes to train. Training must then select checkpoints "
                         "on training fit (--fit-eval), not on an empty validation set.")
    ap.add_argument("--seed", type=int, default=0)
    args = ap.parse_args()

    src_paths = [Path(s) for s in args.src]
    out = Path(args.out)
    (out / "materials").mkdir(parents=True, exist_ok=True)

    records, failures = [], []
    seen: dict[str, str] = {}
    n_dup = 0
    n_other = 0
    for src in src_paths:
        n_from = 0
        for n, line in enumerate(src.open()):
            if not line.strip():
                continue
            try:
                r = parse_record(line, args.convention)
            except WrongConvention:
                n_other += 1
                continue
            except Exception as exc:                              # noqa: BLE001
                failures.append((src.name, n, str(exc)))
                continue
            # A material appearing in two drops must not become two records: it would put
            # near-identical structures on both sides of the split. First occurrence wins.
            mid = r["material_id"]
            if mid in seen:
                n_dup += 1
                continue
            seen[mid] = src.name
            r["source"] = src.name
            records.append(r)
            n_from += 1
        print(f"  {src.name}: {n_from} new materials")
    print(f"parsed {len(records)} records ({args.convention} convention) from "
          f"{len(src_paths)} drop(s); {n_other} skipped as the other convention, "
          f"{n_dup} cross-drop duplicates, {len(failures)} failed")
    for s, n, msg in failures[:10]:
        print(f"  {s} line {n}: {msg}")
    if not records:
        return 1

    # Split by MATERIAL, not by record: 9 compositions appear more than once, and two
    # records of one material share a structure, so a record-level split would put a
    # near-copy of a test structure in train.
    groups = sorted({r["material_id"] for r in records})
    rng = np.random.default_rng(args.seed)
    rng.shuffle(groups)
    n_val = (args.val_count if args.val_count is not None
             else max(1, int(len(groups) * args.val_frac)))
    n_test = (args.test_count if args.test_count is not None
              else max(1, int(len(groups) * args.test_frac)))
    if n_val + n_test > len(groups):
        raise SystemExit(f"--val-count {n_val} + --test-count {n_test} exceeds "
                         f"{len(groups)} materials")
    val_g = set(groups[:n_val])
    test_g = set(groups[n_val:n_val + n_test])
    split_of = lambda mid: ("validation" if mid in val_g
                            else "test" if mid in test_g else "train")

    index, counts = [], Counter()
    for r in records:
        split = split_of(r["material_id"])
        counts[split] += 1
        name = f"{r['material_id']}.npz"
        np.savez_compressed(out / "materials" / name,
                            **{k: v for k, v in r.items()
                               if k not in ("formula", "source", "convention")})
        index.append({"material_id": r["material_id"], "formula": r["formula"],
                      "split": split, "file": f"materials/{name}",
                      "source": r.get("source", src_paths[0].name),
                      "n_spin": int(r["x_n_spin"]), "n_kpoint": int(r["x_n_kpoint"]),
                      "n_atom": int(r["x_n_atom"]),
                      "convention": r.get("convention", args.convention),
                      "n_label": int(r["y_valid_mask"].sum())})

    manifest = {
        "source": [p.name for p in src_paths],
        "n_materials": len(groups),
        "n_records": len(records),
        "counts": dict(counts),
        "seed": args.seed,
        # A pooled run has no single band_ids / energy_reference. Emitting one of the two
        # would be a lie a downstream reader could act on, so both keys go to None and the
        # per-record convention (carried in each npz's set_tokens and echoed in `index`) is
        # the authority. `convention: "both"` is what tells a reader to look there.
        "band_ids": (None if args.convention == "both"
                     else list(CONVENTIONS[args.convention][0])),
        "convention": args.convention,
        "vb0_rank": VB0_RANK,
        "energy_reference": (None if args.convention == "both"
                             else CONVENTIONS[args.convention][1]),
        "band_axis_semantics": "energy_rank_at_each_k",
        "note": "targets are VBM-referenced absolute energies in eV; nothing is demeaned "
                "here. Split is disjoint by material_id (structure hash), not by record.",
        "index": index,
    }
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2))
    total = sum(e["n_label"] for e in index)
    print(f"counts: {dict(counts)}")
    print(f"{total} valid labels over {len(records)} records -> {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
