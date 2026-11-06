"""Periodic crystal encoder and relative twelve-slot joint Hermitian head.

The public tensor convention follows the existing cache: lattice *rows* contain
real-space basis vectors, hence r = f @ lattice and k = q @ reciprocal.  This is
the transpose of the column-vector convention A=[a1,a2,a3].  No basis reduction
is performed here. All query dependence goes through IntegerFourier.

This package enables only hermitian_joint, conditioned on the agent's task
and a metal first-k anchor. No absolute band indices are inputs. A query's
prediction is independent of query order/count for a fixed task, anchor and
explicit reference-K set. The optional energy-reference layer uses one scalar
for every physical spin channel and slot of a material, without label access.
The latent matrix is not a KS Hamiltonian. Legacy helper definitions are
retained for traceability but cannot be selected by this package's constructor.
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
from .contract import SPECTRAL_CONTRACT, FORBIDDEN_MODEL_KEYS


def _mlp(inputs: int, hidden: int, outputs: int) -> nn.Sequential:
    return nn.Sequential(nn.Linear(inputs, hidden), nn.SiLU(), nn.Linear(hidden, outputs))


def _assert_tensor(condition: Tensor, message: str) -> None:
    """Retain validation without a CUDA-to-host scalar read on valid inputs."""
    if condition.is_cuda and hasattr(torch, "_assert_async"):
        torch._assert_async(condition, message)
    elif not bool(condition):
        raise ValueError(message)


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
    def __init__(self, hidden: int, edge_dim: int, expansion: float = 2.75):
        super().__init__()
        self.norm = nn.LayerNorm(hidden)
        self.edge_mlp = _mlp(2 * hidden + edge_dim, hidden, hidden)
        self.update_mlp = _mlp(2 * hidden, int(hidden * expansion), hidden)
        self.out_norm = nn.LayerNorm(hidden)

    def forward(self, nodes: Tensor, edge_index: Tensor, edges: Tensor, envelope: Tensor) -> Tensor:
        source, target = edge_index
        normalized = self.norm(nodes)
        messages = self.edge_mlp(torch.cat((normalized[source], normalized[target], edges), -1))
        messages = messages * envelope[:, None]
        aggregate = torch.zeros_like(nodes).index_add(0, target, messages)
        degree = nodes.new_zeros((len(nodes), 1)).index_add(0, target, envelope[:, None]).clamp_min(1)
        return nodes + self.update_mlp(torch.cat((self.out_norm(nodes), aggregate / degree), -1))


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
                 k_chunk_size: int = 2048):
        super().__init__()
        if type(band_count) is not int or band_count < 1 or type(k_chunk_size) is not int or k_chunk_size < 1:
            raise ValueError("band_count and k_chunk_size must be positive integers")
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
        self.band_count = band_count
        self.k_chunk_size = k_chunk_size
        self.register_buffer("modes", integer_modes_tensor)
        self.coefficients = nn.Linear(hidden_dim, 2 * (1 + len(modes)) * band_count ** 2)
        nn.init.normal_(self.coefficients.weight, std=0.01 / math.sqrt(hidden_dim))
        nn.init.zeros_(self.coefficients.bias)

    def _validate_queries(self, q: Tensor, pbc: Tensor) -> Tensor:
        pbc = torch.as_tensor(pbc, device=q.device, dtype=torch.bool)
        if (pbc.shape != (3,) or q.ndim != 2 or q.shape[1] != 3 or not len(q)
                or not bool(torch.isfinite(q).all())):
            raise ValueError("Expected nonempty finite q[K,3] and pbc[3]")
        # Fixed-shape masking avoids CUDA's dynamic boolean-index extraction.
        if bool(torch.where(pbc, 0.0, q.abs()).gt(1e-7).any()):
            raise ValueError("Hermitian head is only defined at zero nonperiodic momentum")
        return pbc

    @staticmethod
    def _validate_context(context: Tensor) -> None:
        if context.ndim != 2 or not len(context) or not bool(torch.isfinite(context).all()):
            raise ValueError("Expected finite context[S,H]")

    def _validate_batch(self, contexts: Sequence[Tensor], queries: Sequence[Tensor],
                        pbcs: Sequence[Tensor]) -> list[Tensor]:
        """Validate all requests with one synchronization, retaining scalar errors.

        This is an internal call path, never a sample-provided validation flag.
        The public single-material entry points still validate independently.
        """
        if not contexts or len(contexts) != len(queries) or len(contexts) != len(pbcs):
            raise ValueError("Expected matching nonempty context, query and pbc sequences")
        normalized_pbcs, valid = [], []
        for context, q, pbc in zip(contexts, queries, pbcs):
            pbc = torch.as_tensor(pbc, device=q.device, dtype=torch.bool)
            if pbc.shape != (3,) or q.ndim != 2 or q.shape[1] != 3 or not len(q):
                raise ValueError("Expected nonempty finite q[K,3] and pbc[3]")
            if context.ndim != 2 or not len(context):
                raise ValueError("Expected finite context[S,H]")
            normalized_pbcs.append(pbc)
            valid.extend((torch.isfinite(q).all(),
                          torch.where(pbc, 0.0, q.abs()).le(1e-7).all(),
                          torch.isfinite(context).all()))
        valid_batch = torch.stack(valid).all()
        if valid_batch.is_cuda and hasattr(torch, "_assert_async"):
            torch._assert_async(valid_batch, "Invalid Hermitian query or context values")
        elif not bool(valid_batch):
            for context, q, pbc in zip(contexts, queries, normalized_pbcs):
                self._validate_queries(q, pbc)
                self._validate_context(context)
            raise ValueError("Invalid Hermitian inputs")
        return normalized_pbcs

    def _matrices_validated(self, context: Tensor) -> tuple[Tensor, Tensor]:
        count, bands = context.shape[0], self.band_count
        values = self.coefficients(context.float()).reshape(count, 1 + len(self.modes), bands, bands, 2)
        matrices = torch.complex(values[..., 0], values[..., 1]) / math.sqrt(bands)
        h0 = (matrices[:, 0] + matrices[:, 0].mH) * 0.5
        return h0, matrices[:, 1:]

    def _matrices(self, context: Tensor) -> tuple[Tensor, Tensor]:
        self._validate_context(context)
        return self._matrices_validated(context)

    def _assemble(self, h0: Tensor, transfers: Tensor, q: Tensor, pbc: Tensor) -> Tensor:
        reduced = torch.where(pbc, torch.remainder(q.double(), 1.0), 0.0)
        angles = (2 * math.pi * (reduced @ self.modes.double().T)).float()
        phases = torch.complex(angles.cos(), angles.sin())
        hopping = torch.einsum("km,smij->skij", phases, transfers)
        return h0[:, None] + hopping + hopping.mH

    def matrix(self, context: Tensor, q: Tensor, pbc: Tensor) -> Tensor:
        """Diagnostic full matrix; inference forward below bounds eigensolver chunks."""
        pbc = self._validate_queries(q, pbc)
        with torch.autocast(device_type=context.device.type, enabled=False):
            return self._assemble(*self._matrices(context), q, pbc)

    def forward(self, context: Tensor, q: Tensor, pbc: Tensor) -> Tensor:
        pbc = self._validate_queries(q, pbc)
        self._validate_context(context)
        return self._forward_validated(context, q, pbc)

    def forward_batch(self, contexts: Sequence[Tensor], queries: Sequence[Tensor],
                      pbcs: Sequence[Tensor]) -> list[Tensor]:
        pbcs = self._validate_batch(contexts, queries, pbcs)
        return [self._forward_validated(context, q, pbc)
                for context, q, pbc in zip(contexts, queries, pbcs)]

    def _forward_validated(self, context: Tensor, q: Tensor, pbc: Tensor) -> Tensor:
        # Coefficients depend on crystal, spin and the requested fixed band
        # range only. They never depend on the query list or its ordering.
        # Chunking bounds each eigensolver input. Autograd may retain results
        # across chunks, so this does not claim constant total training memory.
        with torch.autocast(device_type=context.device.type, enabled=False):
            h0, transfers = self._matrices_validated(context)
            chunk_size = max(1, self.k_chunk_size // len(context))
            return torch.cat([torch.linalg.eigvalsh(self._assemble(h0, transfers, chunk, pbc))
                              for chunk in q.split(chunk_size)], dim=1).float()


class QueryResidualHermitianHead(LatentHermitianHead):
    """Periodic Fourier matrices plus an independent-query Hermitian residual.

    The residual receives only the containing model's periodic query latent:
    IntegerFourier(q), crystal context and query-to-atom attention. It never sees
    raw q, query order, path endpoints or another query. A small fixed positive
    scale keeps the residual trainable from initialization. This remains a
    latent spectral model, without an orbital or wavefunction interpretation.
    """
    def __init__(self, hidden_dim: int, band_count: int = 12, modes=None,
                 k_chunk_size: int = 2048, residual_scale: float = 0.05,
                 checkpoint_chunks: bool = False):
        if not math.isfinite(residual_scale) or residual_scale <= 0:
            raise ValueError("Hermitian residual_scale must be finite and positive")
        super().__init__(hidden_dim, band_count,
                         integer_modes(4) if modes is None else modes, k_chunk_size)
        self.hidden_dim = hidden_dim
        self.checkpoint_chunks = bool(checkpoint_chunks)
        self.residual_norm = nn.LayerNorm(hidden_dim)
        self.residual_decoder = _mlp(hidden_dim, hidden_dim, 2 * band_count ** 2)
        # Do not zero the last layer: that would initially block query/atom
        # attention gradients through this branch.
        nn.init.normal_(self.residual_decoder[-1].weight, std=0.01 / math.sqrt(hidden_dim))
        nn.init.zeros_(self.residual_decoder[-1].bias)
        self.register_buffer("residual_scale", torch.tensor(float(residual_scale)))

    def _validate_latents(self, context: Tensor, q: Tensor, latents: Tensor) -> None:
        if latents.shape != (len(context), len(q), self.hidden_dim):
            raise ValueError("Independent query latents require [S,K,hidden_dim]")

    def _residual_matrix(self, latents: Tensor) -> Tensor:
        values = self.residual_decoder(self.residual_norm(latents.float()))
        values = values.reshape(*latents.shape[:2], self.band_count, self.band_count, 2)
        raw = torch.complex(values[..., 0], values[..., 1]) / math.sqrt(self.band_count)
        return self.residual_scale * (raw + raw.mH) * 0.5

    def _eigenvalue_chunk(self, h0: Tensor, transfers: Tensor, q: Tensor,
                         pbc: Tensor, latents: Tensor) -> Tensor:
        matrix = self._assemble(h0, transfers, q, pbc) + self._residual_matrix(latents)
        # The sum is Hermitian algebraically; project once to remove asymmetric
        # FP32 summation rounding before eigvalsh reads a single triangle.
        matrix = (matrix + matrix.mH) * 0.5
        return torch.linalg.eigvalsh(matrix).float()

    def matrix(self, context: Tensor, q: Tensor, pbc: Tensor, latents: Tensor) -> Tensor:
        """Diagnostic full matrices; forward bounds both branches in chunks."""
        pbc = self._validate_queries(q, pbc)
        self._validate_latents(context, q, latents)
        with torch.autocast(device_type=context.device.type, enabled=False):
            matrix = self._assemble(*self._matrices(context), q, pbc) + self._residual_matrix(latents)
            return (matrix + matrix.mH) * 0.5

    def forward(self, context: Tensor, q: Tensor, pbc: Tensor, latents: Tensor) -> Tensor:
        pbc = self._validate_queries(q, pbc)
        self._validate_latents(context, q, latents)
        self._validate_context(context)
        return self._forward_validated(context, q, pbc, latents)

    def forward_batch(self, contexts: Sequence[Tensor], queries: Sequence[Tensor],
                      pbcs: Sequence[Tensor], latents: Sequence[Tensor]) -> list[Tensor]:
        pbcs = self._validate_batch(contexts, queries, pbcs)
        if len(latents) != len(contexts):
            raise ValueError("Expected one independent query latent tensor per context")
        for context, q, latent in zip(contexts, queries, latents):
            self._validate_latents(context, q, latent)
        if any(len(context) > self.k_chunk_size for context in contexts):
            # Even a deliberately tiny row cap must be respected when a
            # material has more channels than the cap.
            expanded = [(context[c:c+1], q, pbc, latent[c:c+1])
                        for context, q, pbc, latent in zip(contexts, queries, pbcs, latents)
                        for c in range(len(context))]
            parts = self.forward_batch(*zip(*expanded))
            results, offset = [], 0
            for context in contexts:
                results.append(torch.cat(parts[offset:offset + len(context)], dim=0))
                offset += len(context)
            return results
        # Eigensolvers synchronize with the host on CUDA. Fuse independent
        # materials into bounded row batches, preserving every channel/query.
        # Only matrices with the same 12x12 shape are joined; no attention or
        # other operation mixes rows, so query subset/order semantics stay fixed.
        with torch.autocast(device_type=contexts[0].device.type, enabled=False):
            h0, transfers = self._matrices_validated(torch.cat(list(contexts)))
            results = [[] for _ in contexts]
            pending = []
            pending_rows = 0

            def flush():
                nonlocal pending_rows
                if not pending:
                    return
                matrices = torch.cat([entry[3] for entry in pending])
                rows = torch.cat([entry[4] for entry in pending])
                if self.training and self.checkpoint_chunks and torch.is_grad_enabled():
                    values = checkpoint(self._eigenvalue_rows, matrices, rows, use_reentrant=False)
                else:
                    values = self._eigenvalue_rows(matrices, rows)
                offset = 0
                for material, channels, query_count, matrix, _ in pending:
                    count = len(matrix)
                    results[material].append(values[offset:offset + count].reshape(channels, query_count, self.band_count))
                    offset += count
                pending.clear()
                pending_rows = 0

            context_offset = 0
            for material, (context, q, pbc, latent) in enumerate(zip(contexts, queries, pbcs, latents)):
                channel_count = len(context)
                current_h0 = h0[context_offset:context_offset + channel_count]
                current_transfers = transfers[context_offset:context_offset + channel_count]
                context_offset += channel_count
                query_chunk = max(1, self.k_chunk_size // channel_count)
                for start in range(0, len(q), query_chunk):
                    current_q = q[start:start + query_chunk]
                    row_count = channel_count * len(current_q)
                    if pending and pending_rows + row_count > self.k_chunk_size:
                        flush()
                    matrix = self._assemble(current_h0, current_transfers, current_q, pbc).flatten(0, 1)
                    rows = latent[:, start:start + query_chunk].flatten(0, 1)
                    pending.append((material, channel_count, len(current_q), matrix, rows))
                    pending_rows += row_count
                    if pending_rows >= self.k_chunk_size:
                        flush()
            flush()
            return [torch.cat(parts, dim=1) for parts in results]

    def _eigenvalue_rows(self, matrices: Tensor, latents: Tensor) -> Tensor:
        matrices = matrices + self._residual_matrix(latents[None])[0]
        matrices = (matrices + matrices.mH) * 0.5
        return torch.linalg.eigvalsh(matrices).float()

    def _forward_validated(self, context: Tensor, q: Tensor, pbc: Tensor, latents: Tensor) -> Tensor:
        with torch.autocast(device_type=context.device.type, enabled=False):
            h0, transfers = self._matrices_validated(context)
            chunk_size = max(1, self.k_chunk_size // len(context))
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
    """Configurable periodic crystal encoder and relative twelve-slot spectral head.

    reference_request is an EXPLICIT requested label convention: 0 means E−EF,
    1 means E−VBM.  It is not an automatic metal classifier and supplies neither
    reference energy numerically.  Deployments must request a convention, or
    request both; the model never reads is_metal, gap, labels, original indices,
    path lengths, raw Cartesian k, or output-derived magnetic properties.
    """
    def __init__(self, global_dim: int = 84, node_dim: int = 112,
                 hidden_dim: int = 320, message_layers: int = 6,
                 context_hidden_dim: int = 128, radial_dim: int = 32,
                 cutoff: float = 5.0, head_type: str = "hermitian_joint",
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
                 energy_reference_mode: str = "none",
                 reference_hidden_dim: int = 64):
        super().__init__()
        if head_type not in ("trajectory", "pointwise", "hermitian", "hermitian_joint"):
            raise ValueError("Unknown head_type")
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
        self.output_semantics = output_semantics or "fixed_full_path_12_slots"
        if head_type != "hermitian_joint" or self.output_semantics != "fixed_full_path_12_slots":
            raise ValueError("This package requires hermitian_joint and fixed_full_path_12_slots")
        if energy_reference_mode not in ("none", "shared_vbm_learned_metal_v1"):
            raise ValueError("Unknown energy reference mode")
        if type(reference_hidden_dim) is not int or reference_hidden_dim < 1:
            raise ValueError("reference_hidden_dim must be a positive integer")
        self.energy_reference_mode = energy_reference_mode
        self.reference_hidden_dim = reference_hidden_dim
        self.fourier = IntegerFourier(max_harmonic)
        self.element_embedding = nn.Parameter(torch.empty(119, hidden_dim))
        nn.init.normal_(self.element_embedding, std=1 / math.sqrt(hidden_dim))
        self.node_physics = nn.Linear(node_dim, hidden_dim, bias=False) if node_dim else None
        self.crystal_embedding = nn.Embedding(8, 32)
        self.reference_embedding = nn.Embedding(2, 16)
        self.context_encoder = _mlp(global_dim + 19 + 32 + 16 + 6 + 3, hidden_dim, hidden_dim)
        self.node_norm = nn.LayerNorm(hidden_dim)
        self.blocks = nn.ModuleList(PeriodicMessageBlock(hidden_dim, radial_dim + 9, message_expansion)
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
        self.task_request_encoder = _mlp(2 + self.fourier.output_dim, 32, hidden_dim)
        self.trajectory_identity = PeriodicTrajectoryIdentity(hidden_dim, context_hidden_dim) if head_type == "trajectory" else None
        self.decoder = (nn.Sequential(nn.Linear(hidden_dim, 2 * hidden_dim), nn.SiLU(),
                                     nn.Linear(2 * hidden_dim, hidden_dim), nn.SiLU(), nn.Linear(hidden_dim, 12))
                         if head_type not in ("hermitian", "hermitian_joint") else None)
        if head_type == "hermitian_joint":
            self.hermitian = QueryResidualHermitianHead(
                hidden_dim, modes=integer_modes(max_harmonic) if hermitian_modes is None else hermitian_modes,
                k_chunk_size=k_chunk_size, residual_scale=hermitian_residual_scale,
                checkpoint_chunks=checkpoint_chunks)
        else:
            self.hermitian = (LatentHermitianHead(hidden_dim, modes=hermitian_modes, k_chunk_size=k_chunk_size)
                              if head_type == "hermitian" else None)
        self.species_decoder = nn.Linear(hidden_dim, 119) if masked_species else None
        self.mask_token = nn.Parameter(torch.zeros(hidden_dim)) if masked_species else None
        self.register_buffer("radial_centers", torch.linspace(0, cutoff, radial_dim))
        self.register_buffer("energy_scale_ev", torch.tensor(float(energy_scale_ev)))
        # Keep this optional module after the historical modules so mode=none
        # preserves both the parameter schema and seeded initialization exactly.
        self.metal_reference_head = (_mlp(hidden_dim, reference_hidden_dim, 1)
                                     if energy_reference_mode != "none" else None)
        if self.metal_reference_head is not None:
            nn.init.normal_(self.metal_reference_head[-1].weight,
                            std=0.01 / math.sqrt(reference_hidden_dim))
            nn.init.zeros_(self.metal_reference_head[-1].bias)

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
    def _spectral_contract_shape(sample: Mapping) -> Tensor:
        contract = sample.get("spectral_contract")
        if not isinstance(contract, Mapping) or dict(contract) != SPECTRAL_CONTRACT:
            raise ValueError("relative-12slot-v1 spectral contract required")
        if FORBIDDEN_MODEL_KEYS.intersection(sample):
            raise ValueError("Absolute band indices, boundaries and reference offsets are forbidden")
        kind = sample.get("task_request")
        if type(kind) is not int or kind not in (0, 1):
            raise ValueError("Agent-specified task_request 0=metal, 1=nonmetal required")
        if PeriodicNQSBandModel._reference(sample) != kind:
            raise ValueError("Agent target kind and reference convention disagree")
        anchor = sample.get("anchor_k_frac")
        if not isinstance(anchor, Tensor) or anchor.shape != (3,):
            raise ValueError("Explicit anchor_k_frac[3] required; nonmetal uses zeros")
        return anchor

    @staticmethod
    def _spectral_contract(sample: Mapping) -> None:
        anchor = PeriodicNQSBandModel._spectral_contract_shape(sample)
        if not bool(torch.isfinite(anchor).all()):
            raise ValueError("Anchor coordinates must be finite")

    def _spectral_contract_batch(self, samples: Sequence[Mapping]) -> None:
        anchors = torch.stack([self._spectral_contract_shape(sample) for sample in samples])
        _assert_tensor(torch.isfinite(anchors).all(), "Anchor coordinates must be finite")

    def _channel_conditions(self, samples: Sequence[Mapping]) -> Tensor:
        channels = self.channel_projection(self.channel_embedding(torch.cat([s["channels"] for s in samples])))
        # The old absolute-rank encoder is removed. Metal window selection is
        # conditioned on the supplied first-k anchor, not on any band count.
        kinds = torch.tensor([s["task_request"] for s in samples], device=channels.device)
        anchors = torch.stack([s["anchor_k_frac"] for s in samples])
        pbcs = torch.stack([self._pbc(s) for s in samples])
        anchor_features = self.fourier.forward_rows(anchors, pbcs)
        anchor_features = anchor_features * (kinds == 0)[:, None]
        features = torch.cat((F.one_hot(kinds, 2).float(), anchor_features), -1)
        encoded = self.task_request_encoder(features)
        counts = torch.tensor([len(s["channels"]) for s in samples], device=channels.device)
        return channels + torch.repeat_interleave(encoded, counts, dim=0, output_size=len(channels))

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
        valid_batch = valid.all()
        if valid_batch.is_cuda and hasattr(torch, "_assert_async"):
            torch._assert_async(valid_batch, "Invalid physical conditions")
        elif not bool(valid_batch):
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
        for block in self.blocks:
            if self.training and self.checkpoint_messages and torch.is_grad_enabled():
                nodes = checkpoint(block, nodes, edge_index, edge_features, envelope, use_reentrant=False)
            else:
                nodes = block(nodes, edge_index, edge_features, envelope)
        if self.global_attention is not None:
            nodes = self.global_attention(nodes, counts)
        pooled = nodes.new_zeros((len(samples), self.hidden_dim)).index_add(0, ids, nodes)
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
                       node_features: Sequence[Tensor],
                       channel_conditions: Tensor | None = None) -> list[Tensor]:
        query_counts = [len(s["k_frac"]) for s in samples]
        if min(query_counts) < 1:
            raise ValueError("At least one query per crystal is required")
        coords = torch.cat([s["k_frac"] for s in samples])
        pbcs = torch.cat([self._pbc(s).expand(n, -1) for s, n in zip(samples, query_counts)])
        phis = self.fourier.forward_rows(coords, pbcs).split(query_counts)
        inputs = pad_sequence([torch.cat((context.expand(n, -1), phi), -1)
                               for context, n, phi in zip(contexts, query_counts, phis)], batch_first=True)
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
        chunks = []
        # Bound the total query activation size while batching the crystals.
        chunk_size = max(1, self.k_chunk_size // len(samples))
        for start in range(0, inputs.shape[1], chunk_size):
            current = inputs[:, start:start + chunk_size]
            if self.training and self.checkpoint_chunks and torch.is_grad_enabled():
                chunks.append(checkpoint(self._query_rows, current, keys, values, invalid, use_reentrant=False))
            else:
                chunks.append(self._query_rows(current, keys, values, invalid))
        paths = torch.cat(chunks, 1)
        channel_counts = [len(s["channels"]) for s in samples]
        channels = self._channel_conditions(samples) if channel_conditions is None else channel_conditions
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

    def _raw_spectra_from_encoded(self, samples: Sequence[Mapping],
                                  node_features: Sequence[Tensor], contexts: Tensor,
                                  channel_conditions: Tensor) -> list[Tensor]:
        """Decode raw eV spectra, reusing the same encoded crystal for references.

        This helper has no reference-layer recursion and reads no labels or
        label-validity masks. Extra reference queries alter only k_frac; all
        structure, physical spin channels and task conditions remain identical.
        """
        if self.head_type == "hermitian":
            channels = channel_conditions.split([len(s["channels"]) for s in samples])
            spectra = self.hermitian.forward_batch(
                [contexts[i][None] + channels[i] for i in range(len(samples))],
                [s["k_frac"] for s in samples], [self._pbc(s) for s in samples])
            return [spectrum * self.energy_scale_ev for spectrum in spectra]
        paths = self._point_latents(samples, contexts, node_features, channel_conditions)
        if self.head_type == "hermitian_joint":
            channels = channel_conditions.split([len(s["channels"]) for s in samples])
            spectra = self.hermitian.forward_batch(
                [contexts[i][None] + channels[i] for i in range(len(samples))],
                [s["k_frac"] for s in samples], [self._pbc(s) for s in samples], paths)
            return [spectrum * self.energy_scale_ev for spectrum in spectra]
        if self.trajectory_identity is not None:
            paths = self.trajectory_identity(paths, samples)
        return self._decode(paths, sort=self.head_type == "pointwise")

    @staticmethod
    def _nonmetal_reference_queries(sample: Mapping) -> Tensor:
        reference = sample.get("reference_k_frac")
        query = sample["k_frac"]
        if (not isinstance(reference, Tensor) or reference.ndim != 2
                or reference.shape[1] != 3 or not len(reference)
                or not reference.is_floating_point() or reference.device != query.device):
            raise ValueError("Nonmetal alignment requires explicit finite reference_k_frac[R,3] on the query device")
        _assert_tensor(torch.isfinite(reference).all(), "Nonfinite reference_k_frac")
        return reference

    def _align_energy_references(self, samples: Sequence[Mapping], spectra: Sequence[Tensor],
                                 node_features: Sequence[Tensor], contexts: Tensor,
                                 channel_conditions: Tensor, *,
                                 return_reference_components: bool = False):
        """Apply one differentiable, material-wide reference in energy units.

        Nonmetals: max slot 6 over the declared complete reference-K set and
        ALL physical spin channels is exactly zero. Metals: the raw complete
        anchor spectrum's common mean fixes the gauge, followed by a learned
        shared reference offset. That offset is not a guaranteed physical EF.

        No reference is cached between calls/optimizer updates. In particular,
        neither the current query subset nor an eigensolver chunk can select a
        new nonmetal zero. Reference scalars must remain in the autograd graph.
        """
        channels = channel_conditions.split([len(s["channels"]) for s in samples])
        reference_spectra: dict[int, Tensor] = {}
        extra_indices, extra_samples = [], []
        metal_indices = []
        for i, sample in enumerate(samples):
            if sample["task_request"] == 1:
                reference = self._nonmetal_reference_queries(sample)
                # The full-path adapter aliases this tensor in the normal
                # training path, so no device synchronization is needed there.
                query = sample["k_frac"]
                same = reference is query or (
                    reference.shape == query.shape and torch.equal(reference, query))
                if same:
                    reference_spectra[i] = spectra[i]
                    continue
            else:
                metal_indices.append(i)
                # A one-point raw anchor evaluation is cheap and avoids a
                # per-material GPU-to-host test when the query subset omits it.
                reference = sample["anchor_k_frac"].reshape(1, 3)
            extra_indices.append(i)
            extra_samples.append(dict(sample, k_frac=reference))
        if extra_indices:
            extra = self._raw_spectra_from_encoded(
                extra_samples, [node_features[i] for i in extra_indices],
                contexts[extra_indices], torch.cat([channels[i] for i in extra_indices]))
            reference_spectra.update(zip(extra_indices, extra))
        offsets: dict[int, Tensor] = {}
        if metal_indices:
            # Crystal context contains the physical/reference conditions;
            # channel conditions additionally contain task and first-K anchor.
            inputs = torch.stack([contexts[i] + channels[i].mean(dim=0) for i in metal_indices])
            learned = self.metal_reference_head(inputs).squeeze(-1) * self.energy_scale_ev
            offsets.update(zip(metal_indices, learned.unbind(0)))
        result, components = [], []
        for i, sample in enumerate(samples):
            if sample["task_request"] == 1:
                reference = reference_spectra[i][..., 5].amax()
                aligned = spectra[i] - reference
                center = aligned.new_zeros(())
                relative = aligned
            else:
                # mean eigenvalue = mean trace/12 of the ENTIRE raw H(k0),
                # including the query residual, with one mean across channels.
                # Expose the two existing branches before adding them. This
                # keeps spectrum-only supervision independent of the scalar
                # head, and scalar-only supervision independent of the raw
                # spectral decoder. Both still train the shared encoder.
                relative = spectra[i] - reference_spectra[i].mean()
                center = -offsets[i]
                aligned = relative + center
            result.append(aligned)
            if return_reference_components:
                components.append(dict(center_ev=center, relative_spectrum_ev=relative,
                    is_metal=sample["task_request"] == 0))
        return (result, components) if return_reference_components else result

    def _forward_batch(self, samples: Sequence[Mapping], *,
                       return_reference_components: bool = False):
        if not samples:
            raise ValueError("At least one crystal is required")
        if self.head_type != "trajectory":
            self._spectral_contract_batch(samples)
        if self.energy_reference_mode != "none":
            for sample in samples:
                if sample["task_request"] == 1:
                    self._nonmetal_reference_queries(sample)
        node_features, contexts = self.encode_crystals(samples)
        channel_conditions = self._channel_conditions(samples)
        spectra = self._raw_spectra_from_encoded(samples, node_features, contexts, channel_conditions)
        if self.energy_reference_mode == "none":
            if return_reference_components:
                raise ValueError("Reference components require an explicit energy reference layer")
            return spectra
        return self._align_energy_references(samples, spectra, node_features, contexts,
            channel_conditions, return_reference_components=return_reference_components)

    def forward_batch(self, samples: Sequence[Mapping]) -> list[Tensor]:
        """Predict original-reference energies using model inputs only."""
        return self._forward_batch(samples)

    def forward_batch_with_reference(self, samples: Sequence[Mapping]):
        """Return energies and differentiable reference/relative-spectrum branches.

        This adds no parameters and reads no labels. For metals center_ev=-mu
        is shared by all physical spins, and the complete anchor mean of the
        relative spectrum is zero. Nonmetal VBM alignment is unchanged; its
        zero center is not a separately learned or supervised scalar.
        """
        return self._forward_batch(samples, return_reference_components=True)

    def forward(self, sample: Mapping) -> Tensor:
        return self.forward_batch([sample])[0]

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
