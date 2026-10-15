"""Encoders and heads for the band2 routes.

The organising choice is where k enters.

`BlochGraphEncoder` puts it in the message passing. Every edge carries the integer cell
shift T it crossed, and its message is multiplied by exp(2*pi*i k.T) before aggregation.
That is the tight-binding construction -- H(k) = sum_T H_T exp(2*pi*i k.T) -- so k-dependence
is architectural rather than something the model has to discover, and the encoder returns a
DIFFERENT embedding at every k-point of the path. Spec section 3.4 asks for exactly this and
rules out the alternative of concatenating three k-coordinates after a global pool.

`LLMBandEncoder` is the alternative arm, and it is the ruled-out one on purpose: a frozen
Qwen3 reads the structure as text and produces one k-independent vector, which is then
modulated by Fourier features of k. Comparing the two is the point -- if the text arm matches
the Bloch arm, the phase machinery bought nothing; if it does not, that is the measurement.

Both encoders expose the same interface:

    forward(view) -> (h_k, h_struct)      h_k: (M, K, W)   h_struct: (M, W)

`h_struct` is the Gamma-point pass. At k=0 every phase is 1 and the Bloch encoder degenerates
to an ordinary invariant GNN, so this costs one extra k slot and is genuinely k-independent --
unlike pooling h(k) over the sampled window, which would make "placement" depend on which
k-points the sampler happened to draw.

TWO HEADS, and the difference between them is the whole experiment.

`SingleHead` is spec-literal: one function (h(k), rank, spin) -> E.

`SplitHead` factorises E = placement(h_struct, rank, spin) + dispersion(h(k), rank, spin),
with the dispersion branch explicitly zero-meaned over the sampled k. The reason is measured,
not stylistic. Under `energy_rank_at_each_k` the eigenvalues are re-sorted at every k, so a
level can never move past its neighbour: over all 2,247,610 labels the between-material
placement spread is 3.4257 eV while the deviation from a band's own k-mean is 0.0881 eV -- a
39x handicap, and the two quantities are what the single head has to learn jointly from one
output. Factorising them means the placement branch cannot absorb dispersion and the
dispersion branch structurally cannot emit a k-mean offset.

The rank coordinate is the OUTPUT index 0..B-1, not a label. Spec section 4 forbids
`target_band_indices_zero_based` -- which ranks carry a label, i.e. where the -10..+5 eV
window sits on the axis -- and that never enters here: a head emits a value at every rank in
[0, B) and the mask is applied afterwards, in the loss. `nelec` IS a legal input, so the
rank features are measured from nelec/2, which is where the occupied/empty boundary sits.
Frequencies are log-spaced up to ~3 rad/rank so ADJACENT integer ranks are resolvable; a
basis too coarse to separate band n from band n+1 was what voided the previous round's second
pass (see `ValueDecoder` in exp/band/models.py).
"""
from __future__ import annotations

import numpy as np
import torch
import torch.nn as nn

from exp.band.models import RBF, FiLM, FourierK, RunningStandardise
from exp.band2.features import CATEGORICAL_FIELDS, N_ELEM, N_NUMERIC


def _mlp(*dims: int, out_act: bool = False) -> nn.Sequential:
    layers: list[nn.Module] = []
    for a, b in zip(dims[:-1], dims[1:]):
        layers += [nn.Linear(a, b), nn.SiLU()]
    if not out_act:
        layers = layers[:-1]
    return nn.Sequential(*layers)


def _scatter_mean(src: torch.Tensor, index: torch.Tensor, n: int) -> torch.Tensor:
    """Mean of `src` rows grouped by `index`, over the leading dimension."""
    out = src.new_zeros((n, *src.shape[1:]))
    out.index_add_(0, index, src)
    cnt = src.new_zeros(n).index_add_(0, index, torch.ones_like(index, dtype=src.dtype))
    return out / cnt.clamp(min=1).reshape(-1, *([1] * (src.dim() - 1)))


# --------------------------------------------------------------------------------------
# settings
# --------------------------------------------------------------------------------------

