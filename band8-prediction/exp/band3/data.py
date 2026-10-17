"""Dataset, material-first sampler, and batch assembly.

Three constraints are structural rather than stylistic:

**Material-first sampling.** A batch is built by picking materials and then k-points within
each. The dispersion diagnostic subtracts a per-band mean over the sampled k, and the
neighbour loss is a finite difference between two k of the SAME material, so a k-first
sampler would leave both undefined rather than merely noisy.

**Contiguous k windows.** The neighbour edges are adjacent pairs; a window of scattered
k-points usually contains none of them, and the neighbour term would silently vanish.
`mode="scatter"` exists for the ablation.

**Two masks that must never be confused.** The spec is explicit and so is this code:

    `label_valid` is physics -- a position the DFT run did not supervise. It comes from the
    drop and it decides what enters the loss.
    `k_pad` is bookkeeping -- a slot that exists only because K varies 50..823 across a
    batch and the tensor has to be rectangular.

They are separate arrays, they are never or-ed into one, and the loss requires BOTH: a
padded slot is not a label, and an unsupervised label is not made valid by being unpadded.

The `x_`/`y_` prefix from preprocess.py is enforced here rather than trusted:
`Batch.encoder_view()` builds by allow-list, so a target cannot reach a model even if
someone adds it to the record.
"""
from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import torch

from exp.band3 import features as F
from exp.band3.preprocess import DEFAULT_OUT, N_BAND

ENCODER_KEYS = (
    "atom_z", "atom_scalar", "atom_batch", "atom_frac", "lattice",
    "edge_src", "edge_dst", "edge_shift", "edge_vec", "edge_batch",
    "kfrac", "kcart", "k_pad", "recip",
    "set_values", "set_known", "set_tokens",
    "n_spin", "n_atom", "n_kpoint",
    # Per-atom MACE descriptors: invariants of the local environment, precomputed by
    # exp/band3/mace_features.py from a potential fine-tuned on relaxation data. Legal as a
    # model input -- they are a function of the structure alone, contain no band information,
    # and the potential that produced them never saw a band label.
    "atom_mace",
    # Space group (per material) and little-group order (per k-point), from
    # exp/band3/symm_features.py. Legal inputs: both are deterministic crystallographic
    # functions of the lattice, coordinates, species and k-path -- all of which the model
    # already sees -- and neither reads an eigenvalue.
    "sg", "k_little",
    # `material_index` is an identity, not a feature, and it is on this list ONLY because
    # exp/band3/overfit.py needs it to index a per-material lookup table. That is a
    # capacity diagnostic which cannot generalise by construction (an unseen material has
    # no row in the table). It must never appear in a run whose held-out numbers are
    # quoted -- collate() only emits it when explicitly asked.
    "material_index",
    # Per-k segment id, so SeqSplitHead can mask attention at path breaks. A k-point must not
    # attend across a discontinuity: `path_break_before` marks places where two adjacent array
    # entries are unrelated points in reciprocal space.
    "k_seg",
)


@dataclass
class MaterialRecord:
    """One preprocessed material, graph already built. Targets live in `y_*`."""
    material_id: str
    formula: str
    split: str
    # ---- model-visible
    lattice: np.ndarray
    frac: np.ndarray
    atom_z: np.ndarray
    atom_scalar: np.ndarray
    edge_src: np.ndarray
    edge_dst: np.ndarray
    edge_shift: np.ndarray
    edge_vec: np.ndarray
    kfrac: np.ndarray
    kcart: np.ndarray
    recip: np.ndarray
    segments: np.ndarray
    neighbor_edges: np.ndarray
    set_values: np.ndarray
    set_known: np.ndarray
    set_tokens: np.ndarray
    n_spin: int
    atom_mace: np.ndarray | None = None
    sg: int = 0
    k_little: np.ndarray | None = None
    # ---- targets
    y_eigenvalues_ev: np.ndarray = None          # type: ignore[assignment]
    y_valid_mask: np.ndarray = None              # type: ignore[assignment]

    @property
    def n_atom(self) -> int:
        return int(self.atom_z.shape[0])

    @property
    def n_kpoint(self) -> int:
        return int(self.kfrac.shape[0])


