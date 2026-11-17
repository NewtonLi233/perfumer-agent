"""Periodic crystal encoder and explicitly separated spectrum/trajectory heads.

The public tensor convention follows the existing cache: lattice *rows* contain
real-space basis vectors, hence r = f @ lattice and k = q @ reciprocal.  This is
the transpose of the column-vector convention A=[a1,a2,a3].  No basis reduction
is performed here.  All query dependence goes through IntegerFourier; the
trajectory head additionally consumes the ORDER of those periodic embeddings.

An anchor-selected geometric trajectory is not a single-valued 12-band spectrum.
The legacy trajectory option retains that task and makes no query-order
invariance claim. The fixed-rank experiment selects the shared point or latent
Hermitian head with explicit one-based band requests and an audited spectral
contract. Requested absolute energy ranks condition the prediction. The latent matrix is not a KS Hamiltonian.

Optional time reversal (time_reversal="real") makes E(q) = E(-q) exact by
construction for every channel: h0 is real symmetric, every T_m is real, and
the query residual is paired as R(q) = (M(q) + conj(M(-q)))/2, so
H(-q) = conj(H(q)) and both have the same spectrum. The "none" mode disables only the TR repair and is used to expose the
original defect in regression tests; the R5 fixed-rank input contract remains.
"""
from __future__ import annotations

import itertools
import math
from collections.abc import Mapping, Sequence

import torch
from torch import Tensor, nn
from torch.nn import functional as F
from torch.nn.utils.rnn import pack_sequence, pad_packed_sequence, pad_sequence
from torch.utils.checkpoint import checkpoint
from tr_numerics import ordered_index_plan, ordered_index_sum, conjugate_solver_representative

TIME_REVERSAL_MODES = ("none", "real")


def _mlp(inputs: int, hidden: int, outputs: int) -> nn.Sequential:
    return nn.Sequential(nn.Linear(inputs, hidden), nn.SiLU(), nn.Linear(hidden, outputs))


def integer_modes(max_harmonic: int = 4) -> Tensor:
    """One representative of each +/- low-frequency pair, plus axial harmonics."""
    if type(max_harmonic) is not int or max_harmonic < 1:
        raise ValueError("max_harmonic must be a positive integer")
    modes = [m for m in itertools.product((-1, 0, 1), repeat=3)
             if any(m) and next(x for x in m if x) > 0]
    for harmonic in range(2, max_harmonic + 1):
        for axis in range(3):
            mode = tuple(harmonic if i == axis else 0 for i in range(3))
            modes.append(mode)
    return torch.tensor(modes, dtype=torch.long)


class IntegerFourier(nn.Module):
    """Exactly integer Fourier frequencies on periodic reciprocal coordinates.

    Integer translations are exact algebraically; finite precision introduces
    ordinary trigonometric rounding.  Nonperiodic coordinates use fixed
    incommensurate sine/cosine features, so they are not incorrectly wrapped.
    Frequencies are buffers, not trainable real-valued parameters.
    """
    def __init__(self, max_harmonic: int = 4):
        super().__init__()
        self.register_buffer("modes", integer_modes(max_harmonic))
        self.register_buffer("open_frequencies", torch.tensor([1.0, math.sqrt(2.0), math.pi]))
        self.output_dim = 2 * len(self.modes) + 18

    def forward(self, q: Tensor, pbc: Tensor) -> Tensor:
        if q.ndim != 2 or q.shape[1] != 3:
            raise ValueError("q must have shape [K,3]")
        pbc = torch.as_tensor(pbc, dtype=torch.bool, device=q.device)
        if pbc.shape != (3,):
            raise ValueError("pbc must have shape [3]")
        return self.forward_rows(q, pbc.expand(len(q), -1))

    def forward_rows(self, q: Tensor, pbc: Tensor) -> Tensor:
        """Fuse independent crystals without changing their periodic axes."""
        if q.ndim != 2 or q.shape[1] != 3 or pbc.shape != q.shape:
            raise ValueError("Batched Fourier inputs require q[K,3] and pbc[K,3]")
        pbc = pbc.to(device=q.device, dtype=torch.bool)
        # Reduce only periodic coordinates.  Double precision makes finite
        # integer-translation checks insensitive to large phase arguments.
        coords = q.to(torch.float64)
        periodic = torch.where(pbc, torch.remainder(coords, 1.0), 0.0)
        phase = 2 * math.pi * (periodic @ self.modes.to(torch.float64).T)
        open_phase = coords[:, :, None] * self.open_frequencies.to(torch.float64)
        open_mask = (~pbc).to(coords.dtype)[:, :, None]
        return torch.cat((phase.cos(), phase.sin(),
                          (open_phase.cos() * open_mask).flatten(1),
                          (open_phase.sin() * open_mask).flatten(1)), -1).float()


class PeriodicMessageBlock(nn.Module):
    def __init__(self, hidden: int, edge_dim: int, expansion: float = 2.75, ordered_reduction: bool = False,
                 degree_feature: bool = False):
        super().__init__()
        self.norm = nn.LayerNorm(hidden)
        self.ordered_reduction = ordered_reduction
        self.edge_mlp = _mlp(2 * hidden + edge_dim, hidden, hidden)
        self.update_mlp = _mlp(2 * hidden, int(hidden * expansion), hidden)
        # A separate input column preserves the rollback seed and all shared weights.
        self.degree_weight = nn.Parameter(torch.zeros(int(hidden * expansion))) if degree_feature else None
        self.out_norm = nn.LayerNorm(hidden)

    def forward(self, nodes: Tensor, edge_index: Tensor, edges: Tensor, envelope: Tensor,
                reduction_plan: tuple[Tensor, Tensor] | None = None) -> Tensor:
        source, target = edge_index
        normalized = self.norm(nodes)
        messages = self.edge_mlp(torch.cat((normalized[source], normalized[target], edges), -1))
        messages = messages * envelope[:, None]
        if self.ordered_reduction:
            aggregate = ordered_index_sum(messages, target, len(nodes), reduction_plan)
            degree = ordered_index_sum(envelope[:, None], target, len(nodes), reduction_plan)
        else:
            aggregate = torch.zeros_like(nodes).index_add(0, target, messages)
            degree = nodes.new_zeros((len(nodes), 1)).index_add(0, target, envelope[:, None])
        inputs = torch.cat((self.out_norm(nodes), aggregate / degree.clamp_min(1)), -1)
        if self.degree_weight is None:
            return nodes + self.update_mlp(inputs)
        # This is the first affine layer on [inputs, log1p(raw coordination)].
        hidden = self.update_mlp[0](inputs) + torch.log1p(degree) * self.degree_weight
        return nodes + self.update_mlp[2](self.update_mlp[1](hidden))


class AtomAttention(nn.Module):
    """Global atom interaction with no atom indices or position embeddings."""
    def __init__(self, hidden: int, heads: int):
        super().__init__()
        if hidden % heads:
            raise ValueError("hidden_dim must be divisible by attention_heads")
        self.norm = nn.LayerNorm(hidden)
        self.attention = nn.MultiheadAttention(hidden, heads, dropout=0.0, batch_first=True)
        self.out_norm = nn.LayerNorm(hidden)
        self.ffn = _mlp(hidden, 2 * hidden, hidden)

    def forward(self, nodes: Tensor, counts: Sequence[int]) -> Tensor:
        chunks = list(nodes.split(list(counts)))
        padded = pad_sequence(chunks, batch_first=True)
        lengths = torch.tensor(counts, device=nodes.device)
        invalid = torch.arange(padded.shape[1], device=nodes.device)[None] >= lengths[:, None]
        normalized = self.norm(padded)
        attended, _ = self.attention(normalized, normalized, normalized,
                                     key_padding_mask=invalid, need_weights=False)
        padded = padded + attended
        padded = padded + self.ffn(self.out_norm(padded))
        return torch.cat([padded[i, :count] for i, count in enumerate(counts)])