class SettingsEncoder(nn.Module):
    """DFT run settings -> one vector, with the known-mask carried alongside every value.

    Numerics arrive as (value*known, known) pairs and categoricals as tokens with <unknown>
    at index 0, so a field that is null in the drop contributes a learned "I was not told"
    embedding rather than a plausible-looking default. On this drop that is most of them --
    xc_functional, symmetry, electrostatics and eight others are null in all 600 records --
    and the columns are kept so the same weights load against a drop where they are not.
    """

    def __init__(self, width: int = 128):
        super().__init__()
        self.embeds = nn.ModuleList([nn.Embedding(n, width) for n in CATEGORICAL_FIELDS.values()])
        self.num = _mlp(2 * N_NUMERIC, width, width)
        self.out = nn.Sequential(nn.Linear(width, width), nn.SiLU(), nn.LayerNorm(width))

    def forward(self, values: torch.Tensor, known: torch.Tensor,
                tokens: torch.Tensor) -> torch.Tensor:
        x = self.num(torch.cat([values * known, known], -1))
        for i, emb in enumerate(self.embeds):
            x = x + emb(tokens[:, i])
        return self.out(x)


# --------------------------------------------------------------------------------------
# Bloch message passing
# --------------------------------------------------------------------------------------

class BlochLayer(nn.Module):
    """One complex message-passing step with a Bloch phase on every edge.

    Node states are complex, carried as two real channels. The linear maps have real weights
    and are applied identically to both channels, which is a complex-linear map; the only
    thing that mixes them is the phase rotation, so the complex structure means what it says.
    The nonlinearity is modReLU -- it acts on the modulus and leaves the phase alone -- for
    the same reason: a plain ReLU on (re, im) separately would tie the activation pattern to
    the arbitrary choice of phase origin.
    """

    def __init__(self, width: int, edge_dim: int):
        super().__init__()
        self.msg = nn.Linear(width, width, bias=False)
        self.gate = _mlp(edge_dim, width, width)
        self.upd = nn.Linear(width, width, bias=False)
        self.mix = nn.Linear(2 * width, width)
        self.bias = nn.Parameter(torch.zeros(width))
        # Learnable post-residual gain, applied AFTER rescaling (re, im) to unit RMS
        # magnitude across the width channels -- see the norm comment in forward() for
        # why this exists. Initialised to 1 so a fresh model starts equivalent to
        # "rescale to unit RMS", the least arbitrary starting point.
        self.norm_gain = nn.Parameter(torch.ones(1))

    def forward(self, re, im, src, dst, gate_in, cos, sin, n_atom):
        # re/im: (nat, K, W)   gate_in: (E, edge_dim)   cos/sin: (E, K)
        g = self.gate(gate_in)[:, None, :]        # (E, 1, W)
        m_re = self.msg(re[dst]) * g
        m_im = self.msg(im[dst]) * g
        c, s = cos[..., None], sin[..., None]           # (E, K, 1)
        a_re = torch.zeros_like(re).index_add_(0, src, m_re * c - m_im * s)
        a_im = torch.zeros_like(im).index_add_(0, src, m_re * s + m_im * c)
        cnt = re.new_zeros(n_atom).index_add_(0, src, torch.ones_like(src, dtype=re.dtype))
        cnt = cnt.clamp(min=1)[:, None, None]
        re = re + self.upd(a_re / cnt)
        im = im + self.upd(a_im / cnt)
        # Post-residual complex RMS norm. The residual accumulation above (`re = re +
        # ...`) has no normalisation across the n_layer stacked BlochLayers, and measured
        # on a real checkpoint this compounds ~100x PER LAYER: |re| went 1.4e4 -> 3.1e17
        # over 8 layers on one real (high-symmetry, sg=223) material -- close enough to
        # bf16's ~3.4e38 ceiling that a slightly-more-trained checkpoint pushed it past
        # the edge, and every downstream value (mag, modReLU's scale, the final
        # prediction) became inf/nan. Rescaling (re, im) to unit RMS magnitude over the
        # width axis -- a SCALAR per (atom, k), multiplying both channels identically --
        # fixes this while changing nothing else that matters: it cannot alter phase
        # (both channels scale together) or the RELATIVE magnitude across width channels
        # (only their common scale moves), and `norm_gain` (init 1) gives the model back
        # the ability to choose a different absolute scale if that turns out to matter,
        # rather than hard-locking it.
        rms = torch.sqrt((re * re + im * im).mean(dim=-1, keepdim=True) + 1e-8)
        norm_scale = self.norm_gain / rms.clamp(min=1e-6)
        re = re * norm_scale
        im = im * norm_scale
        # modReLU: rescale by a learned gate on the modulus, phase untouched.
        mag = torch.sqrt(re * re + im * im + 1e-8)
        # Clamped, not just epsilon-padded: `mag` sits near its 1e-8 floor whenever re/im
      # cancel to near-zero in every channel of an atom's aggregated message, which real
        # high-symmetry structures do trigger (observed: sg=223, a cubic Pm-3n cell, drove
     # this to a NaN in bf16 -- relu(mag+bias)/mag is a 0/(~0) division once mag is only
        # a few bf16 ULPs wide, regardless of self.bias). Clamping the DENOMINATOR keeps the
        # ratio finite and bounded (the modulus is unrescaled where it was already ~0, which
 # is the only sane fallback -- there is no gate signal to apply there anyway), while
        # leaving every normal-magnitude channel numerically identical to before.
        scale = torch.relu(mag + self.bias) / mag.clamp(min=1e-3)
        return re * scale, im * scale


