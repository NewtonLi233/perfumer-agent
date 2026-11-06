"""Optional padded tensor training loss; diagnostic/evaluation paths stay unchanged."""
from collections.abc import Mapping, Sequence
import torch
from torch import Tensor
from torch.nn import functional as F
from .loss import RelativeSlotCompositeLoss, _huber
from .loss_core import _check, _check_contract


class BatchedRelativeSlotCompositeLoss(RelativeSlotCompositeLoss):
    """Same material/rank-balanced objective with fewer per-material launches."""

    def loss_only_tensors(self, predictions: Tensor | Sequence[Tensor], samples: Mapping | Sequence[Mapping],
                          step: int | None = None, total_steps: int | None = None, *,
                          reference_components=None) -> tuple[Tensor, dict]:
        predictions, samples = self._inputs(predictions, samples, step, total_steps)
        weights, _ = self.effective_weights(step)
        device = predictions[0].device
        channels = []
        lengths = []
        targets = []
        masks = []
        input_masks = []
        for prediction, sample in zip(predictions, samples):
            _check_contract(sample)
            target, mask = sample['y'], sample['label_mask']
            if (prediction.ndim != 3 or prediction.shape[-1] != 12 or min(prediction.shape[:2]) < 1
                    or target.shape != prediction.shape or mask.shape != prediction.shape):
                raise ValueError('Expected equal nonempty [S,K,12] prediction, target and label_mask')
            if mask.dtype != torch.bool:
                raise ValueError('label_mask must be boolean')
            if prediction.device != device:
                raise ValueError('Predictions in a batch must share a device')
            mask = mask.to(device=device)
            target = target.to(device=device, dtype=torch.float32)
            valid = (torch.as_tensor(sample['input_valid_mask'], device=device, dtype=torch.bool)
                     if 'input_valid_mask' in sample else torch.ones_like(mask))
            if valid.shape == prediction.shape[:2]:
                valid = valid[..., None].expand_as(mask)
            if valid.shape != mask.shape:
                raise ValueError('input_valid_mask must have shape [S,K] or [S,K,12]')
            channels.append(prediction.shape[0]); lengths.append(prediction.shape[1])
            targets.append(target); masks.append(mask); input_masks.append(valid)
        max_channels, max_k = max(channels), max(lengths)

        def pad_spectrum(values):
            return torch.stack([F.pad(value, (0, 0, 0, max_k-k, 0, max_channels-c))
                                for value, c, k in zip(values, channels, lengths)])

        p = pad_spectrum([value.float() for value in predictions])
        y = pad_spectrum(targets)
        mask = pad_spectrum(masks)
        input_valid = pad_spectrum(input_masks)
        axes = (1, 2, 3)
        _check(mask.any(dim=axes).all(), 'Each material requires at least one valid label', True)
        _check((~mask | input_valid).all(), 'Valid supervision cannot refer to an invalid input query', True)
        _check((torch.isfinite(p) | ~input_valid).all(), 'Every input-valid prediction must be finite', True)
        _check((torch.isfinite(y) | ~mask).all(), 'Valid target energies must be finite', True)
        prefix_max = y.masked_fill(~mask, -torch.inf).cummax(-1).values
        ordered = (prefix_max[..., :-1] <= y[..., 1:] + 1e-5) | ~mask[..., 1:]
        _check(ordered.all(), 'Fixed energy-rank targets must be ascending; trajectory labels are incompatible', True)
        p = torch.where(mask, p, 0.0)
        y = torch.where(mask, y, 0.0)

        def mean_material(values, valid, dimensions):
            return torch.where(valid, values, 0.0).sum(dim=dimensions) / valid.sum(dim=dimensions).clamp_min(1)

        energy = mean_material((p-y).abs(), mask, axes)
        objective = energy / self.energy_scale_ev
        if weights['material_bias'] or weights['relative_slot_center']:
            material_bias = mean_material(p-y, mask, axes)
            if weights['material_bias']:
                objective = objective + weights['material_bias']*_huber(material_bias/self.material_bias_scale_ev)
            if weights['relative_slot_center']:
                position_counts = mask.sum(dim=2)
                relative_centers = (p-y).sum(dim=2)/position_counts.clamp_min(1) - material_bias[:,None,None]
                objective = objective + weights['relative_slot_center']*mean_material(
                    _huber(relative_centers/self.relative_slot_center_scale_ev), position_counts>0, (1,2))
        if weights['shape'] or weights['rms']:
            counts = mask.sum(dim=2)
            denominator = counts.clamp_min(1)
            pc = torch.where(mask, p-(p.sum(dim=2)/denominator)[:, :, None], 0.0)
            yc = torch.where(mask, y-(y.sum(dim=2)/denominator)[:, :, None], 0.0)
            if weights['shape']:
                values = _huber((pc-yc)/self.shape_scale_ev)
                per_rank = torch.where(mask, values, 0.0).sum(dim=2)/denominator
                objective = objective + weights['shape']*mean_material(per_rank, counts>0, (1, 2))
            if weights['rms']:
                pvar, yvar = pc.square().sum(dim=2)/denominator, yc.square().sum(dim=2)/denominator
                eligible = (counts>=2) & (yvar>=self.rms_min_target_ev**2)
                eps2 = self.rms_epsilon_ev**2
                log_ratio = .5*((pvar+eps2).log()-(yvar+eps2).log())
                objective = objective + weights['rms']*mean_material(_huber(log_ratio/self.rms_log_scale), eligible, (1, 2))

        if weights['edge']:
            carts, edges_list, breaks_list = [], [], []
            edge_lengths = []
            for sample, k in zip(samples, lengths):
                if not all(key in sample for key in ('k_cart', 'k_edges', 'path_break_before')):
                    raise ValueError('Edge supervision requires k_cart, k_edges, and path_break_before')
                cart = torch.as_tensor(sample['k_cart'], device=device, dtype=torch.float32)
                edges = torch.as_tensor(sample['k_edges'], device=device)
                breaks = torch.as_tensor(sample['path_break_before'], device=device)
                if cart.shape != (k, 3):
                    raise ValueError('k_cart must have shape [K,3]')
                if edges.ndim != 2 or edges.shape[0] != 2 or edges.dtype != torch.long:
                    raise ValueError('k_edges must be int64 [2,E]')
                if breaks.shape != (k,) or breaks.dtype != torch.bool:
                    raise ValueError('path_break_before must be bool [K]')
                carts.append(F.pad(cart, (0, 0, 0, max_k-k)))
                edges_list.append(edges); edge_lengths.append(edges.shape[1])
                breaks_list.append(F.pad(breaks, (0, max_k-k)))
            cart = torch.stack(carts)
            breaks = torch.stack(breaks_list)
            _check(torch.isfinite(cart).all(), 'k_cart must be finite', True)
            _check(breaks[:, 0].all(), 'First query must start a path segment', True)
            max_edges = max(edge_lengths)
            if max_edges:
                edges = torch.stack([F.pad(value, (0, max_edges-value.shape[1])) for value in edges_list])
                positions = torch.arange(max_edges, device=device)[None]
                exists = positions < torch.tensor(edge_lengths, device=device)[:, None]
                k_counts = torch.tensor(lengths, device=device)[:, None]
                in_bounds = ((edges>=0) & (edges<k_counts[:, None])) | ~exists[:, None]
                _check(in_bounds.all(), 'k_edges out of bounds', True)
                first, second = edges[:, 0], edges[:, 1]
                low, high = torch.minimum(first, second), torch.maximum(first, second)
                # Every padding edge has a distinct key outside the real range.
                keys = torch.where(exists, low*k_counts+high, k_counts.square()+positions).sort(dim=1).values
                _check((keys[:, 1:]!=keys[:, :-1]).all(), 'k_edges contains duplicate undirected query pairs', True)
                batch_ids = torch.arange(len(samples), device=device)[:, None]
                distance = torch.linalg.vector_norm(cart[batch_ids, second]-cart[batch_ids, first], dim=-1)
                prefix = breaks.long().cumsum(dim=1)
                legal = exists & (high-low==1) & (distance>self.edge_min_distance_inv_angstrom) & (prefix.gather(1, high)==prefix.gather(1, low))
                first_index = first[:, None, :, None].expand(-1, max_channels, -1, 12)
                second_index = second[:, None, :, None].expand(-1, max_channels, -1, 12)
                valid = mask.gather(2, first_index) & mask.gather(2, second_index) & legal[:, None, :, None]
                if self.exclude_near_degenerate_edges:
                    pair_valid = mask[..., :, None] & mask[..., None, :]
                    off_diag = ~torch.eye(12, device=device, dtype=torch.bool)
                    ambiguous = (((y[..., :, None]-y[..., None, :]).abs()<=self.crossing_tolerance_ev) & pair_valid & off_diag).any(-1)
                    if any(count and sample.get('unresolved_crossing_mask') is not None for sample, count in zip(samples, edge_lengths)):
                        supplied_masks = []
                        for sample, c, k, edge_count in zip(samples, channels, lengths, edge_lengths):
                            supplied = sample.get('unresolved_crossing_mask') if edge_count else None
                            if supplied is None:
                                supplied = torch.zeros((c, k, 12), device=device, dtype=torch.bool)
                            else:
                                supplied = torch.as_tensor(supplied, device=device)
                                if supplied.shape != (c, k, 12) or supplied.dtype != torch.bool:
                                    raise ValueError('unresolved_crossing_mask must be bool [S,K,12]')
                            supplied_masks.append(supplied)
                        ambiguous = ambiguous | pad_spectrum(supplied_masks)
                    valid = valid & ~ambiguous.gather(2, first_index) & ~ambiguous.gather(2, second_index)
                residual = (p.gather(2, second_index)-p.gather(2, first_index))-(y.gather(2, second_index)-y.gather(2, first_index))
                objective = objective + weights['edge']*mean_material(_huber(residual/self.edge_scale_ev), valid, axes)
        packet = self._reference_supervision(predictions, samples, reference_components, asynchronous=True)
        objective = (objective + weights['reference_center'] * packet['reference_center']
                     + weights['relative_spectrum'] * packet['relative_spectrum'])
        _check(torch.isfinite(objective).all(), 'Composite objective is nonfinite', True)
        return objective.mean(), {'mae_ev_tensor': energy.detach().mean(),
                                  **self._reference_training_metrics(packet)}
