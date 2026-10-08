"""Encoders and decoders for the band routes.

The split is the point: `encode(structure) -> h` runs ONCE per material, and
`decode(h, k, coord) -> value` runs per query. A material has ~155 k-points and ~40 bands
in window, so the decoder is called ~6000 times per structure pass; putting the expensive
part on the left of that ratio is what makes an LLM encoder affordable at all, and it is
also the only way the cross-band correlation survives a per-query parameterisation -- the
bands of one k-point are not independent predictions, they are different readings of one
shared h.

Two encoders, same interface:

  `GraphEncoder`   a small invariant message-passing network over the periodic neighbour
                   graph. Reads only interatomic distances and species, so it is
                   translation-, rotation- and permutation-invariant by construction
                   rather than by augmentation.
  `LLMEncoder`     a frozen Qwen3 reading the structure as text, with LoRA adapters, mean
                   pooled to the same h. This is the "large model with a regression head"
                   arm; at 143 materials the backbone is frozen because anything else
                   memorises the training set in a few hundred steps.

The decoder is shared by both so any difference between the two arms is the encoder.

k enters through Fourier features cos/sin(2*pi k.R) over lattice translations R. This is
not a generic positional encoding: E(k) is periodic on the reciprocal lattice and smooth,
and this basis is exactly the one a Wannier interpolation uses, so both properties are
architectural rather than something the model must infer from 143 examples.
"""

from __future__ import annotations

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F


# --------------------------------------------------------------------------------------
# shared pieces
# --------------------------------------------------------------------------------------

class FourierK(nn.Module):
    """cos/sin(2*pi k.R) for a learned set of lattice translations R.

    R is initialised on the integer lattice (the physical Wannier picture) and then left
    trainable, so the model can concentrate on the hopping range the data actually shows
    without losing the periodicity: for any integer R, k and k+G give identical features,
    which is the symmetry E(k) obeys.
    """

    def __init__(self, n_shell: int = 3, n_extra: int = 32):
        super().__init__()
        base = [np.array([i, j, k], float)
                for i in range(-n_shell, n_shell + 1)
                for j in range(-n_shell, n_shell + 1)
                for k in range(-n_shell, n_shell + 1)]
        base = np.stack([b for b in base if np.abs(b).sum() > 0])
        self.register_buffer("R_fixed", torch.tensor(base, dtype=torch.float32))
        self.R_free = nn.Parameter(torch.randn(n_extra, 3) * 1.5)

    @property
    def dim(self) -> int:
        return 2 * (self.R_fixed.shape[0] + self.R_free.shape[0])

    def forward(self, kfrac: torch.Tensor) -> torch.Tensor:
        R = torch.cat([self.R_fixed, self.R_free], dim=0)          # (nR, 3)
        phase = 2 * np.pi * (kfrac @ R.T)                          # (..., nR)
        return torch.cat([torch.cos(phase), torch.sin(phase)], dim=-1)


class RBF(nn.Module):
    """Gaussian radial basis with a smooth cutoff, for interatomic distances."""

    def __init__(self, n: int = 32, cutoff: float = 6.0):
        super().__init__()
        self.register_buffer("centres", torch.linspace(0.0, cutoff, n))
        self.gamma = (n / cutoff) ** 2
        self.cutoff = cutoff

    def forward(self, r: torch.Tensor) -> torch.Tensor:
        x = torch.exp(-self.gamma * (r[..., None] - self.centres) ** 2)
        env = 0.5 * (1 + torch.cos(np.pi * torch.clamp(r / self.cutoff, max=1.0)))
        return x * env[..., None]