class BlochGraphEncoder(nn.Module):
    """Structure + settings + k-path -> h(k) per k-point, and h_struct at Gamma."""

    def __init__(self, width: int = 128, n_layer: int = 4, n_rbf: int = 32,
                 cutoff: float = 6.0, kill_k: bool = False):
        super().__init__()
        self.width = width
        self.kill_k = kill_k            # the `no-k` ablation of spec section 11
        self.elem = nn.Embedding(N_ELEM, width)
        self.scalar = _mlp(2, width, width)
        self.settings = SettingsEncoder(width)
        self.rbf = RBF(n_rbf, cutoff)
        edge_dim = n_rbf + 3
        self.layers = nn.ModuleList([BlochLayer(width, edge_dim) for _ in range(n_layer)])
        # The k-varying part of the node state is TINY next to the material-identity part --
        # measured at init, the across-k std of |h| is 1.5% of its total std, because the
        # residual connection in every layer carries the k-independent embedding straight
        # through. Feeding the invariants raw would hand the readout a 98.5% common direction
        # and a 1.5% signal, which is the same shape of problem RunningStandardise exists to
        # fix on the LLM side. So the Gamma-referenced difference goes in as its own block,
        # with its own LayerNorm to bring it up to unit scale. At Gamma the difference is
        # exactly zero, which also gives h_struct a clean "no dispersion" marker.
        self.delta_norm = nn.LayerNorm(2 * width)
        self.readout = nn.Sequential(nn.Linear(4 * width, width), nn.SiLU(),
                                     nn.Linear(width, width), nn.LayerNorm(width))

    def forward(self, v: dict) -> tuple[torch.Tensor, torch.Tensor]:
        nat = v["atom_z"].shape[0]
        M = v["n_band"].shape[0]
        s = self.settings(v["set_values"], v["set_known"], v["set_tokens"])   # (M, W)
        h0 = self.elem(v["atom_z"]) + self.scalar(v["atom_scalar"]) + s[v["atom_batch"]]

        # Gamma is prepended as k slot 0: at k=0 every phase is 1, so the same pass yields a
        # genuinely k-independent embedding without a second network.
        kfrac = v["kfrac"]
        k_all = torch.cat([torch.zeros_like(kfrac[:, :1]), kfrac], 1)         # (M, K+1, 3)
        if self.kill_k:
            k_all = torch.zeros_like(k_all)
        K1 = k_all.shape[1]

        phase = 2 * np.pi * (v["edge_shift"][:, None, :]
                             * k_all[v["edge_batch"]]).sum(-1)                # (E, K+1)
        cos, sin = torch.cos(phase), torch.sin(phase)

        r = v["edge_vec"].norm(dim=-1, keepdim=True)
        unit = v["edge_vec"] / r.clamp(min=1e-6)
        gate_in = torch.cat([self.rbf(r.squeeze(-1)), unit], -1)

        re = h0[:, None, :].expand(nat, K1, self.width).contiguous()
        im = torch.zeros_like(re)
        for layer in self.layers:
            re, im = layer(re, im, v["edge_src"], v["edge_dst"], gate_in, cos, sin, nat)

        # Two invariants, because they are invariant to different things: the per-atom
        # modulus survives any per-site phase convention, the modulus of the pooled complex
        # state does not but retains the interference between sites.
        mag_atom = _scatter_mean(torch.sqrt(re * re + im * im + 1e-8), v["atom_batch"], M)
        pr = _scatter_mean(re, v["atom_batch"], M)
        pi = _scatter_mean(im, v["atom_batch"], M)
        inv = torch.cat([mag_atom, torch.sqrt(pr * pr + pi * pi + 1e-8)], -1)
        h = self.readout(torch.cat([inv, self.delta_norm(inv - inv[:, :1])], -1))
        return h[:, 1:], h[:, 0]