def _pad_tokens(tokens: np.ndarray, pool_convention: str | None) -> np.ndarray:
    """Bring a pool's categorical tokens up to the current CATEGORICAL_FIELDS length.

    Pools preprocessed before a field was appended store fewer columns than the table now
    defines. Padding with 0 (<unknown>) would be safe but wasteful for `band_convention`,
    whose value IS known for a single-convention pool -- the manifest records it -- so it is
    filled from the manifest instead. Any other appended field pads to <unknown>, which is
    the honest encoding of "this pool does not carry it" and is exactly what the known-mask
    discipline elsewhere in this drop requires.
    """
    want = F.N_CATEGORICAL
    t = np.asarray(tokens, np.int64)
    if t.shape[0] == want:
        return t
    if t.shape[0] > want:
        raise ValueError(f"pool carries {t.shape[0]} categorical tokens but only {want} are "
                         f"defined; the field table shrank")
    out = np.zeros(want, np.int64)
    out[:t.shape[0]] = t
    idx = F.CATEGORICAL_ORDER.index("band_convention")
    if idx >= t.shape[0] and pool_convention in ("vb", "fermi"):
        out[idx] = {"vb": 1, "fermi": 2}[pool_convention]
    return out


def random_rotate_(view: dict, seed: int) -> None:
    """Rotate a batch into a random SO(3) frame, IN PLACE. Exactly label preserving.

    A crystal described in a rotated coordinate frame is the same crystal: every band
    eigenvalue at every k-point is identical, because energies are scalars and the k-points
    move with the reciprocal basis. So this is an exact symmetry of the task, and augmenting
    with it adds real training signal rather than the approximate signal a heuristic
    augmentation would add.

    Only `edge_vec` needs touching. `kfrac`, `edge_shift` and `atom_frac` are fractional and
    so invariant by construction; `lattice`, `recip` and `kcart` are carried in the view but
    no encoder or head consumes them (verified by grep -- their only use is the k_shuffle
    ablation's gather), so rotating them would be dead work. If a future head does read them,
    it must be added here or the augmentation becomes inconsistent.

    One rotation per MATERIAL, not per edge: a per-edge rotation would not correspond to any
    crystal and would teach the model that direction carries no information at all, which is
    the `--edge-dir none` ablation, not augmentation.
    """
    ev = view.get("edge_vec")
    if ev is None:
        return
    dev, dt = ev.device, ev.dtype
    g = torch.Generator(device="cpu").manual_seed(int(seed))
    n_mat = int(view["edge_batch"].max().item()) + 1 if view["edge_batch"].numel() else 1
    # QR of a Gaussian matrix is Haar-distributed on O(3); the sign fix makes it SO(3), and
    # a reflection would be wrong here -- a mirrored crystal is a DIFFERENT crystal (its
    # enantiomorph) and need not share the same bands.
    a = torch.randn(n_mat, 3, 3, generator=g)
    q, r = torch.linalg.qr(a)
    q = q * torch.sign(torch.diagonal(r, dim1=-2, dim2=-1))[:, None, :]
    flip = torch.linalg.det(q) < 0
    q[flip, :, 0] = -q[flip, :, 0]
    R = q.to(device=dev, dtype=dt)[view["edge_batch"]]          # (E, 3, 3)
    view["edge_vec"] = torch.einsum("eij,ej->ei", R, ev)