class FiLM(nn.Module):
    """Condition a feature vector on h multiplicatively: x -> x * (1 + g(h)) + b(h).

    Why this and not concatenation. In the first sweep both encoders collapsed: the
    trained graph encoder emitted the SAME vector for every material (cross-material
    cosine similarity 1.0000, std across materials 1e-4), and swapping one material's
    embedding for another's changed test MAE by 0.0000 eV. The graph and LLM arms then
    scored identically to three decimals, because neither was reading the structure.

    Concatenation lets that happen. E(k, n) averaged over materials is a decent predictor
    on its own -- `global_band_mean` gets 1.109 eV -- so the decoder can zero the weights
    on the h block, fit the material-independent average, and no gradient ever reaches the
    encoder again; weight decay then flattens whatever h had learned. The collapse is a
    local minimum the architecture makes reachable.

    With FiLM, h scales the hidden features. A constant h forces a constant modulation on
    every material, which cannot fit materials with different band structures, so the
    collapsed state is no longer a place the loss can sit. The `1 +` keeps the identity
    available at initialisation so early training is not destabilised.
    """

    def __init__(self, width: int, hidden: int, init_scale: float = 0.1):
        super().__init__()
        self.to_gamma = nn.Linear(width, hidden)
        self.to_beta = nn.Linear(width, hidden)
        # SMALL but NOT zero. Zero-initialising these makes d(loss)/dh identically zero --
        # the gradient to h is W_gamma^T (g * x) + W_beta^T g -- so the encoder receives no
        # signal at all on the first step while weight decay keeps shrinking it, which is a
        # second, self-inflicted route to exactly the collapse this class exists to prevent.
        # It was measured: h_spread fell 0.0477 -> 0.0002 between steps 100 and 200.
        for lin in (self.to_gamma, self.to_beta):
            nn.init.normal_(lin.weight, std=init_scale)
            nn.init.zeros_(lin.bias)

    def forward(self, x: torch.Tensor, h: torch.Tensor) -> torch.Tensor:
        return x * (1 + self.to_gamma(h)) + self.to_beta(h)


class RunningStandardise(nn.Module):
    """Centre and scale a pooled LLM vector by its running cross-material statistics.

    Mean-pooled hidden states of a frozen Qwen3-0.6B over these structure texts have a
    cross-material `1 - cos` of 0.0095 (min pairwise cosine 0.964): every material lands
    in the same narrow cone, and the entire material signal is a ~1% perturbation on a
    shared direction. Last-token pooling is better at 0.053, still dominated by the common
    component. This is the usual anisotropy of decoder-only hidden states, not a property
    of the data.

    It makes the LLM arm a coin flip. Fold 0 R3 collapsed to h_spread 0.0000 by step 200
    while R2 -- same seed, same loss, same decoder -- stayed at 0.93. The projection has to
    amplify a 1% signal and suppress the 99% that carries nothing, and whether it manages
    that is luck.

    Subtracting the running mean removes the common direction before the projection sees
    it, so the surviving variation is the material. The count-based average is exact for
    the first `1/momentum` materials and an EMA afterwards, which matters because the
    statistics have to be usable from the first few steps and the LoRA adapters keep moving
    the backbone underneath them.
    """

    def __init__(self, dim: int, momentum: float = 0.01, eps: float = 1e-5):
        super().__init__()
        self.register_buffer("mean", torch.zeros(dim))
        self.register_buffer("var", torch.ones(dim))
        self.register_buffer("count", torch.zeros(()))
        self.momentum = momentum
        self.eps = eps

    def forward(self, p: torch.Tensor) -> torch.Tensor:
        if self.training:
            with torch.no_grad():
                self.count += 1
                w = 1.0 / torch.clamp(self.count, max=1.0 / self.momentum)
                d = p.detach().mean(0) - self.mean
                self.mean += w * d
                self.var += w * ((p.detach().mean(0) - self.mean) ** 2 - self.var)
        return (p - self.mean) / torch.sqrt(self.var + self.eps)