class PeriodicTrajectoryIdentity(nn.Module):
    """Ordered identity correction; no raw q, arc length, or point-index input."""
    def __init__(self, hidden: int, context_hidden: int):
        super().__init__()
        self.norm = nn.LayerNorm(hidden)
        self.anchor_encoder = nn.Linear(2 * hidden, hidden)
        self.recurrent = nn.GRU(hidden, context_hidden, batch_first=True, bidirectional=True)
        self.projection = nn.Linear(2 * context_hidden, hidden)

    def forward(self, paths: Sequence[Tensor], samples: Sequence[Mapping]) -> list[Tensor]:
        lengths, residuals = [], []
        for path, sample in zip(paths, samples):
            count = path.shape[1]
            starts = sample.get("metadata", {}).get("section_starts")
            if (not isinstance(starts, (list, tuple)) or not starts or starts[0] != 0
                    or any(type(a) is not int or not 0 <= a < count for a in starts)
                    or any(a >= b for a, b in zip(starts, starts[1:]))):
                raise ValueError("trajectory head requires input-derived metadata.section_starts")
            for channel_path in path:
                for start, end in zip(starts, list(starts[1:]) + [count]):
                    current = channel_path[start:end]
                    lengths.append(end - start)
                    residuals.append(current)
        # LayerNorm and the anchor MLP act independently on rows/sections.
        # Fuse their launches while preserving the original packed GRU order.
        residual = torch.cat(residuals)
        normalized = self.norm(residual)
        section_rows = normalized.split(lengths)
        anchors = torch.cat([torch.cat((rows[:1], rows[-1:]), -1) for rows in section_rows])
        anchors = self.anchor_encoder(anchors)
        section_ids = torch.repeat_interleave(torch.arange(len(lengths), device=residual.device),
                                               torch.tensor(lengths, device=residual.device),
                                               output_size=len(residual))
        sections = F.silu(normalized + anchors[section_ids]).split(lengths)
        with torch.autocast(device_type=paths[0].device.type, enabled=False):
            packed = pack_sequence([section.float() for section in sections], enforce_sorted=False)
            encoded, _ = self.recurrent(packed)
            padded, _ = pad_packed_sequence(encoded, batch_first=True)
            contextual = torch.cat([padded[i, :n] for i, n in enumerate(lengths)])
        all_rows = residual + self.projection(contextual)
        results, offset = [], 0
        for path in paths:
            rows = path.shape[0] * path.shape[1]
            results.append(all_rows[offset:offset + rows].reshape_as(path))
            offset += rows
        return results


