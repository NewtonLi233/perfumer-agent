"""Encoders and heads.

WHERE k ENTERS is the whole design question, and this file answers it the same way
exp/band2 did, because that part was right: `BlochGraphEncoder` puts k in the message
passing. Every edge carries the integer cell shift T it crossed and its message is rotated
by exp(2*pi*i k.T) before aggregation -- the tight-binding construction
H(k) = sum_T H_T exp(2*pi*i k.T). k-dependence is architectural, not something the model
has to discover, and the encoder returns a genuinely different embedding at every k-point.
Concatenating three k-coordinates after a global pool does not do that, and the spec's
"必须使用实际k坐标、倒格矢和路径拓扑" rules it out.

HOW THE OUTPUT IS ASSEMBLED is where this file departs from band2, and the reason is the
spec, not taste. The target is `shared_vbm_zero` -- one VBM per record, shared over all k
and both spins -- and per-band demeaning is explicitly forbidden as the target. So:

    E(s, k, b) = placement(h_struct, s, b) + dispersion(h(k), s, b)

with the dispersion branch zero-meaned over the k-points of that material, and the SUM
being what the loss sees. The factorisation is a parameterisation of an absolute energy,
not a change of target: `placement` cannot absorb dispersion because dispersion is
mean-free by construction, and `dispersion` cannot emit a k-mean offset for the same
reason. What makes this necessary rather than decorative is the measured SNR: on this drop
the between-material placement spread is 2.48 eV against 0.23 eV of deviation from a band's
own k-mean, a 10.7x handicap. A single shared head has to learn both from one output and
the placement term dominates the gradient.

That 10.7x is the number that changed. On the 20260813 drop it was 39x, the dispersion was
0.088 eV against a 0.10 eV level spacing (ratio ~1.0, i.e. entirely sort-limited), and
SECTION14_REPORT concluded the ceiling was in the labels. Here dispersion is 0.23 eV
against the same 0.10 eV spacing (ratio 1.73) and moves 0.017 eV between adjacent k-points,
a tenth of its own spread -- smooth along the path rather than stochastic. The task this
file is built for is therefore a different task, and the old report's conclusion does not
carry over untested.

THE RANK AXIS is a fixed 12 here and the VB/CB boundary is at 5|6 in every record, so rank
features are simple and honest: a small embedding per rank plus a scalar "is this a
conduction band" flag. No index array is consumed, so the leak that
`target_band_indices_zero_based` represented in v3 has no analogue in this drop.
"""
from __future__ import annotations

import warnings

import numpy as np
import torch
import torch.nn as nn
from torch.utils.checkpoint import checkpoint

from exp.band2.models import BlochLayer, SettingsEncoder, _mlp, _scatter_mean
from exp.band3.features import (CATEGORICAL_FIELDS, N_ATOM_SCALAR, N_CATEGORICAL,
                                N_ELEM, N_NUMERIC)
from exp.band3.preprocess import N_BAND, VB0_RANK
from exp.band3.symm_features import MAX_SG


class RBF(nn.Module):
    """Gaussian radial basis on |r|, so edge length enters smoothly rather than raw."""

    def __init__(self, n: int = 32, cutoff: float = 6.0):
        super().__init__()
        self.register_buffer("centres", torch.linspace(0.0, cutoff, n))
        self.gamma = (n / cutoff) ** 2 / 2.0
        self.cutoff = cutoff

    def forward(self, r: torch.Tensor) -> torch.Tensor:
        x = torch.exp(-self.gamma * (r[..., None] - self.centres) ** 2)
        # Smooth cosine envelope: an edge at the cutoff contributes 0, so adding or losing
        # a marginal neighbour cannot step the output.
        env = 0.5 * (1 + torch.cos(np.pi * (r / self.cutoff).clamp(max=1.0)))
        return x * env[..., None]