class LLMBandEncoder(nn.Module):
    """Frozen Qwen3 + LoRA over a text serialisation; k enters only after the pool.

    This is the arm spec section 3.4 argues against, kept as the comparison. The text gives
    one vector per material and `FourierK` (cos/sin(2*pi k.R) over learned lattice
    translations R -- the Wannier basis, so periodic on the reciprocal lattice by
    construction) modulates it through FiLM. FiLM rather than concatenation because
    concatenation is what let the previous round's encoder collapse to a constant.
    """

    def __init__(self, model_dir: str, width: int = 128, lora_r: int = 16,
                 max_tokens: int = 1024):
        super().__init__()
        from exp.band.models import LLMEncoder
        self.llm = LLMEncoder(model_dir, width=width, lora_r=lora_r)
        self.settings = SettingsEncoder(width)
        self.kfeat = FourierK()
        n_k = self.kfeat.R_fixed.shape[0] * 2 + self.kfeat.R_free.shape[0] * 2
        self.k_in = _mlp(n_k, width, width, out_act=True)
        self.film = FiLM(width, width)
        self.out = nn.Sequential(nn.Linear(width, width), nn.SiLU(), nn.LayerNorm(width))
        self.width = width
        self.max_tokens = max_tokens
        self.kill_k = False

    def forward(self, v: dict) -> tuple[torch.Tensor, torch.Tensor]:
        dev = v["kfrac"].device
        tok = self.llm.tok(v["text"], return_tensors="pt", padding=True,
                           truncation=True, max_length=self.max_tokens)
        h_struct = self.llm({"input_ids": tok["input_ids"].to(dev),
                             "attention_mask": tok["attention_mask"].to(dev)})
        h_struct = h_struct.reshape(-1, self.width)
        h_struct = h_struct + self.settings(v["set_values"], v["set_known"], v["set_tokens"])
        k = torch.zeros_like(v["kfrac"]) if self.kill_k else v["kfrac"]
        kf = self.k_in(self.kfeat(k))                        # (M, K, W)
        h_k = self.out(self.film(kf, h_struct[:, None, :]))
        return h_k, h_struct


# --------------------------------------------------------------------------------------
# heads
# --------------------------------------------------------------------------------------

class RankFeatures(nn.Module):
    """Band rank 0..B-1 -> a feature vector, measured from the nelec/2 boundary.

    `top` is deliberately ~3 rad per rank: adjacent integer ranks must be distinguishable or
    the head emits the same energy for band n and band n+1, which is precisely the failure
    that flattened the previous round's overlays.
    """

    def __init__(self, n_freq: int = 32, top: float = 3.0):
        super().__init__()
        self.register_buffer("freq", torch.exp(torch.linspace(
            float(np.log(2 * np.pi / 1024)), float(np.log(top)), n_freq)))
        self.dim = 2 * n_freq + 3

    def forward(self, rank: torch.Tensor, n_band: torch.Tensor,
                nelec: torch.Tensor) -> torch.Tensor:
        # rank: (M, B) float. nelec: (M,) -- a legal input from input.parameters.
        centre = rank - (nelec / 2.0)[:, None]
        ang = centre[..., None] * self.freq
        extra = torch.stack([rank / n_band[:, None].clamp(min=1),
                             centre / 50.0,
                             torch.tanh(-centre / 4.0)], -1)
        return torch.cat([torch.cos(ang), torch.sin(ang), extra], -1)


class _RankConditioned(nn.Module):
    """(context vector per (M,S,K), rank features per (M,B)) -> energies (M,S,K,B)."""

    def __init__(self, width: int, rank_dim: int, hidden: int = 64, n_spin: int = 2):
        super().__init__()
        self.ctx = _mlp(width, hidden, hidden)
        self.spin = nn.Embedding(n_spin, hidden)
        self.film = FiLM(hidden, hidden)
        self.rank = _mlp(rank_dim, hidden, hidden, out_act=True)
        self.out = nn.Sequential(nn.Linear(hidden, hidden), nn.SiLU(), nn.Linear(hidden, 1))

    def forward(self, ctx: torch.Tensor, rank_feat: torch.Tensor,
                n_spin: int) -> torch.Tensor:
        # ctx: (M, K, W) -> (M, S, K, hidden);  rank_feat: (M, B, rank_dim)
        u = self.ctx(ctx)[:, None] + self.spin.weight[:n_spin][None, :, None, :]
        r = self.rank(rank_feat)                                  # (M, B, hidden)
        z = self.film(r[:, None, None, :, :], u[..., None, :])     # (M, S, K, B, hidden)
        return self.out(z).squeeze(-1)