class PlacementHead(nn.Module):
    """(h, band coordinate) -> that band's mean energy over k. An auxiliary supervised task.

    Why the encoder needs one. The unsupervised variance floor forced h to differ between
    materials and it did -- cross-material cosine fell to 0.054, near-orthogonal -- but the
    embedding-swap test then showed predicting material A with material B's h was 0.086 eV
    BETTER. Forcing embeddings apart produced decorrelated noise, not information; the floor
    constrains the geometry of h and says nothing about its content.

    Band PLACEMENT is the strongest material-level signal in the drop: 1.22 eV of
    between-material spread, against 0.34 eV of dispersion. It is also directly supervised
    and cheap to compute from the same target block the main loss uses. Handing the encoder
    a short, honestly-labelled gradient path to it is a substantive reason for h to encode
    the material, which is what the floor was standing in for.

    Concatenation is deliberate here, unlike the decoder. The target varies by 1.22 eV
    across materials and h is the only route to that variation, so zeroing the h weights
    leaves a large irreducible loss -- the degenerate solution the FiLM docstring describes
    is not available to this head.
    """

    def __init__(self, width: int, n_coord_freq: int = 32, hidden: int = 256,
                 coord_scale: float = 256.0):
        super().__init__()
        self.register_buffer("cfreq",
                             torch.exp(torch.linspace(0, np.log(coord_scale), n_coord_freq)))
        self.net = nn.Sequential(
            nn.Linear(width + 2 * n_coord_freq + 2, hidden), nn.SiLU(),
            nn.Linear(hidden, hidden), nn.SiLU(), nn.Linear(hidden, 1))

    def forward(self, h: torch.Tensor, coord: torch.Tensor,
                scale: torch.Tensor | None = None) -> torch.Tensor:
        p = coord[:, None] * self.cfreq[None, :]
        sc = (torch.zeros_like(coord) if scale is None else scale)[:, None]
        cf = torch.cat([torch.sin(p), torch.cos(p), coord[:, None], sc], dim=-1)
        hh = h.reshape(1, -1).expand(coord.shape[0], -1)
        return self.net(torch.cat([hh, cf], dim=-1)).squeeze(-1)


class GraphEncoder(nn.Module):
    """Invariant message passing over the periodic neighbour graph -> one vector per material."""

    def __init__(self, n_elem: int = 100, width: int = 256, n_layers: int = 4,
                 n_rbf: int = 32, cutoff: float = 6.0):
        super().__init__()
        self.embed = nn.Embedding(n_elem, width)
        self.rbf = RBF(n_rbf, cutoff)
        self.msg = nn.ModuleList([
            nn.Sequential(nn.Linear(2 * width + n_rbf, width), nn.SiLU(),
                          nn.Linear(width, width))
            for _ in range(n_layers)])
        self.upd = nn.ModuleList([
            nn.Sequential(nn.Linear(2 * width, width), nn.SiLU(), nn.Linear(width, width))
            for _ in range(n_layers)])
        self.norm = nn.ModuleList([nn.LayerNorm(width) for _ in range(n_layers)])
        self.out = nn.Sequential(nn.Linear(2 * width, width), nn.SiLU(),
                                 nn.Linear(width, width))
        # normalising h removes the cheapest route to a constant embedding: shrinking it
        # toward zero. The encoder must still choose a DIRECTION per material, and the
        # h_spread probe in train.py reports whether it does.
        self.out_norm = nn.LayerNorm(width)
        self.width = width

    def forward(self, batch: dict) -> torch.Tensor:
        h = self.embed(batch["z"])
        e = self.rbf(batch["edge_len"])
        src, dst = batch["src"], batch["dst"]
        for msg, upd, ln in zip(self.msg, self.upd, self.norm):
            m = msg(torch.cat([h[src], h[dst], e], dim=-1))
            agg = torch.zeros_like(h).index_add_(0, src, m)
            h = ln(h + upd(torch.cat([h, agg], dim=-1)))
        # mean and max pooling: mean carries composition, max carries the presence of a
        # distinctive local environment that a mean over 34 atoms would dilute away
        return self.out_norm(self.out(torch.cat([h.mean(0), h.max(0).values], dim=-1)))


