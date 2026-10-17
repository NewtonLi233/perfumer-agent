"""Space-group and little-group features, cached to an npz like the MACE descriptors.

WHY THESE AND NOT MORE SYMMETRY. Band degeneracies -- and therefore band CROSSINGS, the
failure this drop keeps hitting -- are not free parameters. At a k-point the bands must
organise into irreducible representations of that k-point's little group (the subgroup of
operations leaving k fixed modulo a reciprocal lattice vector), and the dimensions of those
irreps fix how many bands are forced to touch. A model with no access to the little group
has to infer "is a degeneracy required here" from coordinates alone, from 3-5k materials.
Measured crossing recall so far is 0.043-0.069 against a true median of 84 crossings per
material, so that inference is not happening.

Two features, both functions of the structure and the k-path alone:

  sg           the space-group number, 1..230, per material. 0 means spglib could not
               determine it, which is a real outcome on a few noisy structures and is kept
               as an <unknown> token rather than guessed.
  k_little     the ORDER of the little group at each k-point of the material's own path.
               A per-k integer: 48 at Gamma of a cubic crystal, 1 on a general point of a
               triclinic one. The order is used rather than the irrep decomposition because
               it is basis-independent, cheap, and already carries the "how constrained is
               this k-point" signal; the full irrep content would be the next step if this
               one measures as useful.

NEITHER IS A LEAK. Both are computed from `x_lattice`, `x_frac`, `x_species` and `x_kfrac`
-- inputs the model already sees -- by a deterministic crystallographic algorithm that never
touches an eigenvalue. This is feature engineering on the input side, which the spec allows;
what it forbids is feeding results (band gap, VBM, Fermi level, magnetisation), and none of
those enter here.

Run once per pool, before training:

    python -m exp.band3.symm_features --root data/band3g
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np

# spglib returns rotations in the FRACTIONAL basis, which is what a k-point in fractional
# coordinates needs -- no basis change, and no dependence on the arbitrary Cartesian frame.
import spglib

MAX_SG = 230


def little_group_orders(rotations: np.ndarray, kfrac: np.ndarray,
                        atol: float = 1e-4) -> np.ndarray:
    """Order of the little group at each k, i.e. #{R : k R = k mod reciprocal lattice}.

    With row-vector k and spglib's fractional rotations acting on the right, `k @ R` is the
    rotated k in the same fractional reciprocal basis. Equality is modulo an integer vector
    because k and k+G are the same point of the Brillouin zone -- dropping the modulo would
    count only the operations that happen to fix the chosen representative and would report
    order 1 at symmetric points written outside the first zone.
    """
    out = np.empty(len(kfrac), np.int64)
    for i, k in enumerate(kfrac):
        d = np.einsum("j,rjl->rl", k, rotations) - k          # (R, 3)
        out[i] = int(np.all(np.abs(d - np.round(d)) < atol, axis=-1).sum())
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", required=True)
    ap.add_argument("--out", default=None, help="default <root>/symm.npz")
    ap.add_argument("--symprec", type=float, default=1e-3,
                    help="spglib tolerance. Loosening this beyond ~1e-2 starts inventing "
                         "symmetry the structure does not have, which would be worse than "
                         "an <unknown> token.")
    ap.add_argument("--shard", default=None, metavar="I/N",
                    help="compute only materials i, i+N, i+2N, ... and write a PARTIAL file "
                         "(<out>.shardI-N.npz). spglib is single-threaded CPU work, so on a "
                         "large pool sharding across processes is the only way to use more "
                         "than one core. Run --merge after all shards finish.")
    ap.add_argument("--merge", type=int, default=0, metavar="N",
                    help="combine the N shard files into <out>. Asserts every material in "
                         "the manifest is covered exactly once.")
    args = ap.parse_args()

    root = Path(args.root)
    out = Path(args.out) if args.out else root / "symm.npz"
    manifest = json.loads((root / "manifest.json").read_text())

    if args.merge:
        store: dict[str, np.ndarray] = {}
        seen_mats: set[str] = set()
        for i in range(args.merge):
            f = Path(f"{out}.shard{i}-{args.merge}.npz")
            if not f.is_file():
                raise SystemExit(f"missing shard {f}; do not merge a partial set")
            z = np.load(f, allow_pickle=True)
            for k in z.files:
                store[k] = z[k]
                seen_mats.add(k.rsplit("/", 1)[0])
        want = {e["material_id"] for e in manifest["index"]}
        if seen_mats != want:
            miss, extra = want - seen_mats, seen_mats - want
            raise SystemExit(f"shards cover {len(seen_mats)} materials, manifest wants "
                             f"{len(want)}; {len(miss)} missing, {len(extra)} unexpected")
        np.savez_compressed(out, **store)
        print(f"merged {args.merge} shards -> {out} ({len(seen_mats)} materials)")
        return 0

    index = manifest["index"]
    tag = ""
    if args.shard:
        i, n_sh = (int(x) for x in args.shard.split("/"))
        if not 0 <= i < n_sh:
            raise SystemExit(f"--shard {args.shard}: need 0 <= i < N")
        index = index[i::n_sh]
        tag = f".shard{i}-{n_sh}"
        print(f"shard {i}/{n_sh}: {len(index)} of {len(manifest['index'])} materials",
              flush=True)

    store: dict[str, np.ndarray] = {}
    n_fail = 0
    hist: dict[int, int] = {}
    for i, e in enumerate(index):
        z = np.load(root / e["file"], allow_pickle=True)
        cell = (z["x_lattice"].astype(float), z["x_frac"].astype(float),
                [str(s) for s in z["x_species"]])
        # spglib wants integer atomic types; element STRINGS are not accepted, and mapping
        # them through a dict keeps distinct species distinct without needing Z.
        uniq = {s: n for n, s in enumerate(sorted(set(cell[2])))}
        cell = (cell[0], cell[1], [uniq[s] for s in cell[2]])
        kfrac = np.asarray(z["x_kfrac"], float)
        try:
            ds = spglib.get_symmetry_dataset(cell, symprec=args.symprec)
        except Exception:                                        # noqa: BLE001
            ds = None
        if ds is None:
            n_fail += 1
            sg, orders = 0, np.ones(len(kfrac), np.int64)
        else:
            sg = int(ds.number)
            orders = little_group_orders(np.asarray(ds.rotations, np.int64), kfrac)
        hist[sg] = hist.get(sg, 0) + 1
        store[e["material_id"] + "/sg"] = np.asarray([sg], np.int64)
        store[e["material_id"] + "/k"] = orders.astype(np.int64)
        if (i + 1) % 500 == 0:
            print(f"  {i + 1}/{len(index)}", flush=True)

    if args.shard:
        np.savez_compressed(str(out) + tag, **store)
        print(f"wrote {out}{tag} ({len(index)} materials) -- run --merge to combine",
              flush=True)
        return 0

    np.savez_compressed(out, **store)
    tri = hist.get(1, 0)
    print(f"wrote {out} for {len(index)} materials; "
          f"{n_fail} spglib failures (kept as sg=0/<unknown>), "
          f"{tri} in P1 (no symmetry to exploit), "
          f"{len(hist)} distinct space groups")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