class SingleHead(nn.Module):
    """Spec-literal: one function of (h(k), rank, spin)."""

    def __init__(self, width: int, hidden: int = 64):
        super().__init__()
        self.rank_feat = RankFeatures()
        self.body = _RankConditioned(width, self.rank_feat.dim, hidden)

    def forward(self, h_k, h_struct, rank, n_band, nelec, n_spin, k_mask):
        rf = self.rank_feat(rank, n_band, nelec)
        return self.body(h_k, rf, n_spin)


class SplitHead(nn.Module):
    """E = placement(h_struct) + dispersion(h(k)), the latter zero-meaned over sampled k.

    The zero-mean is enforced, not encouraged: the dispersion branch cannot express a k-mean
    offset at all, so the 3.43 eV placement signal has nowhere to go except the placement
    branch and cannot drown the 0.05 eV it is supposed to be modelling.
    """

    def __init__(self, width: int, hidden: int = 64):
        super().__init__()
        self.rank_feat = RankFeatures()
        self.placement = _RankConditioned(width, self.rank_feat.dim, hidden)
        self.dispersion = _RankConditioned(width, self.rank_feat.dim, hidden)

    def forward(self, h_k, h_struct, rank, n_band, nelec, n_spin, k_mask):
        rf = self.rank_feat(rank, n_band, nelec)
        base = self.placement(h_struct[:, None, :], rf, n_spin)        # (M, S, 1, B)
        d = self.dispersion(h_k, rf, n_spin)                           # (M, S, K, B)
        w = k_mask[:, None, :, None].to(d.dtype)
        d = d - (d * w).sum(2, keepdim=True) / w.sum(2, keepdim=True).clamp(min=1)
        return base + d


class BandModel(nn.Module):
    """Encoder + head, with the k-ablations of spec section 11 as switches."""

    def __init__(self, encoder: nn.Module, head: nn.Module):
        super().__init__()
        self.encoder = encoder
        self.head = head

    def forward(self, view: dict, k_shuffle: torch.Generator | None = None) -> torch.Tensor:
        v = dict(view)
        if k_shuffle is not None:
            # Permute the k-points WITHIN each material: the model still sees a real k-point
            # of this material, just the wrong one. Spec section 11's control for "did the
            # k-coordinate matter, or only the fact that some k was supplied".
            M, K = v["kfrac"].shape[:2]
            perm = torch.stack([torch.randperm(K, generator=k_shuffle, device=v["kfrac"].device)
                                for _ in range(M)])
            idx = perm[..., None].expand(M, K, 3)
            v["kfrac"] = v["kfrac"].gather(1, idx)
            v["kcart"] = v["kcart"].gather(1, idx)
        h_k, h_struct = self.encoder(v)

        Bmax = int(v["n_band"].max())
        rank = torch.arange(Bmax, device=h_k.device, dtype=h_k.dtype)
        rank = rank[None, :].expand(len(v["n_band"]), Bmax)
        # nelec is recovered from the settings vector, where it is column 3 scaled by 100.
        nelec = v["set_values"][:, 3] * 100.0
        n_spin = int(v["n_spin"].max())
        return self.head(h_k, h_struct, rank, v["n_band"], nelec, n_spin, v["k_mask"])


def build_model(encoder: str = "bloch", head: str = "split", width: int = 128,
                n_layer: int = 4, hidden: int = 64, llm_dir: str | None = None,
                kill_k: bool = False) -> BandModel:
    if encoder == "bloch":
        enc: nn.Module = BlochGraphEncoder(width=width, n_layer=n_layer, kill_k=kill_k)
    elif encoder == "llm":
        if llm_dir is None:
            raise ValueError("encoder='llm' needs llm_dir")
        enc = LLMBandEncoder(llm_dir, width=width)
        enc.kill_k = kill_k
    else:
        raise ValueError(f"unknown encoder {encoder!r}")
    if head == "single":
        hd: nn.Module = SingleHead(width, hidden)
    elif head == "split":
        hd = SplitHead(width, hidden)
    else:
        raise ValueError(f"unknown head {head!r}")
    return BandModel(enc, hd)