class LLMEncoder(nn.Module):
    """Frozen Qwen3 over a text serialisation, LoRA-adapted, mean-pooled to one vector.

    Frozen backbone is a decision, not a shortcut: with 143 materials a fully trainable
    0.6B model reaches zero training loss long before it generalises, and the interesting
    question is whether a pretrained language model carries any transferable prior about
    chemistry -- which only has an answer if it is not allowed to memorise.
    """

    def __init__(self, model_dir: str, width: int = 256, lora_r: int = 16,
                 dtype=torch.bfloat16):
        super().__init__()
        from transformers import AutoModel, AutoTokenizer
        self.tok = AutoTokenizer.from_pretrained(model_dir)
        self.backbone = AutoModel.from_pretrained(model_dir, dtype=dtype)
        self.backbone.requires_grad_(False)
        if lora_r > 0:
            from peft import LoraConfig, get_peft_model
            self.backbone = get_peft_model(self.backbone, LoraConfig(
                r=lora_r, lora_alpha=2 * lora_r, lora_dropout=0.05, bias="none",
                target_modules=["q_proj", "k_proj", "v_proj", "o_proj"]))
        hid = self.backbone.config.hidden_size
        # mean AND last token: the two disagree about how much material signal survives
        # (1 - cos of 0.0095 vs 0.053 measured on this drop), and the last position of a
        # causal model has attended over the whole structure while the mean has not.
        self.norm_in = RunningStandardise(2 * hid)
        self.proj = nn.Sequential(nn.Linear(2 * hid, width), nn.SiLU(),
                                  nn.Linear(width, width), nn.LayerNorm(width))
        self.width = width

    def forward(self, batch: dict) -> torch.Tensor:
        ids = batch["input_ids"]
        mask = batch["attention_mask"]
        out = self.backbone(input_ids=ids, attention_mask=mask).last_hidden_state
        lens = mask.sum(1)
        mean = (out * mask[..., None]).sum(1) / lens.clamp(min=1)[:, None]
        last = out[torch.arange(out.shape[0], device=out.device), lens - 1]
        p = torch.cat([mean, last], dim=-1).float()
        return self.proj(self.norm_in(p)).squeeze(0)


# --------------------------------------------------------------------------------------
# decoders -- one per route family
# --------------------------------------------------------------------------------------

class ValueDecoder(nn.Module):
    """(h, k, band coordinate) -> energy, for R1/R2/R3.

    The band coordinate is embedded with its own Fourier features. The coordinate means
    different things per route (offset from the Fermi level, signed index, n/n_occ), but
    in all three cases nearby coordinates should give nearby energies, and a raw scalar
    into an MLP resolves the fine structure poorly.

    The frequency range is set by R3, and getting it wrong was the dominant defect of the
    second pass. R3's coordinate is x = n/n_occ, so ADJACENT bands are 1/n_occ apart in x.
    Over this drop n_occ runs 15 to 128, which puts adjacent bands as little as 0.0078
    apart -- while a basis topping out at frequency 8 completes its fastest cycle in
    2*pi/8 = 0.785, a factor of 101 too coarse. The decoder could not distinguish band 40
    from band 41 in a heavy material, so it emitted nearly the same energy for both: the
    overlays showed every material as the same dense bunched fan spanning a third of the
    reference's range, and both train and test dispersion sat at the flat-band line.

    Two changes follow. The top frequency now reaches `coord_scale=256`, which resolves
    1/128. And `scale` -- log n_occ, normalised -- is fed alongside the coordinate, so the
    decoder knows how densely bands are packed in x for THIS material rather than having to
    infer the packing from h. n_occ is a valence-electron count derivable from the
    structure, so passing it leaks nothing about the eigenvalues.
    """

    def __init__(self, width: int = 256, n_coord_freq: int = 32, hidden: int = 512,
                 n_layers: int = 4, coord_scale: float = 256.0):
        super().__init__()
        self.kfeat = FourierK()
        self.register_buffer("cfreq",
                             torch.exp(torch.linspace(0, np.log(coord_scale), n_coord_freq)))
        din = self.kfeat.dim + 2 * n_coord_freq + 2      # + raw coord + scale hint
        self.inp = nn.Sequential(nn.Linear(din, hidden), nn.SiLU())
        # h conditions every layer rather than being concatenated once at the input -- see
        # FiLM's docstring for the collapse that motivated this
        self.film = nn.ModuleList([FiLM(width, hidden) for _ in range(n_layers)])
        self.blocks = nn.ModuleList([
            nn.Sequential(nn.Linear(hidden, hidden), nn.SiLU()) for _ in range(n_layers)])
        self.head = nn.Linear(hidden, 1)

    def forward(self, h: torch.Tensor, kfrac: torch.Tensor, coord: torch.Tensor,
                scale: torch.Tensor | None = None) -> torch.Tensor:
        """h (W,), kfrac (nq, 3), coord (nq,), scale (nq,) or None -> (nq,)"""
        kf = self.kfeat(kfrac)
        p = coord[:, None] * self.cfreq[None, :]
        sc = (torch.zeros_like(coord) if scale is None else scale)[:, None]
        cf = torch.cat([torch.sin(p), torch.cos(p), coord[:, None], sc], dim=-1)
        x = self.inp(torch.cat([kf, cf], dim=-1))
        for film, blk in zip(self.film, self.blocks):
            x = x + blk(film(x, h))
        return self.head(x).squeeze(-1)