def load_materials(root: Path | str = DEFAULT_OUT, split: str | None = None,
                   cutoff: float = 6.0, max_neigh: int = 32,
                   mace_features: str | Path | None = None,
                   symm_features: str | Path | None = None,
                   limit: int = 0, limit_seed: int = 0) -> list[MaterialRecord]:
    root = Path(root)
    manifest = json.loads((root / "manifest.json").read_text())
    pool_conv = manifest.get("convention")
    symm = np.load(symm_features, allow_pickle=True) if symm_features else None
    mace: dict[str, np.ndarray] = {}
    mace_mu = mace_sd = None
    if mace_features:
        z = np.load(mace_features, allow_pickle=True)
        mace_mu, mace_sd = z["_mu"], z["_sd"]
        want = {e["material_id"] for e in manifest["index"]
                if split is None or e["split"] == split}
        mace = {k: z[k] for k in z.files if not k.startswith("_") and k in want}
    # `limit` slices at LOAD time, which is the only place it helps for a diagnostic:
    # band3h's validation split is 5,968 materials whose npz files take minutes to read, so a
    # probe that SCORES 50 of them was still paying for all 5,968. Sampled with a seeded
    # permutation rather than taken from the front, because manifest order is parse order --
    # the first N materials of band3h all come from the earliest drop. Never used for
    # training or for a reported test number; those always see the whole split.
    entries = [e for e in manifest["index"] if split is None or e["split"] == split]
    if limit and limit < len(entries):
        pick = sorted(np.random.default_rng(limit_seed).permutation(len(entries))[:limit])
        entries = [entries[i] for i in pick]

    out = []
    for e in entries:
        z = np.load(root / e["file"], allow_pickle=True)
        lattice = z["x_lattice"].astype(np.float64)
        frac = z["x_frac"].astype(np.float64)
        src, dst, shift, vec = F.periodic_graph(lattice, frac, cutoff, max_neigh)
        species = [str(s) for s in z["x_species"]]
        am = None
        if mace:
            if e["material_id"] not in mace:
                raise KeyError(f"{e['material_id']} missing from {mace_features}; "
                               f"rerun exp.band3.mace_features after changing the split")
            # Standardised with statistics fitted on TRAIN atoms only, stored alongside the
            # descriptors, so this transform is identical at train and inference time.
            am = ((mace[e["material_id"]] - mace_mu) / mace_sd).astype(np.float32)
        sg, kl = 0, None
        if symm is not None:
            mid = e["material_id"]
            if f"{mid}/sg" not in symm:
                raise KeyError(f"{mid} missing from {symm_features}; rerun "
                               f"exp.band3.symm_features after changing the pool")
            sg = int(symm[f"{mid}/sg"][0])
            kl = np.asarray(symm[f"{mid}/k"], np.int64)
        out.append(MaterialRecord(
            material_id=e["material_id"], formula=e["formula"], split=e["split"],
            lattice=lattice.astype(np.float32), frac=frac.astype(np.float32),
            atom_z=F.element_indices(species),
            atom_scalar=F.atom_scalars(species, z["x_u_by_site"], lattice, frac),
            edge_src=src, edge_dst=dst,
            edge_shift=shift.astype(np.float32), edge_vec=vec.astype(np.float32),
            kfrac=z["x_kfrac"], kcart=z["x_kcart"], recip=z["x_recip"],
            segments=z["x_segments"], neighbor_edges=z["x_neighbor_edges"],
            set_values=F.scale_numeric(z["x_set_values"], z["x_set_known"]),
            set_known=z["x_set_known"], set_tokens=_pad_tokens(z["x_set_tokens"], pool_conv),
            n_spin=int(z["x_n_spin"]),
            atom_mace=am, sg=sg, k_little=kl,
            y_eigenvalues_ev=z["y_eigenvalues_ev"], y_valid_mask=z["y_valid_mask"],
        ))
    return out