class ConditionsEncoder(nn.Module):
    """(value, known) pairs + categorical tokens -> one vector per material.

    The known flag is concatenated, never multiplied in and forgotten: the model must be
    able to distinguish a known zero from an unknown, and that is only possible if both
    channels reach it.
    """

    def __init__(self, width: int = 128, n_categorical: int = N_CATEGORICAL):
        super().__init__()
        # `n_categorical` exists so a checkpoint trained before a field was appended still
        # rebuilds at its own size. CATEGORICAL_FIELDS grows over time (band_convention was
        # added for the pooled metal+semiconductor run), which changes both the number of
        # embeddings and the mlp's input width; rebuilding at the current size and loading an
        # older state_dict would be a shape error, and forcing the current size would silently
        # feed the mlp a differently-laid-out vector. So the size travels with the weights.
        sizes = list(CATEGORICAL_FIELDS.values())[:n_categorical]
        if len(sizes) != n_categorical:
            raise ValueError(f"asked for {n_categorical} categorical fields but only "
                             f"{len(sizes)} are defined; the table shrank")
        self.n_categorical = n_categorical
        self.emb = nn.ModuleList([nn.Embedding(n, width // 4) for n in sizes])
        self.mlp = _mlp(2 * N_NUMERIC + n_categorical * (width // 4), width, width)

    def forward(self, values, known, tokens) -> torch.Tensor:
        # Extra token columns are IGNORED rather than silently averaged in: a pool carrying a
        # field this encoder was not built with must not change its output.
        cat = [e(tokens[:, i]) for i, e in enumerate(self.emb)]
        return self.mlp(torch.cat([values, known, *cat], -1))


class BlochGraphEncoder(nn.Module):
    """structure + conditions + k-path -> h(k) per k-point, and h_struct at Gamma.

    `mace_dim > 0` adds a projection of precomputed MACE per-atom descriptors to the initial
    node state. Those descriptors are 256-dimensional invariants of the local environment
    learned from 11,556 relaxation frames plus MPtrj pretraining, so they supply the "what
    kind of site is this" information that this encoder otherwise has to infer from 235
    materials. They are k-INDEPENDENT by construction, so they can only help the structure
    half of the problem; the Bloch phases still have to supply all k-dependence.
    """

    EDGE_DIRS = ("cart", "frac", "none")

    def __init__(self, width: int = 128, n_layer: int = 4, n_rbf: int = 32,
                 cutoff: float = 6.0, kill_k: bool = False, mace_dim: int = 0,
                 edge_dir: str = "cart", n_categorical: int = N_CATEGORICAL,
                 use_symm: bool = False, grad_checkpoint: bool = False,
                 k_chunk: int = 0):
        super().__init__()
        self.width = width
        self.kill_k = kill_k                       # the no-k ablation
        # Recompute each BlochLayer in the backward pass (torch.utils.checkpoint). The
        # per-layer messages are (edges x K x width) -- the dominant activation, scaling
        # with the whole k-path -- so trading ~30% step time for one layer's worth of live
        # activations is what makes FULL-PATH training batches affordable. Training on the
        # full actual path matters beyond memory: the split head demeans its dispersion
        # over the batch's valid k, so windowed batches subtract a window-dependent
        # constant the evaluation (always full path) never sees.
        self.grad_checkpoint = grad_checkpoint
        # Chunk the k axis into runs of `k_chunk` columns. The encoder is strictly
        # POINTWISE in k (every message, aggregation and readout acts per k column; k
        # columns never interact), so chunking is mathematically exact -- and it bounds
        # the (edges x Kc x width) activations no matter how long the path is. This is
        # what keeps full-path training AND full-path evaluation (the fit probe, the
        # monitor, ~900-k-point materials) inside memory; measured OOM at K=930 without
        # it. The little-group normalisation uses the FULL-path per-material maximum,
        # precomputed before chunking, so the feature is chunk-invariant. 0 = one pass
        # (bit-identical to the historical implementation).
        self.k_chunk = k_chunk
        # HOW EDGE DIRECTION ENTERS decides whether this encoder is rotation invariant.
        #
        # "cart" is the original: the Cartesian unit vector edge_vec/|edge_vec|. It is NOT
        # invariant -- describing the same crystal in a rotated frame leaves every band
        # eigenvalue untouched but changes this feature, so the model is free to fit the
        # arbitrary orientation the structure file happened to be written in. Measured on 40
        # band3c test materials with 4 random SO(3) frames each: the prediction's spread
        # across frames is 0.0291 eV median, which is 32.8% of the material's own dispersion
        # amplitude (p90 90.6%) and 32% of the model's own shapeMAE. That is capacity and
        # generalisation spent on nothing.
        #
        # "frac" is the fix that costs no information: the same direction expressed in the
        # fractional basis, (frac[dst] + T - frac[src]) normalised. Since the lattice rotates
        # with the crystal, the fractional difference is invariant by construction, while
        # still carrying the full angular structure a distance-only edge would throw away.
        # Preferred over polar-decomposition canonicalisation, whose rotation is ill-defined
        # exactly for the high-symmetry lattices that dominate this drop (a cubic lattice has
        # three equal singular values, so its canonical frame is arbitrary).
        #
        # "none" drops direction entirely: strictly invariant, and the control that says how
        # much the angular information was worth.
        if edge_dir not in self.EDGE_DIRS:
            raise ValueError(f"edge_dir must be one of {self.EDGE_DIRS}, got {edge_dir!r}")
        self.edge_dir = edge_dir
        self.elem = nn.Embedding(N_ELEM, width)
        self.scalar = _mlp(N_ATOM_SCALAR, width, width)
        self.mace_dim = mace_dim
        # Zero-initialised final layer: at step 0 the model is EXACTLY the no-MACE model, so
        # the comparison starts from the same place and any difference is attributable to the
        # descriptors being used rather than to a different initialisation.
        if mace_dim:
            self.mace_proj = _mlp(mace_dim, width, width)
            nn.init.zeros_(self.mace_proj[-1].weight)
            nn.init.zeros_(self.mace_proj[-1].bias)
        self.conditions = ConditionsEncoder(width, n_categorical)
        # SYMMETRY, when the pool carries it (exp/band3/symm_features.py). Two channels with
        # different jobs:
        #   sg_emb     the space group, a material-level token. What kind of symmetry exists.
        #   k_sym      the little-group ORDER at each k-point, a per-k feature. WHERE along
        #              this particular path degeneracies are forced. This is the half that
        #              could move crossing recall, and it has to be per-k -- a material-level
        #              token cannot say that Gamma is constrained and a general point is not.
        # Both projections are zero-initialised, so at step 0 the model is EXACTLY the
        # no-symmetry model and any difference is attributable to the features being used.
        self.use_symm = use_symm
        if use_symm:
            self.sg_emb = nn.Embedding(MAX_SG + 1, width)        # 0 = spglib undetermined
            nn.init.zeros_(self.sg_emb.weight)
            # log2 of the order, plus the order relative to the crystal's own maximum: the
            # first says how constrained in absolute terms, the second says how constrained
            # RELATIVE to this crystal, which is what distinguishes a high-symmetry point of
            # a triclinic cell from a general point of a cubic one.
            self.k_sym = _mlp(3, width, width)
            nn.init.zeros_(self.k_sym[-1].weight)
            nn.init.zeros_(self.k_sym[-1].bias)
        self.rbf = RBF(n_rbf, cutoff)
        n_dir = 0 if edge_dir == "none" else 3
        self.layers = nn.ModuleList([BlochLayer(width, n_rbf + n_dir)
                                     for _ in range(n_layer)])
        # The k-varying part of the node state is tiny next to the material-identity part,
        # because every layer's residual carries the k-independent embedding straight
        # through. Feeding the invariants raw hands the readout a ~98% common direction and
        # a ~2% signal. The Gamma-referenced difference goes in as its own normalised block;
        # at Gamma it is exactly zero, which also gives h_struct a clean "no dispersion" mark.
        self.delta_norm = nn.LayerNorm(2 * width)
        self.readout = nn.Sequential(nn.Linear(4 * width, width), nn.SiLU(),
                                     nn.Linear(width, width), nn.LayerNorm(width))

    def forward(self, v: dict, k_shuffle: torch.Generator | None = None):
        nat = v["atom_z"].shape[0]
        M, K = v["kfrac"].shape[:2]
        c = self.conditions(v["set_values"], v["set_known"], v["set_tokens"])
        h0 = self.elem(v["atom_z"]) + self.scalar(v["atom_scalar"]) + c[v["atom_batch"]]
        if self.mace_dim:
            if "atom_mace" not in v:
                raise KeyError("encoder was built with mace_dim > 0 but the batch carries "
                               "no `atom_mace`; run exp.band3.mace_features and pass "
                               "--mace-features")
            h0 = h0 + self.mace_proj(v["atom_mace"])
        if self.use_symm:
            if "sg" not in v or "k_little" not in v:
                raise KeyError("encoder was built with use_symm but the batch carries no "
                               "`sg`/`k_little`; run exp.band3.symm_features and pass "
                               "--symm-features")
            h0 = h0 + self.sg_emb(v["sg"])[v["atom_batch"]]

        kfrac = v["kfrac"]
        if k_shuffle is not None:
            # The k-shuffle ablation: permute k WITHIN each material, so the model sees a
            # real k-point of the right material at the wrong position. Distinguishes
            # "learned k-dependence" from "learned a k-indexed lookup".
            perm = torch.stack([torch.randperm(K, generator=k_shuffle, device=kfrac.device)
                                for _ in range(M)])
            kfrac = torch.gather(kfrac, 1, perm[..., None].expand(-1, -1, 3))
        # Gamma is prepended as slot 0: at k=0 every phase is 1, so the same pass yields a
        # genuinely k-independent embedding without a second network.
        k_all = torch.cat([torch.zeros_like(kfrac[:, :1]), kfrac], 1)
        if self.kill_k:
            k_all = torch.zeros_like(k_all)

        # |r| is a Cartesian LENGTH, which is already rotation invariant, so it is used in
        # every mode. Only the direction channel differs -- see EDGE_DIRS in __init__.
        r = v["edge_vec"].norm(dim=-1)
        if self.edge_dir == "none":
            gate_in = self.rbf(r)
        else:
            if self.edge_dir == "frac":
                d = (v["atom_frac"][v["edge_dst"]] + v["edge_shift"].to(v["atom_frac"].dtype)
                     - v["atom_frac"][v["edge_src"]])
            else:
                d = v["edge_vec"]
            unit = d / d.norm(dim=-1, keepdim=True).clamp(min=1e-6)
            gate_in = torch.cat([self.rbf(r), unit], -1)

        # |r| is a Cartesian LENGTH, which is already rotation invariant, so it is used in
        # every mode. Only the direction channel differs -- see EDGE_DIRS in __init__.
        r = v["edge_vec"].norm(dim=-1)
        if self.edge_dir == "none":
            gate_in = self.rbf(r)
        else:
            if self.edge_dir == "frac":
                d = (v["atom_frac"][v["edge_dst"]] + v["edge_shift"].to(v["atom_frac"].dtype)
                     - v["atom_frac"][v["edge_src"]])
            else:
                d = v["edge_vec"]
            unit = d / d.norm(dim=-1, keepdim=True).clamp(min=1e-6)
            gate_in = torch.cat([self.rbf(r), unit], -1)

        # The little-group feature needs the FULL-path per-material maximum (see below),
        # which must be fixed before any k chunking so every chunk sees the same mx.
        if self.use_symm:
            kl_cat = torch.cat([v["k_little"].max(1, keepdim=True).values,
                                v["k_little"]], 1).to(h0.dtype)     # (M, K+1)
            mx = kl_cat.max(1, keepdim=True).values.clamp(min=1.0)
        else:
            kl_cat = mx = None

        def _messages(k_cols: torch.Tensor, re: torch.Tensor, im: torch.Tensor):
            from bounded_geometry import check_cancelled
            phase = 2 * np.pi * (v["edge_shift"][:, None, :] * k_cols[v["edge_batch"]]).sum(-1)
            cos, sin = torch.cos(phase), torch.sin(phase)
            for layer in self.layers:
                check_cancelled()
                if self.grad_checkpoint and self.training and re.requires_grad:
                    re, im = checkpoint(layer, re, im, v["edge_src"], v["edge_dst"],
                                        gate_in, cos, sin, nat, use_reentrant=False)
                else:
                    re, im = layer(re, im, v["edge_src"], v["edge_dst"],
                                   gate_in, cos, sin, nat)
            return re, im

        def _invariants(re: torch.Tensor, im: torch.Tensor,
                        kl_cols: torch.Tensor | None, inv_gamma: torch.Tensor):
            # Two invariants, invariant to different things: the per-atom modulus survives
            # any per-site phase convention; the modulus of the pooled complex state does
            # not, but retains the interference between sites.
            mag_atom = _scatter_mean(torch.sqrt(re * re + im * im + 1e-8),
                                     v["atom_batch"], M)
            pr = _scatter_mean(re, v["atom_batch"], M)
            pi = _scatter_mean(im, v["atom_batch"], M)
            inv = torch.cat([mag_atom, torch.sqrt(pr * pr + pi * pi + 1e-8)], -1)
            if self.use_symm:
                feat = torch.stack(
                    [torch.log2(kl_cols.clamp(min=1.0)) / 6.0, kl_cols / mx,
                     torch.log2(mx) / 6.0 * torch.ones_like(kl_cols)], -1)
                inv = inv + self.k_sym(feat).repeat(1, 1, inv.shape[-1] // self.width)
            return self.readout(torch.cat([inv, self.delta_norm(inv - inv_gamma)], -1))

        # Gamma pass: at k=0 every phase is 1, so the same network yields the genuinely
        # k-independent embedding (h_struct) and the per-atom state EigenHead consumes.
        # The delta feature at Gamma is 0 by construction (inv - itself), matching the
        # historical slot-0 column.
        re_g = h0[:, None, :].expand(nat, 1, self.width).contiguous()
        im_g = torch.zeros_like(re_g)
        re_g, im_g = _messages(torch.zeros_like(kfrac[:, :1]), re_g, im_g)
        mag_g = _scatter_mean(torch.sqrt(re_g * re_g + im_g * im_g + 1e-8),
                              v["atom_batch"], M)
        pr_g = _scatter_mean(re_g, v["atom_batch"], M)
        pi_g = _scatter_mean(im_g, v["atom_batch"], M)
        inv_g = torch.cat([mag_g, torch.sqrt(pr_g * pr_g + pi_g * pi_g + 1e-8)], -1)
        if self.use_symm:
            feat_g = torch.stack(
                [torch.log2(kl_cat[:, :1].clamp(min=1.0)) / 6.0, kl_cat[:, :1] / mx,
                 torch.log2(mx) / 6.0 * torch.ones_like(kl_cat[:, :1])], -1)
            inv_g = inv_g + self.k_sym(feat_g).repeat(1, 1, inv_g.shape[-1] // self.width)
        h_struct = self.readout(torch.cat([inv_g, self.delta_norm(inv_g - inv_g)], -1))[:, 0]
        # The Gamma-point per-atom state is kept for EigenHead, which needs per-atom
        # features to build a Hamiltonian and cannot work from the pooled vector.
        self.last_atom_h = re_g[:, 0]

        if not self.k_chunk or K + 1 <= self.k_chunk:
            re = h0[:, None, :].expand(nat, K + 1, self.width).contiguous()
            im = torch.zeros_like(re)
            re, im = _messages(k_all, re, im)
            h = _invariants(re, im, kl_cat if self.use_symm else None, inv_g)
            return h[:, 1:], h_struct

        # Chunked pass over the k columns (Gamma already handled above): mathematically
        # identical, memory bounded by the chunk.
        outs = []
        for s in range(0, K, self.k_chunk):
            e = min(s + self.k_chunk, K)
            k_c = k_all[:, s + 1:e + 1]                    # +1: slot 0 was Gamma
            re_c = h0[:, None, :].expand(nat, e - s, self.width).contiguous()
            im_c = torch.zeros_like(re_c)
            re_c, im_c = _messages(k_c, re_c, im_c)
            outs.append(_invariants(re_c, im_c,
                                    kl_cat[:, s + 1:e + 1] if self.use_symm else None,
                                    inv_g))
        return torch.cat(outs, 1), h_struct


class RankSpinFeatures(nn.Module):
    """(rank, spin) -> a vector. The rank axis is a fixed 12 with VB/CB known at 5|6."""

    def __init__(self, width: int = 32, n_spin: int = 2):
        super().__init__()
        self.rank = nn.Embedding(N_BAND, width)
        self.spin = nn.Embedding(n_spin, width)
        # Two hand-set scalars: signed distance from the gap, and the conduction flag.
        # Both are functions of the output index, not of any label.
        d = (torch.arange(N_BAND) - VB0_RANK).float()
        self.register_buffer("extra", torch.stack(
            [d / N_BAND, (torch.arange(N_BAND) > VB0_RANK).float()], -1))
        self.dim = 2 * width + 2

    def forward(self, s: int) -> torch.Tensor:
        r = torch.arange(N_BAND, device=self.rank.weight.device)
        sp = self.spin(torch.full_like(r, s))
        return torch.cat([self.rank(r), sp, self.extra], -1)      # (B, dim)


class SplitHead(nn.Module):
    """E(s,k,b) = placement(h_struct,s,b) + dispersion(h(k),s,b), dispersion mean-free.

    The output is an absolute VBM-referenced energy. The split is how it is parameterised;
    it is not a demeaned target, which the spec forbids.

    SEGMENT-LOCAL variant (`seg_width > 0`, used with segment-local MaterialCode rows):
    both the demean and the placement become per (material, segment). The demean MUST be
    per segment for training/eval consistency -- whole segments are the training units
    (data.collate mode "whole_segs"), and a demean over whatever points happen to be in
    the batch would subtract a window-dependent constant no code can absorb. The placement
    MUST see the segment too, because a per-segment-mean-free dispersion has its per-
    segment constant cancelled by construction -- a placement shared across segments could
    then only carry ONE absolute level for the whole path, leaving every segment's own
    mean level unfittable. Conditioning the placement on the seg code (through a
    ZERO-INITIALISED projection, so step 0 of a warm start reproduces the shared-placement
    function exactly) restores exact fittability: placement(seg) absorbs each segment's
    level, dispersion carries the within-segment shape. Encoder-only evaluation runs the
    same branch with seg_code = 0 -- the "no code" point of the same place function.
    """

    def __init__(self, width: int = 128, hidden: int = 128, n_spin: int = 2,
                 seg_width: int = 0, demean: bool = True):
        super().__init__()
        self.rs = RankSpinFeatures(32, n_spin)
        self.place = _mlp(width + self.rs.dim + seg_width, hidden, hidden, 1)
        self.disp = _mlp(width + self.rs.dim, hidden, hidden, 1)
        self.seg_width = seg_width
        # demean=False: the placement branch carries the full absolute level and the
        # dispersion is NOT mean-reduced -- the pointwise-query formulation, where a
        # sample may be a SINGLE k-point (collate mode "single_k") and a path mean is
        # undefined. Warm-start compatible: no new parameters, only the forward differs.
        self.demean = demean
        if seg_width:
            self.seg_proj = nn.Linear(seg_width, width)
            nn.init.zeros_(self.seg_proj.weight)
            nn.init.zeros_(self.seg_proj.bias)

    def forward(self, h_k, h_struct, k_pad, n_spin_max: int,
                k_seg=None, seg_code=None):
        if self.seg_width > 0:
            if k_seg is None:
                raise KeyError("split head was built with segment placement but the "
                               "batch carries no `k_seg`; collate() must supply it")
            # Full fp32 for the segment branch. Two reasons, both measured rather than
            # stylistic: the per-segment mean must be exact at the meV scale the losses
            # care about (bf16 sums over hundreds of k-points lose it), and under autocast
            # the MLP outputs come out bf16, which torch.fft.rfft in the fft loss rejects
            # outright ("Unsupported dtype BFloat16" -- observed). The encoder above this
            # head still runs under autocast; this head is cheap in comparison.
            with torch.autocast(device_type=h_k.device.type, enabled=False):
                return self._forward(h_k.float(), h_struct.float(), k_pad, n_spin_max,
                                     k_seg,
                                     seg_code.float() if seg_code is not None else None)
        return self._forward(h_k, h_struct, k_pad, n_spin_max, None, None)

    def _forward(self, h_k, h_struct, k_pad, n_spin_max, k_seg, seg_code):
        # h_k: (M, K, W)   h_struct: (M, W)   -> (M, S, K, B)
        M, K, W = h_k.shape
        seg_mode = k_seg is not None
        if seg_mode:
            seg_in = self.seg_proj(seg_code if seg_code is not None else
                                   torch.zeros(M, K, self.seg_width,
                                               device=h_k.device, dtype=h_k.dtype))
        outs = []
        for s in range(n_spin_max):
            rs = self.rs(s)                                       # (B, D)
            B = rs.shape[0]
            if seg_mode:
                ps = torch.cat([h_struct[:, None, None, :].expand(M, K, B, W),
                                rs[None, None].expand(M, K, B, -1),
                                seg_in[:, :, None, :].expand(M, K, B, -1)], -1)
                place = self.place(ps).squeeze(-1)                # (M, K, B)
            else:
                ps = torch.cat([h_struct[:, None, :].expand(M, B, W),
                                rs[None].expand(M, B, -1)], -1)
                place = self.place(ps).squeeze(-1)[:, None, :]    # (M, 1, B)

            ds = torch.cat([h_k[:, :, None, :].expand(M, K, B, W),
                            rs[None, None].expand(M, K, B, -1)], -1)
            disp = self.disp(ds).squeeze(-1)                      # (M, K, B)
            if not self.demean:
                mu = torch.zeros_like(disp)
            elif seg_mode:
                mu = _seg_mean(disp, k_seg, k_pad)                # (M, K, B)
            else:
                # Mean-free over the material's OWN valid k slots, so padding cannot shift it.
                w = k_pad.to(disp.dtype)[..., None]
                mu = (disp * w).sum(1, keepdim=True) / w.sum(1, keepdim=True).clamp(min=1)
            outs.append(place + disp - mu)
        return torch.stack(outs, 1)                               # (M, S, K, B)


def _seg_mean(disp: torch.Tensor, k_seg: torch.Tensor, k_pad: torch.Tensor) -> torch.Tensor:
    """Mean of `disp` over the VALID k of each (material, segment) group, computed in
    float32 (autocast bf16 sums over hundreds of points would lose the meV-level
    structure the loss cares about).

    Padded slots carry k_seg == -1, clamped onto group 0 with zero weight, so they cannot
    shift any mean. Whole segments are guaranteed by the samplers -- training uses
    data.collate mode "whole_segs" and evaluation always scores the full actual path --
    so the train-time and eval-time means cover exactly the same points of a segment.
    """
    M, K, B = disp.shape
    nseg = int(k_seg.max().item()) + 1
    key = (torch.arange(M, device=disp.device)[:, None] * nseg
           + k_seg.clamp(min=0)).reshape(-1)
    w = k_pad.reshape(-1, 1).to(torch.float32)                    # (M*K, 1)
    d = disp.reshape(-1, B).to(torch.float32)
    sums = torch.zeros(M * nseg, B, device=disp.device, dtype=torch.float32)
    cnt = torch.zeros(M * nseg, 1, device=disp.device, dtype=torch.float32)
    sums.index_add_(0, key, d * w)
    cnt.index_add_(0, key, w)
    mu = (sums / cnt.clamp(min=1))[key]
    return mu.reshape(M, K, B).to(disp.dtype)


class SingleHead(nn.Module):
    """One shared function (h(k), rank, spin) -> E. The spec-literal control arm."""

    def __init__(self, width: int = 128, hidden: int = 128, n_spin: int = 2):
        super().__init__()
        self.rs = RankSpinFeatures(32, n_spin)
        self.net = _mlp(width + self.rs.dim, hidden, hidden, 1)

    def forward(self, h_k, h_struct, k_pad, n_spin_max: int):
        M, K, W = h_k.shape
        outs = []
        for s in range(n_spin_max):
            rs = self.rs(s)
            B = rs.shape[0]
            x = torch.cat([h_k[:, :, None, :].expand(M, K, B, W),
                           rs[None, None].expand(M, K, B, -1)], -1)
            outs.append(self.net(x).squeeze(-1))
        return torch.stack(outs, 1)


class MaterialCode(nn.Module):
    """A free learnable vector per training material, added to the encoder's output.

    This is a DIAGNOSTIC, not a deployable model: an index into a lookup table cannot be
    evaluated on a material the table has never seen, so anything using it generalises by
    definition to nothing. Its purpose is to split one question into two.

    If the model cannot fit its training set, the failure is in exactly one of two places:
    the ENCODER cannot map 235 structures to sufficiently distinct codes, or the HEAD cannot
    turn a distinct code into 12 correct bands at every k. Adding a free code per material
    removes the encoder from the first of those, so:

      fits with the code, not without   -> the encoder is the bottleneck. Fix its features,
                                           its depth, or its cutoff; the head is fine.
      still cannot fit with the code    -> the head is the bottleneck, and no amount of
                                           encoder work will help.

    The code is added rather than concatenated so the head's input width is unchanged and
    the with/without comparison is otherwise exactly the same network.

    SEGMENT-LOCAL codes (`n_seg_slots > 0`) are the per-material code split one level
    finer: one independent width-vector per (material, k-path segment), added to h_k
    INSTEAD of the flat code. The flat table keeps feeding h_struct (the placement term
    and the Gamma slot), so per-segment capacity goes entirely into the dispersion -- the
    part whose kinks at high-symmetry junction points (band reordering across degeneracies,
    worst in metals) are exactly what a single code shared by all ~10-17 segments of a
    path could not fit. Two k-points at a duplicated junction (identical kfrac, stored
    once per adjacent segment) deterministically receive the LATER segment's code (collate's
    overwrite order), so predictions at the same physical k can momentarily differ there
    where the ground truth is identical -- accepted, and pulled together by the shared
    labels. With the broadcast warm start (code_seg[m, s] = emb[m], see
    band_overfit/train.py) the step-0 function is exactly the flat-code model's function.
    """

    def __init__(self, n_material: int, width: int, n_seg_slots: int = 0):
        super().__init__()
        self.emb = nn.Embedding(n_material, width)
        nn.init.normal_(self.emb.weight, std=0.1)
        self.n_seg_slots = n_seg_slots
        self._warned_seg = False
        if n_seg_slots:
            # Flattened (n_material, n_seg_slots, width) table; row index m * n_seg_slots + s.
            self.code_seg = nn.Embedding(n_material * n_seg_slots, width)
            nn.init.normal_(self.code_seg.weight, std=0.1)

    def forward(self, h_k, h_struct, mat_id, k_seg=None):
        """Returns (h_k + code, h_struct + flat_code, per-k code or None). The third value
        is the (M, K, W) segment-code tensor in segment mode -- SplitHead's segment
        placement consumes it; None in flat mode."""
        c = self.emb(mat_id)                       # (M, W)
        if not self.n_seg_slots:
            return h_k + c[:, None, :], h_struct + c, None
        if k_seg is None:
            raise KeyError("material_code has segment codes but the batch carries no "
                           "`k_seg`; collate() must supply it")
        if not self._warned_seg and int(k_seg.max()) >= self.n_seg_slots:
            warnings.warn(f"k_seg max {int(k_seg.max())} >= n_seg_slots "
                          f"{self.n_seg_slots}; clamping onto the last slot (a material "
                          f"with more segments than slots)")
            self._warned_seg = True
        seg = k_seg.clamp(min=0, max=self.n_seg_slots - 1)   # padded slots are -1
        cs = self.code_seg(mat_id[:, None] * self.n_seg_slots + seg)   # (M, K, W)
        return h_k + cs, h_struct + c, cs


class EigenHead(nn.Module):
    """Bands as EIGENVALUES of a learned effective Hamiltonian, trained end-to-end.

    The motivation is a measurement, not an aesthetic preference. Every other head has to
    LEARN how energy varies with k, and the best of them reaches dispR 0.48 -- it emits
    roughly half the true dispersion amplitude. Under a tight-binding construction that
    variation is not learned at all, it is analytic:

        H(k) = sum_T H_T exp(2*pi*i k.T)        E(k) = eigenvalues of H(k)

    so band crossings, degeneracies and the smooth k-dependence come from the structure of the
    problem rather than from data. The 23.5% of labels that are exactly degenerate are
    automatic here; the MLP heads have to learn them.

    IMPORTANT: this is still end-to-end on band labels. The Hamiltonian is a LATENT layer and
    is never supervised -- no DFT Hamiltonians are needed. That distinction matters because
    predicting H as a target would need data we do not have, and would put an approximation
    error between the model and the answer.

    WHY A FIXED M x M HAMILTONIAN rather than one orbital per atom. Cost. eigvalsh is O(N^3)
    per k-point and this drop has up to 160 atoms and 930 k-points: at one orbital per atom the
    largest matrix is 160x160 and a single training step would be ~100 GFLOP of
    eigendecomposition. Pooling the atoms into M effective orbitals (M=16 by default) makes the
    cost fixed and negligible while keeping the Bloch phases exact -- the k-dependence comes
    from the REAL cell shifts T on the real edges, which is the part that matters.

    Degeneracy and gradients: only EIGENVALUES are needed, never eigenvectors. Eigenvalue
    gradients are well-behaved where eigenvectors are not, which is why this is safe at the
    exact degeneracies that fill this dataset. A tiny orbital-indexed diagonal offset breaks
    exact ties so `eigvalsh` backward cannot see a perfectly repeated eigenvalue.
    """

    def __init__(self, width: int = 128, n_orb: int = 16, n_spin: int = 2,
                 hidden: int = 128, rank: int = 4):
        super().__init__()
        if n_orb < N_BAND:
            raise ValueError(f"n_orb={n_orb} < {N_BAND}: cannot select {N_BAND} bands")
        self.n_orb = n_orb
        self.rank = rank
        # Each atom gets `rank` orbital-weight vectors rather than one. The hopping block is
        # then a sum of `rank` outer products per edge instead of a single rank-1 term.
        #
        # THIS IS THE FIX FOR THE FIRST ATTEMPT. With one weight vector and one scalar per
        # edge, H's hopping part is a sum of rank-1 terms all built from the SAME per-atom
        # vector, which is far too constrained -- a real tight-binding hopping is a matrix
        # over orbital pairs, not a scalar. That version scored 1.76% against the split
        # head's 9.48%, and no amount of extra width helped (eig_w512: 1.31%), which is what
        # a representational ceiling rather than an optimisation problem looks like.
        self.assign = _mlp(width, hidden, n_orb * rank)
        self.edge_strength = _mlp(width * 2 + 4, hidden, rank * n_spin)
        self.onsite = _mlp(width, hidden, n_orb * n_spin)
        self.scale = _mlp(width, hidden, n_spin)
        self.offset = _mlp(width, hidden, n_spin)
        self.n_spin = n_spin
        # Evenly spaced diagonal offsets, at FIXED SPACING rather than a fixed range. The
        # learned hopping block is rank-deficient at initialisation and LAPACK fails outright
        # on repeated eigenvalues; spreading the diagonal guarantees n_orb distinct starting
        # eigenvalues. Fixed spacing keeps the conditioning independent of n_orb -- a fixed
        # [-1, 1] range put neighbouring levels 0.087 apart at n_orb=24 and eigvalsh failed
        # again.
        spacing = 0.15
        self.register_buffer(
            "spread",
            (torch.arange(n_orb, dtype=torch.float64) - (n_orb - 1) / 2) * spacing)

    def forward(self, h_k, h_struct, k_pad, n_spin_max: int, *, ctx: dict):
        """ctx carries what a Hamiltonian needs and a pooled embedding cannot supply:
        per-atom states, the edge list, integer cell shifts, and the k-points."""
        atom = ctx["atom_h"]                       # (nat, W) per-atom features
        src, dst = ctx["edge_src"], ctx["edge_dst"]
        shift, evec = ctx["edge_shift"], ctx["edge_vec"]
        kfrac = ctx["kfrac"]                       # (M, K, 3)
        abatch, ebatch = ctx["atom_batch"], ctx["edge_batch"]
        Mm, K = kfrac.shape[:2]
        P = self.n_orb

        # Per-atom orbital weights, softmax so each atom distributes unit weight over the M
        # effective orbitals -- this is a pooling, not an arbitrary projection.
        # (nat, rank, P): `rank` independent orbital-weight vectors per atom, each a softmax
        # so it is a genuine soft assignment over the P effective orbitals.
        w = torch.softmax(self.assign(atom).view(-1, self.rank, P), dim=-1)

        r = evec.norm(dim=-1, keepdim=True)
        edge_feat = torch.cat([atom[src], atom[dst], r, evec / r.clamp(min=1e-6)], -1)
        strength = self.edge_strength(edge_feat).view(-1, self.rank, self.n_spin)

        # Bloch phase on every edge, from the REAL integer cell shift.
        phase = 2 * np.pi * (shift[:, None, :] * kfrac[ebatch]).sum(-1)   # (E, K)
        cos, sin = torch.cos(phase), torch.sin(phase)

        out = []
        for s in range(n_spin_max):
            si = min(s, self.n_spin - 1)
            # H(k)[m,n] = sum_edges w_src[m] w_dst[n] strength * exp(i phase)
            # Sum of `rank` outer products per edge: H_hop[m,n] = sum_r s_r w^r_src[m] w^r_dst[n].
            # einsum over the rank axis, so the hopping block has rank up to `self.rank`
            # instead of 1.
            ws, wd = w[src], w[dst]                               # (E, rank, P)
            amp = torch.einsum("er,erm,ern->emn", strength[:, :, si], ws, wd)  # (E, P, P)
            Hre = torch.zeros(Mm, K, P, P, device=atom.device, dtype=atom.dtype)
            Him = torch.zeros_like(Hre)
            contrib_re = amp[:, None] * cos[..., None, None]      # (E, K, P, P)
            contrib_im = amp[:, None] * sin[..., None, None]
            Hre.index_add_(0, ebatch, contrib_re)
            Him.index_add_(0, ebatch, contrib_im)

            # On-site terms are k-independent and go on the diagonal.
            on = _scatter_mean(self.onsite(atom).view(-1, P, self.n_spin)[..., si],
                               abatch, Mm)                        # (M, P)
            idx = torch.arange(P, device=atom.device)
            Hre[:, :, idx, idx] = Hre[:, :, idx, idx] + on[:, None, :]

            # Hermitian by construction, so eigenvalues are real.
            H = torch.complex(Hre, Him)
            H = 0.5 * (H + H.conj().transpose(-1, -2))
            # The hopping block is a sum of rank-1 outer products of softmax weights, so it
            # is badly rank-deficient early in training and LAPACK fails to converge on the
            # repeated eigenvalues ("too many repeated eigenvalues", error code 1). float64
            # plus a real spread of diagonal offsets fixes it: the offsets are O(1) rather
            # than the O(1e-4) tie-break that softmax weights immediately shrink below
            # numerical resolution. Cast back afterwards so the rest of the graph stays fp32.
            H = H.to(torch.complex128)
            H = H + torch.diag_embed(self.spread.to(H.dtype)).expand_as(H)
            ev = torch.linalg.eigvalsh(H).to(atom.dtype)          # (M, K, P), ascending

            # Take the middle N_BAND eigenvalues. The model is free to arrange its spectrum
            # so the physical window lands there; a fixed slice keeps this differentiable,
            # whereas selecting by a predicted index would not be.
            lo = (P - N_BAND) // 2
            band = ev[..., lo:lo + N_BAND]                        # (M, K, B)

            sc = self.scale(h_struct)[:, si][:, None, None]
            of = self.offset(h_struct)[:, si][:, None, None]
            out.append(band * sc + of)
        return torch.stack(out, 1)                                # (M, S, K, B)


class SeqSplitHead(nn.Module):
    """SplitHead plus self-attention ACROSS the k-path, so k-points can see each other.

    THE GAP THIS FILLS. Every head in this file so far maps h(k) -> E independently at each
    k-point: the MLP is applied pointwise and nothing couples neighbouring k. Smoothness and
    crossings therefore have to arrive entirely through h(k) itself, i.e. through the Bloch
    phases, and the measured symptom is that the model emits ~12 mutually parallel curves
    (crossing recall 0.048 against a true median of 84 crossings per material).

    Bandformer (arXiv:2411.16483v2) treats the band structure as a SEQUENCE along the k-path
    and runs transformer self-attention over it, which is the one structural idea in that paper
    we had not borrowed. Attention lets the value at k depend on the whole segment, which is
    what a smooth, correctly-crossing band needs.

    WHAT IS ADAPTED RATHER THAN COPIED:

    * Attention is masked to run WITHIN a path segment, never across a break. Our paths carry
      genuine discontinuities (`path_break_before`); letting k-points attend across one would
      invent a relationship the physics does not have.
    * Padding is masked out too, since K varies 50..930 across a batch.
    * The placement/dispersion split is kept, because it is measured to matter here (the
      single-head arm scores WORSE than the flat-band line) and Bandformer independently
      arrived at the same factorisation.

    Positional information is the k-path coordinate itself rather than an index, so the model
    sees actual distances in reciprocal space and a non-uniformly sampled path is handled
    correctly.
    """

    def __init__(self, width: int = 128, hidden: int = 128, n_spin: int = 2,
                 n_head: int = 4, n_layer: int = 2):
        super().__init__()
        self.rs = RankSpinFeatures(32, n_spin)
        self.place = _mlp(width + self.rs.dim, hidden, hidden, 1)
        self.kpos = _mlp(3, width, width)
        layer = nn.TransformerEncoderLayer(
            d_model=width, nhead=n_head, dim_feedforward=hidden * 2,
            batch_first=True, norm_first=True, dropout=0.0)
        self.seq = nn.TransformerEncoder(layer, num_layers=n_layer)
        self.disp = _mlp(width + self.rs.dim, hidden, hidden, 1)

    def forward(self, h_k, h_struct, k_pad, n_spin_max: int, *, ctx: dict | None = None):
        M, K, W = h_k.shape
        # Attention mask: a k-point may attend only to k-points of the SAME segment. Built
        # from a per-k segment id supplied by collate; without it, attention would smooth
        # across path breaks.
        seg_id = None if ctx is None else ctx.get("k_seg")
        if seg_id is not None:
            same = seg_id[:, :, None] == seg_id[:, None, :]          # (M, K, K)
            attn_mask = ~(same & k_pad[:, None, :] & k_pad[:, :, None])
            # A fully-masked row makes softmax produce NaN; allow self-attention there.
            eye = torch.eye(K, dtype=torch.bool, device=h_k.device)[None]
            attn_mask = attn_mask & ~eye
            attn_mask = attn_mask.repeat_interleave(self.seq.layers[0].self_attn.num_heads, 0)
        else:
            attn_mask = None

        h = h_k + self.kpos(ctx["kfrac"]) if ctx is not None and "kfrac" in ctx else h_k
        h = self.seq(h, mask=attn_mask, src_key_padding_mask=~k_pad)
        h = torch.nan_to_num(h)

        outs = []
        for s in range(n_spin_max):
            rs = self.rs(s)
            B = rs.shape[0]
            ps = torch.cat([h_struct[:, None, :].expand(M, B, W),
                            rs[None].expand(M, B, -1)], -1)
            place = self.place(ps).squeeze(-1)[:, None, :]
            ds = torch.cat([h[:, :, None, :].expand(M, K, B, W),
                            rs[None, None].expand(M, K, B, -1)], -1)
            disp = self.disp(ds).squeeze(-1)
            w = k_pad.to(disp.dtype)[..., None]
            mu = (disp * w).sum(1, keepdim=True) / w.sum(1, keepdim=True).clamp(min=1)
            outs.append(place + disp - mu)
        return torch.stack(outs, 1)


class BandModel(nn.Module):
    def __init__(self, encoder: nn.Module, head: nn.Module,
                 material_code: MaterialCode | None = None):
        super().__init__()
        self.encoder = encoder
        self.head = head
        self.material_code = material_code

    def forward(self, view: dict, n_spin_max: int = 2,
                k_shuffle: torch.Generator | None = None) -> torch.Tensor:
        h_k, h_struct = self.encoder(view, k_shuffle)
        seg_code = None
        if self.material_code is not None:
            if "material_index" not in view:
                raise KeyError("material_code is enabled but the batch carries no "
                               "`material_index`; collate() must supply it")
            if k_shuffle is not None and self.material_code.n_seg_slots:
                # k_shuffle permutes h_k's k-order but not view["k_seg"], so a per-segment
                # gather would attach codes to the wrong segments. Only the evaluate.py
                # ablation paths ever pass k_shuffle; training never does.
                raise ValueError("k_shuffle is incompatible with segment-local codes")
            h_k, h_struct, seg_code = self.material_code(
                h_k, h_struct, view["material_index"], view.get("k_seg"))
        if isinstance(self.head, SeqSplitHead):
            # Attention over the k sequence needs the segment ids (to mask path breaks) and
            # the k coordinates (as positional information in real reciprocal-space units,
            # so a non-uniformly sampled path is handled correctly).
            kf = view["kfrac"]
            if k_shuffle is not None:
                Mm, K = kf.shape[:2]
                perm = torch.stack([torch.randperm(K, generator=k_shuffle, device=kf.device)
                                    for _ in range(Mm)])
                kf = torch.gather(kf, 1, perm[..., None].expand(-1, -1, 3))
            if getattr(self.encoder, "kill_k", False):
                kf = torch.zeros_like(kf)
            return self.head(h_k, h_struct, view["k_pad"], n_spin_max,
                             ctx={"k_seg": view.get("k_seg"), "kfrac": kf})
        if isinstance(self.head, EigenHead):
            # This head builds a Hamiltonian, so it needs the graph itself rather than a
            # pooled embedding. kfrac is taken from the view AFTER any k_shuffle the encoder
            # applied would have been -- so it is re-shuffled here identically, otherwise the
            # ablation would only affect the encoder and the head would still see true k,
            # which would silently invalidate the control.
            kfrac = view["kfrac"]
            if k_shuffle is not None:
                Mm, K = kfrac.shape[:2]
                perm = torch.stack([torch.randperm(K, generator=k_shuffle,
                                                   device=kfrac.device)
                                    for _ in range(Mm)])
                kfrac = torch.gather(kfrac, 1, perm[..., None].expand(-1, -1, 3))
            if getattr(self.encoder, "kill_k", False):
                kfrac = torch.zeros_like(kfrac)
            ctx = {
                "atom_h": self.encoder.last_atom_h,
                "edge_src": view["edge_src"], "edge_dst": view["edge_dst"],
                "edge_shift": view["edge_shift"], "edge_vec": view["edge_vec"],
                "edge_batch": view["edge_batch"], "atom_batch": view["atom_batch"],
                "kfrac": kfrac,
            }
            return self.head(h_k, h_struct, view["k_pad"], n_spin_max, ctx=ctx)
        if isinstance(self.head, SingleHead):
            return self.head(h_k, h_struct, view["k_pad"], n_spin_max)
        # SplitHead: thread the segment info its segment placement/demean needs (a no-op
        # for models without segment codes -- the head then runs the shared-placement
        # branch, bit-identical to its previous behaviour).
        return self.head(h_k, h_struct, view["k_pad"], n_spin_max,
                         k_seg=view.get("k_seg"), seg_code=seg_code)


def build_model(head: str = "split", width: int = 128, n_layer: int = 4,
                cutoff: float = 6.0, ablation: str = "full",
                n_material: int = 0, hidden: int = 0,
                mace_dim: int = 0, n_orb: int = 16,
                n_head: int = 4, n_seq_layer: int = 2,
                eig_rank: int = 4, edge_dir: str = "cart",
                n_categorical: int = N_CATEGORICAL,
                use_symm: bool = False,
                n_seg_slots: int = 0,
                grad_checkpoint: bool = False,
                k_chunk: int = 0) -> BandModel:
    enc = BlochGraphEncoder(width, n_layer, cutoff=cutoff, kill_k=(ablation == "no_k"),
                            mace_dim=mace_dim, edge_dir=edge_dir,
                            n_categorical=n_categorical, use_symm=use_symm,
                            grad_checkpoint=grad_checkpoint, k_chunk=k_chunk)
    if head == "eigen":
        h = EigenHead(width, n_orb=n_orb, hidden=hidden or width, rank=eig_rank)
    elif head == "seq":
        h = SeqSplitHead(width, hidden or width, n_head=n_head, n_layer=n_seq_layer)
    elif head == "single":
        h = SingleHead(width, hidden or width)
    elif head == "split_point":
        h = SplitHead(width, hidden or width, demean=False)
    else:
        h = SplitHead(width, hidden or width,
                      seg_width=width if n_seg_slots else 0)
    code = (MaterialCode(n_material, width, n_seg_slots=n_seg_slots)
            if n_material else None)
    return BandModel(enc, h, code)