class MonotoneDecoder(nn.Module):
    """(h, k) -> a monotone sequence of energies over a fixed coordinate grid, for R1/R2/R3.

    Independent per-band regression can emit E(n+1) < E(n); a band structure whose bands
    pass through each other is not one. Monotonicity is imposed by construction: an anchor
    at the Fermi level plus cumulative softplus gaps outward in both directions.

    Gaps are predicted in log space because they span four orders of magnitude -- the
    in-window adjacent-band gap runs from under 1 meV (11.9% of pairs are effectively
    degenerate) to about 4 eV at the 99th percentile -- and a linear head spends all its
    resolution on the large ones.
    """

    def __init__(self, width: int = 256, n_up: int = 8, n_down: int = 8,
                 hidden: int = 512, n_layers: int = 3):
        super().__init__()
        self.kfeat = FourierK()
        self.n_up, self.n_down = n_up, n_down
        self.inp = nn.Sequential(nn.Linear(self.kfeat.dim, hidden), nn.SiLU())
        self.film = nn.ModuleList([FiLM(width, hidden) for _ in range(n_layers)])
        self.blocks = nn.ModuleList([
            nn.Sequential(nn.Linear(hidden, hidden), nn.SiLU()) for _ in range(n_layers)])
        d = hidden
        self.anchor = nn.Linear(d, 1)                  # energy of the first band above E_F
        self.gaps_up = nn.Linear(d, n_up)              # log-gaps going up
        self.gaps_dn = nn.Linear(d, n_down)            # log-gaps going down

    def trunk(self, h: torch.Tensor, kfrac: torch.Tensor) -> torch.Tensor:
        x = self.inp(self.kfeat(kfrac))
        for film, blk in zip(self.film, self.blocks):
            x = x + blk(film(x, h))
        return x

    def forward(self, h: torch.Tensor, kfrac: torch.Tensor) -> torch.Tensor:
        """-> (nk, n_down + n_up), ascending in band index by construction."""
        t = self.trunk(h, kfrac)
        a = self.anchor(t)                                          # (nk, 1)
        gu = F.softplus(self.gaps_up(t)) + 1e-4                     # (nk, n_up)
        gd = F.softplus(self.gaps_dn(t)) + 1e-4
        up = a + torch.cumsum(gu, dim=1)                            # strictly increasing
        dn = a - torch.cumsum(gd, dim=1)                            # strictly decreasing
        return torch.cat([torch.flip(dn, dims=[1]), a, up[:, :-1]], dim=1)
        a = self.anchor(t)                                          # (nk, 1)
        gu = F.softplus(self.gaps_up(t)) + 1e-4                     # (nk, n_up)
        gd = F.softplus(self.gaps_dn(t)) + 1e-4
        up = a + torch.cumsum(gu, dim=1)                            # strictly increasing
        dn = a - torch.cumsum(gd, dim=1)                            # strictly decreasing
        return torch.cat([torch.flip(dn, dims=[1]), a, up[:, :-1]], dim=1)