@dataclass
class Batch:
    """A rectangular batch over M materials, K_max k-slots, S_max spin channels."""
    view: dict
    y: torch.Tensor           # (M, S_max, K_max, B) absolute VBM-referenced eV
    label_valid: torch.Tensor  # (M, S_max, K_max, B) physics: is this a supervised label
    k_pad: torch.Tensor       # (M, K_max)           bookkeeping: does this k slot exist
    spin_pad: torch.Tensor    # (M, S_max)           bookkeeping: does this channel exist
    edge_i: torch.Tensor      # (P, 2) -> (material row, k slot) pairs for the neighbour loss
    edge_j: torch.Tensor
    edge_mat: torch.Tensor
    material_ids: list[str]
    # (material_row, start, end) inside the SAMPLED k window, for the per-segment FFT loss.
    # Computed at collate time because the sampler may take a window inside one segment, and
    # reconstructing that afterwards from the record would not know which window was drawn.
    segments: list = None

    def to(self, device) -> "Batch":
        mv = lambda t: t.to(device) if torch.is_tensor(t) else t
        return Batch({k: mv(v) for k, v in self.view.items()}, mv(self.y),
                     mv(self.label_valid), mv(self.k_pad), mv(self.spin_pad),
                     mv(self.edge_i), mv(self.edge_j), mv(self.edge_mat),
                     self.material_ids, self.segments)

    def loss_mask(self) -> torch.Tensor:
        """The only mask the energy loss may use: supervised AND not padding."""
        return (self.label_valid
                & self.k_pad[:, None, :, None]
                & self.spin_pad[:, :, None, None])