class LatentHermitianHead(nn.Module):
    """Integer-translation Hermitian ansatz; eigenvalues alone carry supervision.

    This finite latent matrix has no asserted orbital, wavefunction, or Berry
    interpretation.  A fixed-size compatible band-set contract is mandatory in
    the containing model.  Nonperiodic coordinates must be zero for this head.
    """
    def __init__(self, hidden_dim: int, band_count: int = 12, modes: Tensor | None = None,
                 k_chunk_size: int = 2048, time_reversal: str = "none",
                 buffer_bands: int = 0, reference_offset_head: bool = False,
                 reference_offset_hidden_dim: int = 128, solver_precision: str = "complex64"):
        super().__init__()
        if type(band_count) is not int or band_count < 1 or type(k_chunk_size) is not int or k_chunk_size < 1:
            raise ValueError("band_count and k_chunk_size must be positive integers")
        if time_reversal not in TIME_REVERSAL_MODES:
            raise ValueError("time_reversal must be one of " + ", ".join(TIME_REVERSAL_MODES))
        if solver_precision not in ("complex64", "complex128"):
            raise ValueError("Hermitian solver_precision must be complex64 or complex128")
        if type(buffer_bands) is not int or buffer_bands < 0:
            raise ValueError("Hermitian buffer_bands must be a nonnegative integer")
        if type(reference_offset_head) is not bool:
            raise ValueError("reference_offset_head must be a bool")
        if reference_offset_head and (type(reference_offset_hidden_dim) is not int
                                      or reference_offset_hidden_dim < 1):
            raise ValueError("reference_offset_hidden_dim must be a positive integer")
        if modes is None:
            modes = torch.tensor([[1, 0, 0], [0, 1, 0], [0, 0, 1],
                                  [1, 1, 0], [1, 0, 1], [0, 1, 1]], dtype=torch.long)
        modes = torch.as_tensor(modes)
        if (modes.ndim != 2 or modes.shape[1] != 3 or not len(modes)
                or modes.dtype == torch.bool or not bool(torch.isfinite(modes).all())
                or not torch.equal(modes, modes.round())):
            raise ValueError("Hermitian hopping frequencies must be integer [M,3]")
        if bool((modes == 0).all(-1).any()):
            raise ValueError("Zero hopping mode belongs in H0")
        canonical = [tuple(int(x) * (1 if next(v for v in row if v) > 0 else -1)
                           for x in row) for row in modes.tolist()]
        if len(set(canonical)) != len(canonical):
            raise ValueError("Hermitian hopping modes cannot repeat or contain both n and -n")
        integer_modes_tensor = modes.long()
        if not torch.equal(integer_modes_tensor.double(), modes.double()):
            raise ValueError("Hermitian hopping frequencies must fit exactly in int64")
        self.solver_precision = solver_precision
        self.band_count = band_count
        self.buffer_bands = buffer_bands
        self.matrix_dim = band_count + 2 * buffer_bands
        self.k_chunk_size = k_chunk_size
        self.time_reversal = time_reversal
        self.register_buffer("modes", integer_modes_tensor)
        self.coefficients = nn.Linear(hidden_dim, 2 * (1 + len(modes)) * self.matrix_dim ** 2)
        nn.init.normal_(self.coefficients.weight, std=0.01 / math.sqrt(hidden_dim))
        nn.init.zeros_(self.coefficients.bias)
        if time_reversal == "real":
            # The real gauge keeps only the real parts: time reversal forbids the
            # imaginary ones. The real half of the layer drawn above is kept, so the
            # random stream and every other initial weight equal the "none" model.
            full = self.coefficients
            real = torch.nn.utils.skip_init(nn.Linear, hidden_dim, (1 + len(modes)) * self.matrix_dim ** 2)
            with torch.no_grad():
                real.weight.copy_(full.weight[0::2])
                real.bias.copy_(full.bias[0::2])
            self.coefficients = real
        self.reference_offset = None
        if reference_offset_head:
            # Isolate this new branch's draws: enabling a zero offset must not
            # change the initial values of the pre-existing model parameters.
            with torch.random.fork_rng(devices=[]):
                self.reference_offset = _mlp(hidden_dim, reference_offset_hidden_dim, 1)
                nn.init.zeros_(self.reference_offset[-1].weight)
                nn.init.zeros_(self.reference_offset[-1].bias)

    def _solve_eigenvalues(self, matrix: Tensor) -> Tensor:
        if self.solver_precision == "complex128":
            # Promote only the already assembled small Hermitian matrix. The
            # network and public matrix interface stay FP32/complex64, and
            # autograd casts the solver's matrix gradient back to complex64.
            return torch.linalg.eigvalsh(matrix.to(torch.complex128)).float()
        return torch.linalg.eigvalsh(matrix)

    def _select_bands(self, eigenvalues: Tensor) -> Tensor:
        # The zero-buffer path returns the original tensor, preserving the old
        # default execution as well as its state_dict layout.
        if self.buffer_bands == 0:
            return eigenvalues
        return eigenvalues[..., self.buffer_bands:self.buffer_bands + self.band_count]

    def _add_reference_offset(self, h0: Tensor, context: Tensor) -> Tensor:
        if self.reference_offset is None:
            return h0
        # The incoming context already contains crystal, requested reference,
        # physical channel and band-rank conditions. No label energy is used.
        delta = self.reference_offset(context.float())
        identity = torch.eye(self.matrix_dim, dtype=h0.dtype, device=h0.device)
        return h0 + delta[:, :, None] * identity

    def _validate_queries(self, q: Tensor, pbc: Tensor) -> Tensor:
        pbc = torch.as_tensor(pbc, device=q.device, dtype=torch.bool)
        if (pbc.shape != (3,) or q.ndim != 2 or q.shape[1] != 3 or not len(q)
                or not bool(torch.isfinite(q).all())):
            raise ValueError("Expected nonempty finite q[K,3] and pbc[3]")
        if bool((q[:, ~pbc].abs() > 1e-7).any()):
            raise ValueError("Hermitian head is only defined at zero nonperiodic momentum")
        return pbc

    def _matrices(self, context: Tensor) -> tuple[Tensor, Tensor]:
        if context.ndim != 2 or not len(context) or not bool(torch.isfinite(context).all()):
            raise ValueError("Expected finite context[S,H]")
        count, bands = context.shape[0], self.matrix_dim
        if self.time_reversal == "real":
            # Real symmetric h0 and real T_m: the Fourier part obeys H(-q) = conj(H(q)).
            values = self.coefficients(context.float()).reshape(count, 1 + len(self.modes), bands, bands)
            values = values / math.sqrt(bands)
            h0 = (values[:, 0] + values[:, 0].transpose(-1, -2)) * 0.5
            h0 = self._add_reference_offset(h0, context)
            transfers = values[:, 1:]
            return (torch.complex(h0, torch.zeros_like(h0)),
                    torch.complex(transfers, torch.zeros_like(transfers)))
        values = self.coefficients(context.float()).reshape(count, 1 + len(self.modes), bands, bands, 2)
        matrices = torch.complex(values[..., 0], values[..., 1]) / math.sqrt(bands)
        h0 = (matrices[:, 0] + matrices[:, 0].mH) * 0.5
        h0 = self._add_reference_offset(h0, context)
        return h0, matrices[:, 1:]

    def _assemble(self, h0: Tensor, transfers: Tensor, q: Tensor, pbc: Tensor) -> Tensor:
        if self.time_reversal == "real":
            phases = self._time_reversal_phases(q, pbc)
        else:
            reduced = torch.where(pbc, torch.remainder(q.double(), 1.0), 0.0)
            angles = (2 * math.pi * (reduced @ self.modes.double().T)).float()
            phases = torch.complex(angles.cos(), angles.sin())
        hopping = torch.einsum("km,smij->skij", phases, transfers)
        return h0[:, None] + hopping + hopping.mH

    def _time_reversal_phases(self, q: Tensor, pbc: Tensor) -> Tensor:
        """exp(2 pi i m.q) with phases(-q) == conj(phases(q)) exactly.

        The symmetric reduction q - round(q) is exact and odd in q, and the
        phase is formed in float64 before rounding to float32.
        """
        coords = q.double()
        reduced = torch.where(pbc, coords - torch.round(coords), 0.0)
        angles = 2 * math.pi * (reduced[:, None, :] * self.modes.double()).sum(-1)
        return torch.complex(angles.cos().float(), angles.sin().float())

    def matrix(self, context: Tensor, q: Tensor, pbc: Tensor) -> Tensor:
        """Diagnostic full matrix; inference forward below bounds eigensolver chunks."""
        pbc = self._validate_queries(q, pbc)
        with torch.autocast(device_type=context.device.type, enabled=False):
            return self._assemble(*self._matrices(context), q, pbc)

    def forward(self, context: Tensor, q: Tensor, pbc: Tensor) -> Tensor:
        pbc = self._validate_queries(q, pbc)
        # Coefficients depend on crystal, physical spin channel and the requested fixed
        # band range only. They never depend on the query list or its ordering.
        # Chunking bounds each eigensolver input. Autograd may retain results
        # across chunks, so this does not claim constant total training memory.
        with torch.autocast(device_type=context.device.type, enabled=False):
            h0, transfers = self._matrices(context)
            chunk_size = max(1, self.k_chunk_size // len(context))
            return self._select_bands(torch.cat([
                self._solve_eigenvalues(self._assemble(h0, transfers, chunk, pbc))
                for chunk in q.split(chunk_size)], dim=1).float())


class QueryResidualHermitianHead(LatentHermitianHead):
    """Periodic Fourier matrices plus an independent-query Hermitian residual.

    The residual receives only the containing model's periodic query latent:
    IntegerFourier(q), crystal context and query-to-atom attention. It never sees
    raw q, query order, path endpoints or another query. A small positive initial
    scale can remain fixed or be a learned scalar. This remains a
    latent spectral model, without an orbital or wavefunction interpretation.
    """
    def __init__(self, hidden_dim: int, band_count: int = 12, modes=None,
                 k_chunk_size: int = 2048, residual_scale: float = 0.05,
                 checkpoint_chunks: bool = False, time_reversal: str = "none",
                 buffer_bands: int = 0, residual_gate: str = "fixed",
                 reference_offset_head: bool = False, reference_offset_hidden_dim: int = 128,
                 solver_precision: str = "complex64"):
        if not math.isfinite(residual_scale) or residual_scale <= 0:
            raise ValueError("Hermitian residual_scale must be finite and positive")
        if residual_gate not in ("fixed", "learnable"):
            raise ValueError("Hermitian residual_gate must be fixed or learnable")
        super().__init__(hidden_dim, band_count,
                         integer_modes(4) if modes is None else modes, k_chunk_size,
                         time_reversal=time_reversal, buffer_bands=buffer_bands,
                         reference_offset_head=reference_offset_head,
                         reference_offset_hidden_dim=reference_offset_hidden_dim,
                         solver_precision=solver_precision)
        self.hidden_dim = hidden_dim
        self.checkpoint_chunks = bool(checkpoint_chunks)
        # With time reversal each query carries two latent rows (q and -q);
        # chunk budgets count both, so k_chunk_size still bounds decoder rows.
        self.rows_per_query = 2 if time_reversal == "real" else 1
        self.residual_norm = nn.LayerNorm(hidden_dim)
        self.residual_decoder = _mlp(hidden_dim, hidden_dim, 2 * self.matrix_dim ** 2)
        # Do not zero the last layer: that would initially block query/atom
        # attention gradients through this branch.
        nn.init.normal_(self.residual_decoder[-1].weight, std=0.01 / math.sqrt(hidden_dim))
        nn.init.zeros_(self.residual_decoder[-1].bias)
        self.residual_gate_mode = residual_gate
        if residual_gate == "learnable":
            self.residual_gate = nn.Parameter(torch.tensor(float(residual_scale)))
        else:
            self.register_buffer("residual_scale", torch.tensor(float(residual_scale)))

    def residual_multiplier(self) -> Tensor:
        return self.residual_gate if self.residual_gate_mode == "learnable" else self.residual_scale

    def _validate_latents(self, context: Tensor, q: Tensor, latents: Tensor) -> None:
        if self.time_reversal == "real":
            if latents.shape != (len(context), len(q), 2, self.hidden_dim):
                raise ValueError("Time-reversal query latents require [S,K,2,hidden_dim] for q and -q")
        elif latents.shape != (len(context), len(q), self.hidden_dim):
            raise ValueError("Independent query latents require [S,K,hidden_dim]")

    def _residual_matrix(self, latents: Tensor) -> Tensor:
        values = self.residual_decoder(self.residual_norm(latents.float()))
        values = values.reshape(*latents.shape[:2], self.matrix_dim, self.matrix_dim, 2)
        raw = torch.complex(values[..., 0], values[..., 1]) / math.sqrt(self.matrix_dim)
        return self.residual_multiplier() * (raw + raw.mH) * 0.5

    def _paired_residual_matrix(self, latents: Tensor) -> Tensor:
        """R(q) = (M(q) + conj(M(-q)))/2; latents[..., 0, :] at q, [..., 1, :] at -q.

        Swapping the pair gives exactly conj(R(q)), so R(-q) = conj(R(q)). Each
        half is decoded by its own call: a joint call would round differently
        when the row order of the pair is swapped.
        """
        plus = self._residual_matrix(latents[..., 0, :].contiguous())
        minus = self._residual_matrix(latents[..., 1, :].contiguous())
        return (plus + minus.conj()) * 0.5

    def _query_residual(self, latents: Tensor) -> Tensor:
        """Residual for [S,K,H] latents, or [S,K,2,H] pairs with time reversal."""
        if self.time_reversal == "real":
            return self._paired_residual_matrix(latents)
        return self._residual_matrix(latents)

    def _eigenvalue_chunk(self, h0: Tensor, transfers: Tensor, q: Tensor,
                         pbc: Tensor, latents: Tensor) -> Tensor:
        matrix = self._assemble(h0, transfers, q, pbc) + self._query_residual(latents)
        # The sum is Hermitian algebraically; project once to remove asymmetric
        # FP32 summation rounding before eigvalsh reads a single triangle.
        matrix = (matrix + matrix.mH) * 0.5
        solver = conjugate_solver_representative(matrix, q, pbc) if self.time_reversal == "real" else matrix
        return self._select_bands(self._solve_eigenvalues(solver).float())

    def matrix(self, context: Tensor, q: Tensor, pbc: Tensor, latents: Tensor) -> Tensor:
        """Diagnostic full matrices; forward bounds both branches in chunks."""
        pbc = self._validate_queries(q, pbc)
        self._validate_latents(context, q, latents)
        with torch.autocast(device_type=context.device.type, enabled=False):
            matrix = self._assemble(*self._matrices(context), q, pbc) + self._query_residual(latents)
            return (matrix + matrix.mH) * 0.5

    @torch.no_grad()
    def residual_diagnostics(self, context: Tensor, q: Tensor, pbc: Tensor,
                             latents: Tensor) -> dict[str, float | int]:
        """Mean ||g R||_F / ||H_base||_F over channel/query matrices.

        R is paired before measurement when time reversal is enabled. H_base
        includes a configured reference offset. Ratios use normalized model
        energies; the common eV scale cancels. This does not change train/eval
        mode or optimizer state, and decoder chunks obey the forward budget.
        """
        pbc = self._validate_queries(q, pbc)
        self._validate_latents(context, q, latents)
        with torch.autocast(device_type=context.device.type, enabled=False):
            h0, transfers = self._matrices(context)
            chunk_size = max(1, self.k_chunk_size // (len(context) * self.rows_per_query))
            ratio_sum = torch.zeros((), dtype=torch.float64, device=context.device)
            matrix_count = 0
            for start in range(0, len(q), chunk_size):
                base = self._assemble(h0, transfers, q[start:start + chunk_size], pbc)
                residual = self._query_residual(latents[:, start:start + chunk_size])
                numerator = torch.linalg.matrix_norm(residual, ord="fro")
                denominator = torch.linalg.matrix_norm(base, ord="fro").clamp_min(1e-12)
                ratios = numerator / denominator
                ratio_sum += ratios.double().sum()
                matrix_count += ratios.numel()
        return {"residual_gate": float(self.residual_multiplier()),
                "residual_to_base_frobenius_mean": float(ratio_sum / matrix_count),
                "matrix_count": matrix_count}

    def forward(self, context: Tensor, q: Tensor, pbc: Tensor, latents: Tensor) -> Tensor:
        pbc = self._validate_queries(q, pbc)
        self._validate_latents(context, q, latents)
        with torch.autocast(device_type=context.device.type, enabled=False):
            h0, transfers = self._matrices(context)
            chunk_size = max(1, self.k_chunk_size // (len(context) * self.rows_per_query))
            outputs = []
            for start in range(0, len(q), chunk_size):
                args = (h0, transfers, q[start:start + chunk_size], pbc,
                        latents[:, start:start + chunk_size])
                if self.training and self.checkpoint_chunks and torch.is_grad_enabled():
                    outputs.append(checkpoint(self._eigenvalue_chunk, *args, use_reentrant=False))
                else:
                    outputs.append(self._eigenvalue_chunk(*args))
            return torch.cat(outputs, dim=1)


class PeriodicNQSBandModel(nn.Module):
    """Approximately 9M parameters, periodic geometry and conditional heads.

    reference_request is an EXPLICIT requested label convention: 0 means E−EF,
    1 means E−VBM.  It is not an automatic metal classifier and supplies neither
    reference energy numerically.  Deployments must request a convention, or
    request both; the model never reads is_metal, gap, labels, original indices,
    path lengths, raw Cartesian k, or output-derived magnetic properties.
    """
    def __init__(self, global_dim: int = 84, node_dim: int = 112,
                 hidden_dim: int = 320, message_layers: int = 6,
                 context_hidden_dim: int = 128, radial_dim: int = 32,
                 cutoff: float = 5.0, head_type: str = "trajectory",
                 global_attention: bool = True, masked_species: bool = True,
                 attention_heads: int = 4, energy_scale_ev: float = 3.0,
                 k_chunk_size: int = 2048, checkpoint_messages: bool = False,
                 checkpoint_chunks: bool = False, max_harmonic: int = 4,
                 message_expansion: float = 2.75,
                 query_attention: bool = True,
                 hermitian_modes: Sequence[Sequence[int]] | None = None,
                 hermitian_residual_scale: float = 0.05,
                 nosoc_axis_value_offsets: Sequence[int] = (),
                 output_semantics: str | None = None,
                 time_reversal: str = "none",
                 message_degree_feature: bool = False,
                 hermitian_buffer_bands: int = 0,
                 hermitian_residual_gate: str = "fixed",
                 reference_offset_head: bool = False,
                 hermitian_solver_precision: str = "complex64"):
        super().__init__()
        if head_type not in ("trajectory", "pointwise", "hermitian", "hermitian_joint"):
            raise ValueError("Unknown head_type")
        if hermitian_solver_precision not in ("complex64", "complex128"):
            raise ValueError("hermitian_solver_precision must be complex64 or complex128")
        if hermitian_solver_precision != "complex64" and head_type not in ("hermitian", "hermitian_joint"):
            raise ValueError("Hermitian solver precision requires a Hermitian head")
        if type(hermitian_buffer_bands) is not int or hermitian_buffer_bands < 0:
            raise ValueError("hermitian_buffer_bands must be a nonnegative integer")
        if hermitian_residual_gate not in ("fixed", "learnable"):
            raise ValueError("hermitian_residual_gate must be fixed or learnable")
        if type(reference_offset_head) is not bool:
            raise ValueError("reference_offset_head must be a bool")
        if (hermitian_buffer_bands or reference_offset_head) and head_type not in ("hermitian", "hermitian_joint"):
            raise ValueError("Hermitian buffer bands and reference offset require a Hermitian head")
        if hermitian_residual_gate != "fixed" and head_type != "hermitian_joint":
            raise ValueError("A learnable Hermitian residual gate requires hermitian_joint")
        if time_reversal not in TIME_REVERSAL_MODES:
            raise ValueError("time_reversal must be one of " + ", ".join(TIME_REVERSAL_MODES))
        if time_reversal != "none" and head_type not in ("hermitian", "hermitian_joint"):
            raise ValueError("time_reversal is implemented for the Hermitian heads only")
        self.time_reversal = time_reversal
        if head_type == "hermitian_joint" and not query_attention:
            raise ValueError("hermitian_joint requires independent query-to-atom attention")
        if min(hidden_dim, message_layers, context_hidden_dim, radial_dim, cutoff, k_chunk_size) <= 0:
            raise ValueError("All model dimensions and cutoff must be positive")
        if radial_dim < 2 or not math.isfinite(energy_scale_ev) or energy_scale_ev <= 0:
            raise ValueError("radial_dim >= 2 and finite positive energy scale required")
        self.global_dim, self.node_dim = global_dim, node_dim
        self.hidden_dim, self.cutoff, self.head_type = hidden_dim, float(cutoff), head_type
        self.k_chunk_size = k_chunk_size
        self.checkpoint_messages, self.checkpoint_chunks = checkpoint_messages, checkpoint_chunks
        if (any(type(i) is not int or not 0 <= i < global_dim for i in nosoc_axis_value_offsets)
                or len(set(nosoc_axis_value_offsets)) != len(nosoc_axis_value_offsets)):
            raise ValueError("nosoc_axis_value_offsets must identify unique actual-schema numeric columns")
        self.nosoc_axis_value_offsets = tuple(nosoc_axis_value_offsets)
        self.output_semantics = output_semantics or ("section_anchor_geometric_track" if head_type == "trajectory"
                                                    else "fixed_global_energy_rank")
        if head_type != "trajectory" and self.output_semantics != "fixed_global_energy_rank":
            raise ValueError("Spectral heads require fixed_global_energy_rank output semantics")
        self.fourier = IntegerFourier(max_harmonic)
        self.element_embedding = nn.Parameter(torch.empty(119, hidden_dim))
        nn.init.normal_(self.element_embedding, std=1 / math.sqrt(hidden_dim))
        self.node_physics = nn.Linear(node_dim, hidden_dim, bias=False) if node_dim else None
        self.crystal_embedding = nn.Embedding(8, 32)
        self.reference_embedding = nn.Embedding(2, 16)
        self.context_encoder = _mlp(global_dim + 19 + 32 + 16 + 6 + 3, hidden_dim, hidden_dim)
        self.node_norm = nn.LayerNorm(hidden_dim)
        self.blocks = nn.ModuleList(PeriodicMessageBlock(hidden_dim, radial_dim + 9, message_expansion, time_reversal != "none", message_degree_feature)
                                    for _ in range(message_layers))
        self.global_attention = AtomAttention(hidden_dim, attention_heads) if global_attention else None
        self.query_encoder = (_mlp(hidden_dim + self.fourier.output_dim, hidden_dim, hidden_dim)
                              if head_type != "hermitian" else None)
        # Retain individual directional node representations until each query.
        # Low-rank cross attention is independent for every q and has no query
        # sequence or query-batch normalization.  The sole q input is Phi(q).
        self.query_attention_dim = min(hidden_dim, 64)
        self.query_attention = bool(query_attention and head_type != "hermitian")
        if self.query_attention:
            width = self.query_attention_dim
            self.query_norm = nn.LayerNorm(hidden_dim)
            self.atom_key_norm = nn.LayerNorm(hidden_dim)
            self.query_projection = nn.Linear(hidden_dim, width, bias=False)
            self.atom_key = nn.Linear(hidden_dim, width, bias=False)
            self.atom_value = nn.Linear(hidden_dim, width, bias=False)
            self.atom_readout = nn.Linear(width, hidden_dim, bias=False)
        self.channel_embedding = nn.Embedding(4, 32)
        self.channel_projection = nn.Linear(32, hidden_dim, bias=False)
        self.band_request_encoder = _mlp(4, 32, hidden_dim) if head_type != "trajectory" else None
        self.trajectory_identity = PeriodicTrajectoryIdentity(hidden_dim, context_hidden_dim) if head_type == "trajectory" else None
        self.decoder = (nn.Sequential(nn.Linear(hidden_dim, 2 * hidden_dim), nn.SiLU(),
                                     nn.Linear(2 * hidden_dim, hidden_dim), nn.SiLU(), nn.Linear(hidden_dim, 12))
                         if head_type not in ("hermitian", "hermitian_joint") else None)
        if head_type == "hermitian_joint":
            self.hermitian = QueryResidualHermitianHead(
                hidden_dim, modes=integer_modes(max_harmonic) if hermitian_modes is None else hermitian_modes,
                k_chunk_size=k_chunk_size, residual_scale=hermitian_residual_scale,
                checkpoint_chunks=checkpoint_chunks, time_reversal=time_reversal,
                buffer_bands=hermitian_buffer_bands, residual_gate=hermitian_residual_gate,
                reference_offset_head=reference_offset_head,
                reference_offset_hidden_dim=context_hidden_dim,
                solver_precision=hermitian_solver_precision)
        else:
            self.hermitian = (LatentHermitianHead(hidden_dim, modes=hermitian_modes, k_chunk_size=k_chunk_size,
                                                  time_reversal=time_reversal,
                                                  buffer_bands=hermitian_buffer_bands,
                                                  reference_offset_head=reference_offset_head,
                                                  reference_offset_hidden_dim=context_hidden_dim,
                                                  solver_precision=hermitian_solver_precision)
                              if head_type == "hermitian" else None)
        self.species_decoder = nn.Linear(hidden_dim, 119) if masked_species else None
        self.mask_token = nn.Parameter(torch.zeros(hidden_dim)) if masked_species else None
        self.register_buffer("radial_centers", torch.linspace(0, cutoff, radial_dim))
        self.register_buffer("energy_scale_ev", torch.tensor(float(energy_scale_ev)))

    def parameter_count(self) -> int:
        return sum(p.numel() for p in self.parameters())

    @staticmethod
    def _pbc(sample: Mapping) -> Tensor:
        pbc = sample.get("pbc")
        if pbc is None:
            raise ValueError("Explicit pbc[3] required; do not assume all crystals are 3D")
        result = torch.as_tensor(pbc, dtype=torch.bool, device=sample["z"].device)
        if result.shape != (3,):
            raise ValueError("pbc must have shape [3]")
        return result

    @staticmethod
    def _spin(sample: Mapping) -> Tensor:
        value = sample.get("q_spin")
        if not isinstance(value, Tensor) or value.shape != (6,):
            raise ValueError("q_spin needs six mode/value/known indicators")
        if not bool(torch.isfinite(value).all()) or not bool(((value == 0) | (value == 1)).all()):
            raise ValueError("q_spin indicators must be finite binary values")
        if not bool(value[:3].sum() == value[3]) or bool(value[4] > value[5]):
            raise ValueError("Contradictory spin known masks")
        channels = sample["channels"]
        if channels.ndim != 1 or channels.dtype != torch.long or not len(channels):
            raise ValueError("channels must be nonempty int64 semantic channel IDs")
        channel_ids = sorted(channels.tolist())
        if len(set(channel_ids)) != len(channel_ids) or min(channel_ids) < 0 or max(channel_ids) > 3:
            raise ValueError("Invalid channel IDs")
        if bool(value[3]):
            expected = [0] if bool(value[0]) else [1, 2] if bool(value[1]) else [3]
            if channel_ids != expected:
                raise ValueError("Requested channels contradict spin representation")
        if bool(value[4]) and (channel_ids != [3] or not bool(value[2])):
            raise ValueError("SOC requires a spinor spectrum, never independent up/down bands")
        return value.float()

    @staticmethod
    def _reference(sample: Mapping) -> int:
        reference = sample.get("reference_request")
        if isinstance(reference, Tensor):
            if reference.numel() != 1:
                raise ValueError("reference_request must be scalar")
            reference = reference.item()
        if reference not in (0, 1):
            raise ValueError("Explicit reference_request 0=E-EF or 1=E-VBM required")
        return int(reference)

    @staticmethod
    def _spectral_contract(sample: Mapping) -> None:
        contract = sample.get("spectral_contract", {})
        required = {"version": "fixed_global_rank_6plus6_v1", "selection_rule": "fixed_global_energy_rank",
                    "single_valued": True, "fixed_band_set": True, "band_count": 12,
                    "valence_count": 6, "conduction_count": 6,
                    "index_basis": "one_based_energy_rank", "ordering": "ascending_energy"}
        if (not isinstance(contract, Mapping)
                or any(type(contract.get(key)) is not type(value) or contract.get(key) != value
                       for key, value in required.items())):
            raise ValueError("Point/Hermitian spectra require an audited single-valued fixed-band-set contract "
                             "fixed_global_rank_6plus6_v1; anchor-selected trajectories do not establish it")
        ranks = sample.get("requested_band_indices")
        if (not isinstance(ranks, Tensor) or ranks.dtype != torch.long
                or ranks.shape != (len(sample["channels"]), 12) or bool((ranks < 1).any())
                or not bool((ranks[:, 1:] - ranks[:, :-1] == 1).all())):
            raise ValueError("requested_band_indices must be int64[S,12], positive consecutive one-based energy ranks")

    def _channel_conditions(self, samples: Sequence[Mapping]) -> Tensor:
        channels = self.channel_projection(self.channel_embedding(torch.cat([s["channels"] for s in samples])))
        if self.band_request_encoder is not None:
            ranks = torch.cat([s["requested_band_indices"] for s in samples]).to(channels.device).float()
            first, last = ranks[:, 0], ranks[:, -1]
            # Fixed scaling, independent of requested query count and dataset.
            # These are caller-specified rank identifiers, not target energies.
            features = torch.stack((torch.log1p(first), torch.log1p(last), first / 128., last / 128.), -1)
            channels = channels + self.band_request_encoder(features)
        return channels

    def _physics(self, sample: Mapping, spin: Tensor) -> Tensor:
        physics = sample["physics"].float()
        if physics.shape != (self.global_dim,):
            raise ValueError("Wrong global physical feature dimension")
        # Quantization-axis numeric columns are supplied from the actual fitted
        # feature schema.  Their offsets must never be inferred from dimension
        # alone.  Redundant only for confirmed no-SOC scalar/collinear inputs.
        if self.nosoc_axis_value_offsets and bool(spin[5] and not spin[4] and not spin[2]):
            physics = physics.clone()
            physics[list(self.nosoc_axis_value_offsets)] = 0.0
        return physics

    def _batch_conditions(self, samples: Sequence[Mapping]) -> tuple[Tensor, Tensor, Tensor, Tensor]:
        """Validate every request, with one device synchronization per batch.

        The failure path retains the descriptive scalar checks.  No input flag
        can disable validation and no target-derived field participates.
        """
        device = samples[0]["z"].device
        for sample in samples:
            spin, channels = sample.get("q_spin"), sample["channels"]
            if not isinstance(spin, Tensor) or spin.shape != (6,):
                raise ValueError("q_spin needs six mode/value/known indicators")
            if channels.ndim != 1 or channels.dtype != torch.long or not 0 < len(channels) <= 4:
                raise ValueError("channels must be nonempty unique int64 semantic channel IDs")
            reference = sample.get("reference_request")
            if reference is None or (isinstance(reference, Tensor) and reference.numel() != 1):
                raise ValueError("Explicit scalar reference_request 0=E-EF or 1=E-VBM required")
            if sample["physics"].shape != (self.global_dim,):
                raise ValueError("Wrong global physical feature dimension")
        spins = torch.stack([s["q_spin"] for s in samples])
        channels = pad_sequence([s["channels"] for s in samples], batch_first=True, padding_value=-1)
        lengths = torch.tensor([len(s["channels"]) for s in samples], device=device)
        active = torch.arange(channels.shape[1], device=device)[None] < lengths[:, None]
        presence = (channels[:, :, None] == torch.arange(4, device=device)).sum(1)
        expected = spins[:, [0, 1, 1, 2]]
        spinor = (presence == presence.new_tensor([0, 0, 0, 1])).all(-1)
        references = torch.stack([torch.as_tensor(s["reference_request"], device=device).reshape(())
                                  for s in samples])
        valid = (torch.isfinite(spins).all(-1)
                 & ((spins == 0) | (spins == 1)).all(-1)
                 & (spins[:, :3].sum(-1) == spins[:, 3]) & (spins[:, 4] <= spins[:, 5])
                 & ((~active) | ((channels >= 0) & (channels <= 3))).all(-1)
                 & (presence <= 1).all(-1)
                 & ((spins[:, 3] == 0) | (presence == expected).all(-1))
                 & ((spins[:, 4] == 0) | (spinor & (spins[:, 2] == 1)))
                 & ((references == 0) | (references == 1)))
        if not bool(valid.all()):
            for sample in samples:
                self._spin(sample)
                self._reference(sample)
            raise ValueError("Invalid physical conditions")
        physics = torch.stack([s["physics"].float() for s in samples])
        if self.nosoc_axis_value_offsets:
            no_soc_axis = (spins[:, 5] == 1) & (spins[:, 4] == 0) & (spins[:, 2] == 0)
            columns = list(self.nosoc_axis_value_offsets)
            physics[:, columns] = torch.where(no_soc_axis[:, None], 0.0, physics[:, columns])
        crystal_ids = torch.stack([torch.as_tensor(s["crystal_system"], device=device).reshape(()).long()
                                   for s in samples])
        return spins.float(), physics, crystal_ids, references.long()

    def _edge_features(self, sample: Mapping) -> tuple[Tensor, Tensor]:
        distances, vectors = sample["edge_dist"].float(), sample["edge_vec"].float()
        lattice = sample["lattice"].float()
        if vectors.shape != (len(distances), 3) or sample["edge_index"].shape != (2, len(distances)):
            raise ValueError("Periodic edge tensors are not aligned")
        width = self.cutoff / (len(self.radial_centers) - 1)
        envelope = 0.5 * (torch.cos(math.pi * (distances / self.cutoff).clamp(0, 1)) + 1)
        radial = torch.exp(-((distances[:, None] - self.radial_centers) / width).square())
        axes = lattice / torch.linalg.vector_norm(lattice, dim=-1, keepdim=True).clamp_min(1e-12)
        projected = (vectors / distances[:, None].clamp_min(1e-12)) @ axes.T
        # Dot products retain orientation relative to the lattice while being
        # invariant under a joint Cartesian rotation of cell and displacement.
        x, y, z = projected.unbind(-1)
        angular = torch.stack((x, y, z, x*x, y*y, z*z, x*y, x*z, y*z), -1)
        return torch.cat((radial, angular), -1) * envelope[:, None], envelope

    def encode_crystals(self, samples: Sequence[Mapping]) -> tuple[list[Tensor], Tensor]:
        if not samples:
            raise ValueError("At least one crystal is required")
        device = samples[0]["z"].device
        counts = [len(s["z"]) for s in samples]
        if min(counts) < 1 or any(s["z"].shape != (n, 119) for s, n in zip(samples, counts)):
            raise ValueError("z requires nonempty [N,119] occupancy arrays")
        spins, physics, crystal_ids, reference_ids = self._batch_conditions(samples)
        lattice = torch.stack([s["lattice"].float() for s in samples])
        reciprocal = torch.stack([s["reciprocal"].float() for s in samples])
        real_gram = (lattice @ lattice.transpose(-1, -2) / 25.0).flatten(1)
        reciprocal_gram = (reciprocal @ reciprocal.transpose(-1, -2) / 4.0).flatten(1)
        log_volume = torch.linalg.det(lattice).abs().clamp_min(1e-12).log()[:, None]
        pbcs = torch.stack([self._pbc(s) for s in samples])
        context = self.context_encoder(torch.cat((physics, real_gram, reciprocal_gram, log_volume,
                                                  self.crystal_embedding(crystal_ids),
                                                  self.reference_embedding(reference_ids),
                                                  spins, pbcs.float()), -1))
        ids = torch.repeat_interleave(torch.arange(len(samples), device=device),
                                      torch.tensor(counts, device=device), output_size=sum(counts))
        nodes = torch.cat([s["z"].float() for s in samples]) @ self.element_embedding
        if self.node_physics is not None:
            if any(s["node_physics"].shape != (n, self.node_dim) for s, n in zip(samples, counts)):
                raise ValueError("Wrong node physical feature dimension")
            nodes = nodes + self.node_physics(torch.cat([s["node_physics"].float() for s in samples]))
        if self.mask_token is not None:
            masks = torch.cat([torch.as_tensor(s.get("species_mask", torch.zeros(n, device=device)),
                                              device=device, dtype=torch.bool) for s, n in zip(samples, counts)])
            nodes = nodes + masks[:, None] * self.mask_token
        nodes = self.node_norm(nodes + context[ids])
        edges, features, envelopes, offset = [], [], [], 0
        for sample, n in zip(samples, counts):
            edges.append(sample["edge_index"] + offset)
            feature, envelope = self._edge_features(sample)
            features.append(feature)
            envelopes.append(envelope)
            offset += n
        edge_index, edge_features, envelope = torch.cat(edges, 1), torch.cat(features), torch.cat(envelopes)
        # Every message block sees this exact immutable graph. Keep its stable
        # grouping only for this encode, preserving the original reduction order.
        edge_reduction_plan = (ordered_index_plan(edge_index[1], len(nodes))
                               if self.time_reversal != "none" else None)
        for block in self.blocks:
            if self.training and self.checkpoint_messages and torch.is_grad_enabled():
                nodes = checkpoint(block, nodes, edge_index, edge_features, envelope,
                                   edge_reduction_plan, use_reentrant=False)
            else:
                nodes = block(nodes, edge_index, edge_features, envelope, edge_reduction_plan)
        if self.global_attention is not None:
            nodes = self.global_attention(nodes, counts)
        pooled = (ordered_index_sum(nodes, ids, len(samples)) if self.time_reversal != "none"
                  else nodes.new_zeros((len(samples), self.hidden_dim)).index_add(0, ids, nodes))
        context = context + pooled / torch.tensor(counts, device=device, dtype=nodes.dtype)[:, None]
        return list(nodes.split(counts)), context

    def encode_structure(self, samples: Sequence[Mapping]) -> Tensor:
        """Pooled crystal representation for structural consistency objectives."""
        return self.encode_crystals(samples)[1]

    def _query_rows(self, inputs: Tensor, keys: Tensor, values: Tensor,
                    invalid_keys: Tensor | None = None) -> Tensor:
        path = self.query_encoder(inputs)
        if self.query_attention:
            queries = self.query_projection(self.query_norm(path))
            scores = queries @ keys.transpose(-1, -2) / math.sqrt(self.query_attention_dim)
            if invalid_keys is not None:
                scores = scores.masked_fill(invalid_keys[:, None], -torch.inf)
            weights = scores.softmax(-1)
            path = path + self.atom_readout(weights @ values)
        return path

    def _point_latents(self, samples: Sequence[Mapping], contexts: Tensor,
                       node_features: Sequence[Tensor]) -> list[Tensor]:
        query_counts = [len(s["k_frac"]) for s in samples]
        if min(query_counts) < 1:
            raise ValueError("At least one query per crystal is required")
        coords = torch.cat([s["k_frac"] for s in samples])
        pbcs = torch.cat([self._pbc(s).expand(n, -1) for s, n in zip(samples, query_counts)])

        def query_inputs(coordinates):
            phis = self.fourier.forward_rows(coordinates, pbcs).split(query_counts)
            return pad_sequence([torch.cat((context.expand(n, -1), phi), -1)
                                 for context, n, phi in zip(contexts, query_counts, phis)], batch_first=True)

        inputs = query_inputs(coords)
        invalid = None
        if self.query_attention:
            node_counts = [len(nodes) for nodes in node_features]
            normalized = self.atom_key_norm(torch.cat(list(node_features)))
            keys = pad_sequence(self.atom_key(normalized).split(node_counts), batch_first=True)
            values = pad_sequence(self.atom_value(normalized).split(node_counts), batch_first=True)
            invalid = (torch.arange(keys.shape[1], device=keys.device)[None]
                       >= torch.tensor(node_counts, device=keys.device)[:, None])
        else:
            keys = values = contexts.new_empty((0, self.query_attention_dim))
        # Bound the total query activation size while batching the crystals.
        chunk_size = max(1, self.k_chunk_size // len(samples))

        def encode(inputs):
            chunks = []
            for start in range(0, inputs.shape[1], chunk_size):
                current = inputs[:, start:start + chunk_size]
                if self.training and self.checkpoint_chunks and torch.is_grad_enabled():
                    chunks.append(checkpoint(self._query_rows, current, keys, values, invalid, use_reentrant=False))
                else:
                    chunks.append(self._query_rows(current, keys, values, invalid))
            return torch.cat(chunks, 1)

        paths = encode(inputs)
        channel_counts = [len(s["channels"]) for s in samples]
        channels = self._channel_conditions(samples)
        if self.time_reversal != "none":
            # Partner latents at -q form a separate block with the same chunking,
            # so querying -q instead of q swaps two identical computations.
            # [C,K,2,H]: latent at q, then at -q, for the paired residual.
            partners = encode(query_inputs(-coords))
            return [torch.stack((paths[i, :n], partners[i, :n]), 1)[None] + channel[:, None, None]
                    for i, (n, channel) in enumerate(zip(query_counts, channels.split(channel_counts)))]
        return [paths[i, :n][None] + channel[:, None]
                for i, (n, channel) in enumerate(zip(query_counts, channels.split(channel_counts)))]

    def _decode(self, paths: Sequence[Tensor], sort: bool = False) -> list[Tensor]:
        flat = torch.cat([path.flatten(0, 1) for path in paths])
        chunks = [self.decoder(flat[start:start + self.k_chunk_size])
                  for start in range(0, len(flat), self.k_chunk_size)]
        energies = torch.cat(chunks).float() * self.energy_scale_ev
        if sort:
            energies = energies.sort(-1).values
        counts = [path.shape[0] * path.shape[1] for path in paths]
        return [energy.reshape(*path.shape[:2], 12) for energy, path in zip(energies.split(counts), paths)]

    @staticmethod
    def _require_time_reversal_inputs(samples: Sequence[Mapping]) -> None:
        """Refuse inputs whose channels need not satisfy E(k) = E(-k).

        For the audited no-SOC, no-orbital-vector-potential scalar/collinear
        dataset, each spin block has a real-space conjugation K symmetry. This
        does not assert spinful T invariance of a fixed magnetic state, nor
        equality of up/down spectra. Unknown SOC and spinor inputs are refused.
        Called after encode_crystals has validated q_spin and channels.
        """
        spins = torch.stack([s["q_spin"] for s in samples])
        channels = torch.cat([s["channels"] for s in samples])
        allowed = ((spins[:, 5] == 1).all() & (spins[:, 3] == 1).all()
                   & (spins[:, 4] == 0).all() & (spins[:, 2] == 0).all() & (channels != 3).all())
        if not bool(allowed):
            raise ValueError("time_reversal requires spin-orbit-free scalar or collinear up/down channels; "
                             "SOC or spinor inputs are refused")

    def forward_batch(self, samples: Sequence[Mapping]) -> list[Tensor]:
        if self.head_type != "trajectory":
            for sample in samples:
                self._spectral_contract(sample)
        node_features, contexts = self.encode_crystals(samples)
        if self.time_reversal != "none":
            self._require_time_reversal_inputs(samples)
        if self.head_type == "hermitian":
            channels = self._channel_conditions(samples).split([len(s["channels"]) for s in samples])
            return [self.hermitian(contexts[i][None] + channels[i],
                                   s["k_frac"], self._pbc(s)) * self.energy_scale_ev
                    for i, s in enumerate(samples)]
        paths = self._point_latents(samples, contexts, node_features)
        if self.head_type == "hermitian_joint":
            channels = self._channel_conditions(samples).split([len(s["channels"]) for s in samples])
            return [self.hermitian(contexts[i][None] + channels[i], s["k_frac"],
                                   self._pbc(s), paths[i]) * self.energy_scale_ev
                    for i, s in enumerate(samples)]
        if self.trajectory_identity is not None:
            paths = self.trajectory_identity(paths, samples)
        return self._decode(paths, sort=self.head_type == "pointwise")

    def forward(self, sample: Mapping) -> Tensor:
        return self.forward_batch([sample])[0]

    @torch.no_grad()
    def hermitian_diagnostics(self, samples: Sequence[Mapping] | Mapping) -> dict[str, float | int]:
        """Inspect the gated residual without changing the training workflow.

        The reported mean weights each channel/query matrix equally across
        the batch. The optional reference offset is included in H_base.
        """
        if self.head_type != "hermitian_joint":
            raise ValueError("Residual diagnostics require hermitian_joint")
        samples = [samples] if isinstance(samples, Mapping) else list(samples)
        if not samples:
            raise ValueError("Residual diagnostics require at least one sample")
        for sample in samples:
            self._spectral_contract(sample)
        node_features, contexts = self.encode_crystals(samples)
        if self.time_reversal != "none":
            self._require_time_reversal_inputs(samples)
        paths = self._point_latents(samples, contexts, node_features)
        channels = self._channel_conditions(samples).split([len(s["channels"]) for s in samples])
        reports = [self.hermitian.residual_diagnostics(
            contexts[i][None] + channels[i], sample["k_frac"], self._pbc(sample), paths[i])
            for i, sample in enumerate(samples)]
        count = sum(report["matrix_count"] for report in reports)
        mean = sum(report["residual_to_base_frobenius_mean"] * report["matrix_count"]
                   for report in reports) / count
        return {"residual_gate": float(self.hermitian.residual_multiplier()),
                "residual_to_base_frobenius_mean": mean, "matrix_count": count}

    def forward_spectrum(self, sample: Mapping) -> Tensor:
        """Pointwise spectrum entry; does not certify training on compatible data."""
        if self.head_type == "trajectory":
            raise ValueError("A trajectory checkpoint has no trained pointwise spectrum entry")
        return self.forward_batch([sample])[0]

    def auxiliary_loss(self, samples: Sequence[Mapping], mask_probability: float = 0.15) -> Tensor:
        """TRAIN-only masked species reconstruction; masks all node physics too.

        Returns a material-balanced cross entropy.  No electronic labels, query
        coordinates or label-derived conditions participate.  The caller must
        filter material groups before supplying pretraining structures.
        """
        if self.species_decoder is None:
            return self.element_embedding.sum() * 0.0
        if not 0 < mask_probability <= 1:
            raise ValueError("mask_probability must be in (0,1]")
        masked, targets, masks = [], [], []
        for sample in samples:
            z = sample["z"]
            mask = torch.rand(len(z), device=z.device) < mask_probability
            if not bool(mask.any()):
                mask[torch.randint(len(z), (), device=z.device)] = True
            copy = dict(sample)
            copy["z"] = z.clone()
            copy["z"][mask] = 0
            copy["node_physics"] = sample["node_physics"].clone()
            copy["node_physics"][mask] = 0
            copy["species_mask"] = mask
            # Structure-only objective must not exploit the label reference
            # convention as an implicit sample-class feature.
            copy["reference_request"] = 0
            masked.append(copy)
            targets.append(z[mask] / z[mask].sum(-1, keepdim=True).clamp_min(1e-12))
            masks.append(mask)
        nodes, _ = self.encode_crystals(masked)
        losses = [-(target * F.log_softmax(self.species_decoder(node[mask]), -1)).sum(-1).mean()
                  for node, mask, target in zip(nodes, masks, targets)]
        return torch.stack(losses).mean()


__all__ = ["IntegerFourier", "LatentHermitianHead", "QueryResidualHermitianHead",
           "PeriodicNQSBandModel", "integer_modes"]