class CountingDecoder(nn.Module):
    """(h, k, E) -> N(E), the number of bands below E. Route R4.

    Monotone non-decreasing in E by construction (a cumulative softplus over a fixed energy
    grid, then interpolated), because a counting function that decreases is not one.

    This route never names a band, so degeneracy needs no special handling: two bands at
    the same energy are a step of height two. Nothing is truncated either -- N is defined
    for every E -- which is what makes it the only fully general parameterisation of the
    four.
    """

    def __init__(self, width: int = 256, n_grid: int = 128, e_lo: float = -16.0,
                 e_hi: float = 16.0, hidden: int = 512, n_layers: int = 3):
        super().__init__()
        self.kfeat = FourierK()
        self.register_buffer("grid", torch.linspace(e_lo, e_hi, n_grid))
        self.inp = nn.Sequential(nn.Linear(self.kfeat.dim, hidden), nn.SiLU())
        self.film = nn.ModuleList([FiLM(width, hidden) for _ in range(n_layers)])
        self.blocks = nn.ModuleList([
            nn.Sequential(nn.Linear(hidden, hidden), nn.SiLU()) for _ in range(n_layers)])
        d = hidden
        self.base = nn.Linear(d, 1)                    # N at the lowest grid energy
        self.incr = nn.Linear(d, n_grid - 1)           # non-negative increments

    def curve(self, h: torch.Tensor, kfrac: torch.Tensor) -> torch.Tensor:
        """N on the fixed grid, (nk, n_grid), non-decreasing along dim 1."""
        x = self.inp(self.kfeat(kfrac))
        for film, blk in zip(self.film, self.blocks):
            x = x + blk(film(x, h))
        t = x
        b = self.base(t)
        d = F.softplus(self.incr(t))
        return torch.cat([b, b + torch.cumsum(d, dim=1)], dim=1)

    def forward(self, h: torch.Tensor, kfrac: torch.Tensor,
                e_query: torch.Tensor) -> torch.Tensor:
        """Linear interpolation of the grid curve at `e_query` (nk, nq) -> (nk, nq)."""
        curve = self.curve(h, kfrac)                                # (nk, G)
        g = self.grid
        idx = torch.clamp(torch.searchsorted(g.expand(e_query.shape[0], -1).contiguous(),
                                             e_query.contiguous()), 1, len(g) - 1)
        lo, hi = g[idx - 1], g[idx]
        w = ((e_query - lo) / (hi - lo).clamp(min=1e-9)).clamp(0, 1)
        c_lo = torch.gather(curve, 1, idx - 1)
        c_hi = torch.gather(curve, 1, idx)
        return c_lo + w * (c_hi - c_lo)


def build_encoder(kind: str, llm_dir: str | None = None, width: int = 256,
                  lora_r: int = 16):
    if kind == "graph":
        return GraphEncoder(width=width)
    if kind == "llm":
        if not llm_dir:
            raise ValueError("llm encoder needs --llm-dir")
        return LLMEncoder(llm_dir, width=width, lora_r=lora_r)
    raise ValueError(kind)


def build_decoder(route: str, width: int = 256, n_bands: int = 16):
    """Which decoder each route gets, and the trade-off that choice encodes.

    R1 takes the monotone fixed-width decoder: it already truncates, so it may as well
    have monotonicity for free. R2 and R3 take the query decoder, because their reason to
    exist is answering at an ARBITRARY band coordinate -- a fixed set of output columns
    would make them R1 with relabelled axes. The price is that monotonicity is no longer
    structural for them, so the training loss carries a penalty for it and the evaluator
    counts the violations that survive. That count is a result, not an inconvenience: it
    measures what generality costs.
    """
    if route == "R1":
        half = n_bands // 2
        return MonotoneDecoder(width=width, n_up=half + 1, n_down=half)
    if route in ("R2", "R3"):
        return ValueDecoder(width=width)
    if route == "R4":
        return CountingDecoder(width=width)
    raise ValueError(route)