def collate(records: list[MaterialRecord], k_window: int = 0,
            rng: np.random.Generator | None = None, mode: str = "window",
            material_index: list[int] | None = None) -> Batch:
    """Assemble a batch, optionally sampling a contiguous k window per material.

    `k_window = 0` keeps every k-point, which is what evaluation does -- the spec forbids
    resampling the path, so a scored prediction always covers the full actual path.

    `material_index` is only for the capacity diagnostic in exp/band3/overfit.py; leaving it
    None keeps the identity out of the encoder view entirely.
    """
    rng = rng or np.random.default_rng()
    M = len(records)
    S_max = max(r.n_spin for r in records)

    picks = []
    for r in records:
        K = r.n_kpoint
        if not k_window or K <= k_window:
            picks.append(np.arange(K))
        elif mode == "scatter":
            picks.append(np.sort(rng.choice(K, k_window, replace=False)))
        elif mode == "single_k":
            # ONE random k-point per material: the flattened (material, k) query
            # formulation. Every entry in the batch has the same shape (K=1), so there
            # is no padding, no length grouping, no k budget and no encoder chunking --
            # and the split head must run WITHOUT its path-mean subtraction (a single
            # point demeans to zero), which the point-head variant does.
            picks.append(np.array([int(rng.integers(K))]))
        elif mode == "whole_segs":
            # WHOLE segments up to a k-point budget (k_window repurposed as the budget),
            # in random order -- the segment-level training units for segment-local codes
            # and the split head's per-segment demean. Every sampled segment enters whole,
            # so the head's per-(material, segment) mean is computed over the SAME points
            # at train time as at eval time (evaluation always scores the full actual
            # path, whose segments are whole by construction). The one exception: a
            # segment LONGER than the budget falls back to a random in-segment window --
            # taking it whole would blow encoder memory (the Bloch-phase tensors are
            # (edges x K); a ~600-point segment is tens of GB at width 1024). Those rare
            # segments keep the old windowed-demean floor.
            segs = [tuple(int(x) for x in s) for s in
                    (r.segments if len(r.segments) else [(0, K - 1)])]
            chosen, used = [], 0
            for si in rng.permutation(len(segs)):
                a, b = segs[si]
                length = b - a + 1
                if chosen and used + length > k_window:
                    break
                if length > k_window:
                    s0 = int(rng.integers(a, b - k_window + 2))
                    chosen.append((s0, s0 + k_window - 1))
                    used += k_window
                    break
                chosen.append((a, b))
                used += length
            picks.append(np.concatenate([np.arange(a, b + 1) for a, b in chosen]))
        else:
            # A contiguous window inside ONE segment, so the sampled points are genuinely
            # adjacent and the neighbour edges inside the window are usable. Segments
            # shorter than the window are taken whole.
            seg = r.segments[rng.integers(len(r.segments))] if len(r.segments) else [0, K - 1]
            a, b = int(seg[0]), int(seg[1])
            if b - a + 1 <= k_window:
                picks.append(np.arange(a, b + 1))
            else:
                s = int(rng.integers(a, b - k_window + 2))
                picks.append(np.arange(s, s + k_window))
    K_max = max(len(p) for p in picks)

    # ---- per-material padded tensors
    y = np.zeros((M, S_max, K_max, N_BAND), np.float32)
    label_valid = np.zeros((M, S_max, K_max, N_BAND), bool)
    k_pad = np.zeros((M, K_max), bool)
    spin_pad = np.zeros((M, S_max), bool)
    kfrac = np.zeros((M, K_max, 3), np.float32)
    k_seg = np.full((M, K_max), -1, np.int64)
    kcart = np.zeros((M, K_max, 3), np.float32)
    # Little-group order follows the SAME k pick as every other per-k array. Padded slots get
    # 1 (the trivial group) rather than 0, so log2 stays finite; they are masked out of the
    # loss by k_pad regardless.
    has_symm = records[0].k_little is not None
    k_little = np.ones((M, K_max), np.int64)

    atom_z, atom_scalar, atom_frac, atom_batch = [], [], [], []
    atom_mace = []
    seg_out = []
    e_src, e_dst, e_shift, e_vec, e_batch = [], [], [], [], []
    edge_i, edge_j, edge_mat = [], [], []
    n_off = 0
    for m, (r, pick) in enumerate(zip(records, picks)):
        kk = len(pick)
        k_pad[m, :kk] = True
        spin_pad[m, :r.n_spin] = True
        y[m, :r.n_spin, :kk] = r.y_eigenvalues_ev[:, pick]
        label_valid[m, :r.n_spin, :kk] = r.y_valid_mask[:, pick]
        kfrac[m, :kk] = r.kfrac[pick]
        kcart[m, :kk] = r.kcart[pick]
        if has_symm:
            if r.k_little is None:
                raise ValueError(f"{r.material_id} has no k_little but the batch's first "
                                 f"record does; the pool's symm cache is incomplete")
            k_little[m, :kk] = r.k_little[pick]

        atom_z.append(r.atom_z)
        atom_scalar.append(r.atom_scalar)
        atom_frac.append(r.frac)
        atom_batch.append(np.full(r.n_atom, m, np.int64))
        if r.atom_mace is not None:
            atom_mace.append(r.atom_mace)
        e_src.append(r.edge_src + n_off)
        e_dst.append(r.edge_dst + n_off)
        e_shift.append(r.edge_shift)
        e_vec.append(r.edge_vec)
        e_batch.append(np.full(len(r.edge_src), m, np.int64))
        n_off += r.n_atom

        # Per-k segment id within this batch row. -1 stays on padded slots so they can never
        # be attended to.
        pos_map = {int(kk): nn for nn, kk in enumerate(pick)}
        for si, (a_s, b_s) in enumerate(r.segments if len(r.segments)
                                        else [(0, r.n_kpoint - 1)]):
            for q in range(int(a_s), int(b_s) + 1):
                if q in pos_map:
                    k_seg[m, pos_map[q]] = si

        # Segment boundaries mapped into the sampled window, for the per-segment FFT loss.
        # A window drawn inside one segment yields one contiguous run; a full-path batch
        # yields the record's own segments. Runs shorter than 4 are dropped by fft_loss.
        pos = {int(kk): nn for nn, kk in enumerate(pick)}
        for a_s, b_s in (r.segments if len(r.segments) else [(0, r.n_kpoint - 1)]):
            inside = [pos[q] for q in range(int(a_s), int(b_s) + 1) if q in pos]
            if len(inside) >= 4 and inside == list(range(inside[0], inside[-1] + 1)):
                seg_out.append((m, inside[0], inside[-1]))

        # Neighbour edges survive only if BOTH endpoints were sampled. Positions are
        # remapped into the window, so the loss indexes the padded tensor directly.
        if len(r.neighbor_edges):
            pos = {int(k): n for n, k in enumerate(pick)}
            for i, j in r.neighbor_edges:
                pi, pj = pos.get(int(i)), pos.get(int(j))
                if pi is not None and pj is not None:
                    edge_i.append(pi)
                    edge_j.append(pj)
                    edge_mat.append(m)

    t = lambda a, d=torch.float32: torch.as_tensor(np.asarray(a), dtype=d)
    view = {
        "atom_z": t(np.concatenate(atom_z), torch.long),
        "atom_scalar": t(np.concatenate(atom_scalar)),
        "atom_frac": t(np.concatenate(atom_frac)),
        "atom_batch": t(np.concatenate(atom_batch), torch.long),
        "lattice": t(np.stack([r.lattice for r in records])),
        "edge_src": t(np.concatenate(e_src), torch.long),
        "edge_dst": t(np.concatenate(e_dst), torch.long),
        "edge_shift": t(np.concatenate(e_shift)),
        "edge_vec": t(np.concatenate(e_vec)),
        "edge_batch": t(np.concatenate(e_batch), torch.long),
        "kfrac": t(kfrac), "kcart": t(kcart),
        "recip": t(np.stack([r.recip for r in records])),
        "k_pad": t(k_pad, torch.bool),
        **({"sg": t([r.sg for r in records], torch.long),
            "k_little": t(k_little, torch.long)} if has_symm else {}),
        "k_seg": t(k_seg, torch.long),
        "set_values": t(np.stack([r.set_values for r in records])),
        "set_known": t(np.stack([r.set_known for r in records])),
        "set_tokens": t(np.stack([r.set_tokens for r in records]), torch.long),
        "n_spin": t([r.n_spin for r in records], torch.long),
        "n_atom": t([r.n_atom for r in records], torch.long),
        "n_kpoint": t([len(p) for p in picks], torch.long),
    }
    if material_index is not None:
        view["material_index"] = t(material_index, torch.long)
    if atom_mace:
        if len(atom_mace) != len(records):
            raise ValueError("some records carry MACE descriptors and some do not; "
                             "load_materials must be called with mace_features for all")
        view["atom_mace"] = t(np.concatenate(atom_mace))
    illegal = set(view) - set(ENCODER_KEYS)
    if illegal:
        raise AssertionError(f"encoder view carries non-allow-listed keys: {illegal}")

    return Batch(
        view=view, y=t(y), label_valid=t(label_valid, torch.bool),
        k_pad=t(k_pad, torch.bool), spin_pad=t(spin_pad, torch.bool),
        edge_i=t(edge_i or [], torch.long), edge_j=t(edge_j or [], torch.long),
        edge_mat=t(edge_mat or [], torch.long),
        material_ids=[r.material_id for r in records],
        segments=seg_out,
    )


class MaterialSampler:
    """Yields batches of materials, reshuffled every epoch."""

    def __init__(self, records: list[MaterialRecord], batch_materials: int = 4,
                 k_window: int = 64, seed: int = 0, mode: str = "window"):
        self.records = records
        self.bm = batch_materials
        self.k_window = k_window
        self.mode = mode
        self.rng = np.random.default_rng(seed)

    def __iter__(self):
        order = self.rng.permutation(len(self.records))
        for s in range(0, len(order), self.bm):
            idx = order[s:s + self.bm]
            yield collate([self.records[i] for i in idx], self.k_window, self.rng,
                          self.mode)

    def __len__(self) -> int:
        return (len(self.records) + self.bm - 1) // self.bm
