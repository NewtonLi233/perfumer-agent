"""Composite energy/shape/RMS/edge loss for the declared twelve fixed path slots.

J = mean_material[MAE/energy_scale_ev + w_shape*shape_huber
                  + w_rms*log_rms_huber + w_edge*increment_huber
                  + w_bias*material_bias_huber + w_centers*relative_slot_center_huber
                  + w_reference*metal_reference_center_huber
                  + w_relative*metal_relative_spectrum_huber].
Every objective term is dimensionless. Original-reference eV MAE remains the
separate primary metric. This module never chooses a model, starts training,
changes a reference zero, sorts predictions, matches bands, or infers a gap.
"""
from __future__ import annotations

from collections.abc import Mapping, Sequence
import math
from pathlib import Path
import sys

import torch
from torch import Tensor, nn
from torch.nn import functional as F

from .loss_core import _check, _mean, _validate


def _huber(values: Tensor) -> Tensor:
    """rho(z)=z^2/2 if |z|<=1, else |z|-1/2; dimensionless."""
    return F.smooth_l1_loss(values, torch.zeros_like(values), reduction='none', beta=1.0)


class RelativeSlotCompositeLoss(nn.Module):
    """Head-agnostic loss on [channel, k, relative_slot] energies in eV.

    Defaults are unvalidated candidates, not optimized hyperparameters.
    Setting all auxiliary weights to zero gives MAE / 0.10 eV, not the old
    trainer's numerically unscaled MAE. Default auxiliary weights are fixed;
    optional warmup multiplies only auxiliaries by min(step/warmup, 1).
    ``step`` counts successful updates BEFORE the current update.

    Shape/RMS center each channel/slot across its entire declared path, because
    the selected slots remain fixed across path breaks. Edge increments
    use only legal within-segment neighboring queries; they never divide by dk.
    Exactly flat predictions have zero RMS-term gradient; shape/edge (and the
    absolute term) supply non-flat target information to escape that symmetry.
    """

    objective = 'relative_slot_normalized_energy_shape_logrms_edge_candidate_v1'
    primary_metric = 'relative_slot_mae_ev'
    objective_unit = 'dimensionless'

    def __init__(self, *, energy_scale_ev: float = 0.10,
                 shape_weight: float = 0.25, shape_scale_ev: float = 0.05,
                 rms_weight: float = 0.10, rms_log_scale: float = 0.30,
                 rms_epsilon_ev: float = 0.001, rms_min_target_ev: float = 0.01,
                 edge_weight: float = 0.10, edge_scale_ev: float = 0.05,
                 crossing_tolerance_ev: float = 0.02,
                 edge_min_distance_inv_angstrom: float = 1e-7,
                 exclude_near_degenerate_edges: bool = True,
                 auxiliary_warmup_updates: int = 0,
                 material_bias_weight: float = 0.0, material_bias_scale_ev: float = 0.10,
                 relative_slot_center_weight: float = 0.0, relative_slot_center_scale_ev: float = 0.10,
                 reference_center_weight: float = 0.0, reference_center_scale_ev: float = 0.10,
                 relative_spectrum_weight: float = 0.0, relative_spectrum_scale_ev: float = 0.10):
        super().__init__()
        positive = dict(energy_scale_ev=energy_scale_ev, shape_scale_ev=shape_scale_ev,
            rms_log_scale=rms_log_scale, rms_epsilon_ev=rms_epsilon_ev,
            rms_min_target_ev=rms_min_target_ev, edge_scale_ev=edge_scale_ev,
            edge_min_distance_inv_angstrom=edge_min_distance_inv_angstrom,
            material_bias_scale_ev=material_bias_scale_ev,
            relative_slot_center_scale_ev=relative_slot_center_scale_ev,
            reference_center_scale_ev=reference_center_scale_ev,
            relative_spectrum_scale_ev=relative_spectrum_scale_ev)
        nonnegative = dict(shape_weight=shape_weight, rms_weight=rms_weight,
            edge_weight=edge_weight, crossing_tolerance_ev=crossing_tolerance_ev,
            material_bias_weight=material_bias_weight, relative_slot_center_weight=relative_slot_center_weight,
            reference_center_weight=reference_center_weight, relative_spectrum_weight=relative_spectrum_weight)
        for name, value in {**positive, **nonnegative}.items():
            if (isinstance(value, bool) or not isinstance(value, (int, float))
                    or not math.isfinite(value)
                    or (value <= 0 if name in positive else value < 0)):
                raise ValueError(f'{name} must be finite and ' + ('positive' if name in positive else 'nonnegative'))
            setattr(self, name, float(value))
        if type(exclude_near_degenerate_edges) is not bool:
            raise ValueError('exclude_near_degenerate_edges must be bool')
        self.exclude_near_degenerate_edges = exclude_near_degenerate_edges
        if type(auxiliary_warmup_updates) is not int or auxiliary_warmup_updates < 0:
            raise ValueError('auxiliary_warmup_updates must be a nonnegative integer')
        self.auxiliary_warmup_updates = auxiliary_warmup_updates
        if material_bias_weight or relative_slot_center_weight:
            self.objective = 'relative_slot_reference_position_composite_v2'
        if reference_center_weight or relative_spectrum_weight:
            self.objective = 'metal_center_relative_spectrum_v3'

    @property
    def weights(self) -> dict:
        return dict(energy=1.0, shape=self.shape_weight, rms=self.rms_weight, edge=self.edge_weight,
            material_bias=self.material_bias_weight, relative_slot_center=self.relative_slot_center_weight,
            reference_center=self.reference_center_weight, relative_spectrum=self.relative_spectrum_weight)

    @property
    def scales(self) -> dict:
        return dict(energy_scale_ev=self.energy_scale_ev, shape_scale_ev=self.shape_scale_ev,
            rms_log_scale=self.rms_log_scale, rms_epsilon_ev=self.rms_epsilon_ev,
            rms_min_target_ev=self.rms_min_target_ev, edge_scale_ev=self.edge_scale_ev,
            crossing_tolerance_ev=self.crossing_tolerance_ev,
            edge_min_distance_inv_angstrom=self.edge_min_distance_inv_angstrom,
            material_bias_scale_ev=self.material_bias_scale_ev,
            relative_slot_center_scale_ev=self.relative_slot_center_scale_ev,
            reference_center_scale_ev=self.reference_center_scale_ev,
            relative_spectrum_scale_ev=self.relative_spectrum_scale_ev)

    def effective_weights(self, step: int | None) -> tuple[dict, float]:
        if self.auxiliary_warmup_updates:
            if step is None:
                raise ValueError('step is required when auxiliary warmup is enabled')
            ramp = min(step / self.auxiliary_warmup_updates, 1.0)
        else:
            ramp = 1.0
        return {name: value if name == 'energy' else value * ramp for name, value in self.weights.items()}, ramp

    def _edges(self, p: Tensor, y: Tensor, mask: Tensor, sample: Mapping,
               asynchronous: bool) -> tuple[Tensor, Tensor]:
        if not all(k in sample for k in ('k_cart', 'k_edges', 'path_break_before')):
            raise ValueError('Edge supervision requires k_cart, k_edges, and path_break_before')
        cart = torch.as_tensor(sample['k_cart'], device=p.device, dtype=torch.float32)
        edges = torch.as_tensor(sample['k_edges'], device=p.device)
        breaks = torch.as_tensor(sample['path_break_before'], device=p.device)
        if cart.shape != (p.shape[1], 3):
            raise ValueError('k_cart must have shape [K,3]')
        if edges.ndim != 2 or edges.shape[0] != 2 or edges.dtype != torch.long:
            raise ValueError('k_edges must be int64 [2,E]')
        if breaks.shape != (p.shape[1],) or breaks.dtype != torch.bool:
            raise ValueError('path_break_before must be bool [K]')
        _check(torch.isfinite(cart).all(), 'k_cart must be finite', asynchronous)
        _check(breaks[0], 'First query must start a path segment', asynchronous)
        _check(((edges >= 0) & (edges < p.shape[1])).all(), 'k_edges out of bounds', asynchronous)
        if edges.shape[1] == 0:
            return p.new_empty((p.shape[0], 0, p.shape[2])), mask.new_empty((p.shape[0], 0, p.shape[2]))
        first, second = edges
        low, high = torch.minimum(first, second), torch.maximum(first, second)
        # Duplicate/reverse-copy edges would reweight the objective; fail visibly.
        keys = (low * p.shape[1] + high).sort().values
        _check((keys[1:] != keys[:-1]).all(),
               'k_edges contains duplicate undirected query pairs', asynchronous)
        distance = torch.linalg.vector_norm(cart[second] - cart[first], dim=-1)
        prefix = breaks.to(torch.long).cumsum(0)
        legal = ((high - low == 1) & (distance > self.edge_min_distance_inv_angstrom)
                 & (prefix[high] == prefix[low]))
        valid = mask[:, first] & mask[:, second] & legal[None, :, None]
        if self.exclude_near_degenerate_edges:
            pair_valid = mask[..., :, None] & mask[..., None, :]
            off_diag = ~torch.eye(p.shape[-1], device=p.device, dtype=torch.bool)
            ambiguous = (((y[..., :, None] - y[..., None, :]).abs() <= self.crossing_tolerance_ev)
                         & pair_valid & off_diag).any(-1)
            supplied = sample.get('unresolved_crossing_mask')
            if supplied is not None:
                supplied = torch.as_tensor(supplied, device=p.device)
                if supplied.shape != mask.shape or supplied.dtype != torch.bool:
                    raise ValueError('unresolved_crossing_mask must be bool [S,K,12]')
                ambiguous = ambiguous | supplied
            valid = valid & ~ambiguous[:, first] & ~ambiguous[:, second]
        residual = (p[:, second] - p[:, first]) - (y[:, second] - y[:, first])
        return residual, valid

    def _material(self, prediction: Tensor, sample: Mapping, *, asynchronous: bool,
                  include_diagnostics: bool, weights: Mapping) -> dict:
        p, y, mask = _validate(prediction, sample, asynchronous=asynchronous)
        energy = _mean((p - y).abs(), mask)
        zero = energy * 0.0
        components = {'energy': dict(normalized=energy / self.energy_scale_ev)}
        if include_diagnostics:
            components['energy'].update(raw=energy, count=mask.sum())
        # One common material bias and each slot's position relative to it.
        # Unlike centered shape losses, these terms see K-independent offsets.
        if weights['material_bias'] or weights['relative_slot_center'] or include_diagnostics:
            position_counts = mask.sum(1)
            material_bias = _mean(p-y, mask)
            relative_centers = ((p-y).sum(1) / position_counts.clamp_min(1)) - material_bias
            nonempty_positions = position_counts > 0
        if weights['material_bias'] or include_diagnostics:
            components['material_bias'] = dict(normalized=_huber(material_bias/self.material_bias_scale_ev))
            if include_diagnostics:
                components['material_bias'].update(raw=material_bias.abs(), count=mask.new_ones((),dtype=torch.long))
        else:
            components['material_bias'] = dict(normalized=zero)
        if weights['relative_slot_center'] or include_diagnostics:
            components['relative_slot_center'] = dict(normalized=_mean(
                _huber(relative_centers/self.relative_slot_center_scale_ev), nonempty_positions))
            if include_diagnostics:
                components['relative_slot_center'].update(raw=_mean(relative_centers.abs(),nonempty_positions),
                    count=nonempty_positions.sum())
        else:
            components['relative_slot_center'] = dict(normalized=zero)
        if weights['shape'] or weights['rms'] or include_diagnostics:
            counts = mask.sum(1)
            denominator = counts.clamp_min(1)
            # Both tensors have already been cleaned of masked NaNs by _validate.
            pc = torch.where(mask, p - (p.sum(1) / denominator)[:, None], 0.0)
            yc = torch.where(mask, y - (y.sum(1) / denominator)[:, None], 0.0)
            nonempty = counts > 0
        if weights['shape'] or include_diagnostics:
            values = _huber((pc - yc) / self.shape_scale_ev)
            per_rank = torch.where(mask, values, 0.0).sum(1) / denominator
            components['shape'] = dict(normalized=_mean(per_rank, nonempty))
            if include_diagnostics:
                raw_rank = torch.where(mask, (pc - yc).abs(), 0.0).sum(1) / denominator
                components['shape'].update(raw=_mean(raw_rank, nonempty), count=nonempty.sum())
        else:
            components['shape'] = dict(normalized=zero)
        if weights['rms'] or include_diagnostics:
            pvar, yvar = pc.square().sum(1) / denominator, yc.square().sum(1) / denominator
            eligible = (counts >= 2) & (yvar >= self.rms_min_target_ev ** 2)
            # Difference of logs avoids division and singular sqrt derivative.
            eps2 = self.rms_epsilon_ev ** 2
            log_ratio = 0.5 * ((pvar + eps2).log() - (yvar + eps2).log())
            components['rms'] = dict(normalized=_mean(_huber(log_ratio / self.rms_log_scale), eligible))
            if include_diagnostics:
                components['rms'].update(raw=_mean(log_ratio.abs(), eligible), count=eligible.sum())
        else:
            components['rms'] = dict(normalized=zero)
        geometry_present = all(k in sample for k in ('k_cart', 'k_edges', 'path_break_before'))
        if weights['edge'] or (include_diagnostics and geometry_present):
            residual, valid = self._edges(p, y, mask, sample, asynchronous)
            components['edge'] = dict(normalized=_mean(_huber(residual / self.edge_scale_ev), valid))
            if include_diagnostics:
                components['edge'].update(raw=_mean(residual.abs(), valid), count=valid.sum())
        else:
            components['edge'] = dict(normalized=zero)
            if include_diagnostics:
                components['edge'].update(raw=zero, count=mask.new_zeros((), dtype=torch.long))
        objective = sum(weights[name] * c['normalized'] for name, c in components.items())
        _check(torch.isfinite(objective), 'Composite objective is nonfinite', asynchronous)
        if not include_diagnostics:
            return dict(objective=objective, primary_mae_ev=energy)
        return dict(objective=objective, components=components, primary_mae_ev=energy,
            primary_mse_ev2=_mean((p-y).square(), mask), primary_count=mask.sum(),
            shape_point_weighted_mae_ev=_mean((pc-yc).abs(), mask))

    def _reference_supervision(self, predictions, samples, reference_components, *, asynchronous):
        """Separate metal center/shape objectives from explicit model branches.

        Targets use the complete original first-K anchor, never a path mean or
        a partial-label mean.  The model exposes c and Z with P=Z+c: the center
        objective reads c only, and the relative-spectrum objective reads Z
        only.  Neither branch is detached here; shared encoder gradients remain
        allowed.  Nonmetals contribute zero to the all-material objective and
        are excluded from the separately reported metal-only diagnostic means.
        """
        count = len(predictions)
        device = predictions[0].device
        empty = predictions[0].new_zeros(count, dtype=torch.float32)
        packet = dict(reference_center=empty, relative_spectrum=empty,
                      reference_center_raw=empty, relative_spectrum_raw=empty,
                      eligible=torch.zeros(count, device=device, dtype=torch.long),
                      valid_counts=torch.zeros(count, device=device, dtype=torch.long))
        required = bool(self.reference_center_weight or self.relative_spectrum_weight)
        if reference_components is None:
            if not required:
                return packet  # Preserve legacy callers and synthetic samples.
            reference_components = [None] * count
        elif isinstance(reference_components, Mapping):
            reference_components = [reference_components]
        if not isinstance(reference_components, Sequence) or len(reference_components) != count:
            raise ValueError('Expected one reference_components entry per material')

        indices, centers, relative, targets, masks, input_masks = [], [], [], [], [], []
        anchor_coords, first_coords, channels, lengths = [], [], [], []
        for i, (prediction, sample, component) in enumerate(zip(predictions, samples, reference_components)):
            kind = sample.get('task_request')
            if type(kind) is not int or kind not in (0, 1):
                raise ValueError('Reference supervision requires task_request 0=metal or 1=nonmetal')
            if component is None:
                if kind == 0 and required:
                    raise ValueError('Metal reference supervision requires explicit model reference_components')
                continue
            if not isinstance(component, Mapping):
                raise ValueError('Each reference component must be a mapping')
            if type(component.get('is_metal')) is not bool or component['is_metal'] != (kind == 0):
                raise ValueError('Reference component is_metal disagrees with task_request')
            c, z = component.get('center_ev'), component.get('relative_spectrum_ev')
            if (not isinstance(c, Tensor) or c.ndim != 0 or not c.is_floating_point()
                    or c.device != device):
                raise ValueError('center_ev must be one floating scalar tensor on the prediction device')
            if (not isinstance(z, Tensor) or z.shape != prediction.shape or not z.is_floating_point()
                    or z.device != device):
                raise ValueError('relative_spectrum_ev must match the prediction [S,K,12] on its device')
            if kind != 0:
                continue
            q, anchor = sample.get('k_frac'), sample.get('anchor_k_frac')
            if (not isinstance(q, Tensor) or q.shape != (prediction.shape[1], 3)
                    or not q.is_floating_point() or q.device != device
                    or not isinstance(anchor, Tensor) or anchor.shape != (3,)
                    or not anchor.is_floating_point() or anchor.device != device):
                raise ValueError('Metal reference supervision requires explicit k_frac[K,3] and anchor_k_frac[3]')
            mask = sample['label_mask'].to(device=device)
            valid = (torch.as_tensor(sample['input_valid_mask'], device=device, dtype=torch.bool)
                     if 'input_valid_mask' in sample else torch.ones_like(mask))
            if valid.shape == prediction.shape[:2]:
                valid = valid[..., None].expand_as(mask)
            if valid.shape != prediction.shape:
                raise ValueError('input_valid_mask must have shape [S,K] or [S,K,12]')
            indices.append(i); centers.append(c.float()); relative.append(z.float())
            targets.append(sample['y'].detach().to(device=device, dtype=torch.float32))
            masks.append(mask); input_masks.append(valid)
            anchor_coords.append(anchor); first_coords.append(q[0])
            channels.append(prediction.shape[0]); lengths.append(prediction.shape[1])
        if not indices:
            return packet

        max_channels, max_k = max(channels), max(lengths)
        def pad(values):
            return torch.stack([F.pad(value, (0, 0, 0, max_k-k, 0, max_channels-c))
                                for value, c, k in zip(values, channels, lengths)])
        centers = torch.stack(centers)
        z, y, mask, valid = pad(relative), pad(targets), pad(masks), pad(input_masks)
        p = pad([predictions[i].float() for i in indices])
        anchors, first = torch.stack(anchor_coords), torch.stack(first_coords)
        _check(torch.isfinite(anchors).all() & torch.isfinite(first).all()
               & (anchors == first).all(),
               'Metal center targets require the original anchor as the first labeled K query', asynchronous)
        anchor_counts = torch.tensor(channels, device=device, dtype=torch.long) * 12
        _check((mask[:, :, 0].sum(dim=(1, 2)) == anchor_counts).all(),
               'Metal center targets require every physical-spin/12-slot anchor label; partial anchors are forbidden', asynchronous)
        _check(torch.isfinite(centers).all() & (torch.isfinite(z) | ~valid).all(),
               'Reference branches must be finite on every input-valid query', asynchronous)
        _check(torch.isclose(z[:, :, 0].sum(dim=(1, 2)) / anchor_counts,
                             torch.zeros_like(centers), rtol=0.0, atol=2e-5).all(),
               'Metal relative_spectrum_ev must have zero shared full-spin anchor mean', asynchronous)
        _check((torch.isclose(z + centers[:, None, None, None], p, rtol=1e-5, atol=2e-5) | ~valid).all(),
               'Reference branches must satisfy prediction = relative_spectrum_ev + center_ev', asynchronous)
        y = torch.where(mask, y, 0.0)
        target_centers = y[:, :, 0].sum(dim=(1, 2)) / anchor_counts
        center_error = centers - target_centers
        relative_error = torch.where(mask, z - (y - target_centers[:, None, None, None]), 0.0)
        valid_counts = mask.sum(dim=(1, 2, 3))
        relative_normalized = _huber(relative_error / self.relative_spectrum_scale_ev).sum(dim=(1, 2, 3)) / valid_counts.clamp_min(1)
        relative_raw = relative_error.abs().sum(dim=(1, 2, 3)) / valid_counts.clamp_min(1)
        center_normalized = _huber(center_error / self.reference_center_scale_ev)
        _check(torch.isfinite(center_normalized).all() & torch.isfinite(relative_normalized).all(),
               'Metal center/relative-spectrum objective is nonfinite', asynchronous)
        selected = torch.tensor(indices, device=device, dtype=torch.long)
        packet['reference_center'] = empty.index_copy(0, selected, center_normalized)
        packet['relative_spectrum'] = empty.index_copy(0, selected, relative_normalized)
        packet['reference_center_raw'] = empty.index_copy(0, selected, center_error.abs())
        packet['relative_spectrum_raw'] = empty.index_copy(0, selected, relative_raw)
        packet['eligible'] = packet['eligible'].index_fill(0, selected, 1)
        packet['valid_counts'] = packet['valid_counts'].index_copy(0, selected, valid_counts)
        return packet

    @staticmethod
    def _reference_training_metrics(packet):
        return dict(reference_center_raw_sum_ev_tensor=packet['reference_center_raw'].detach().sum(),
                    relative_spectrum_raw_sum_ev_tensor=packet['relative_spectrum_raw'].detach().sum(),
                    metal_material_count_tensor=packet['eligible'].detach().sum())

    @staticmethod
    def _attach_reference(rows, packet, weights, *, include_diagnostics):
        for i, row in enumerate(rows):
            for name in ('reference_center', 'relative_spectrum'):
                normalized = packet[name][i]
                row['objective'] = row['objective'] + weights[name] * normalized
                if include_diagnostics:
                    row['components'][name] = dict(normalized=normalized, raw=packet[name + '_raw'][i],
                        count=(packet['eligible'][i] if name == 'reference_center' else packet['valid_counts'][i]))

    @staticmethod
    def _inputs(predictions, samples, step, total_steps):
        if isinstance(predictions, Tensor):
            predictions = [predictions]
        if isinstance(samples, Mapping):
            samples = [samples]
        if not predictions or len(predictions) != len(samples):
            raise ValueError('Expected matching nonempty prediction and sample sequences')
        if step is not None and (type(step) is not int or step < 0):
            raise ValueError('step must be a nonnegative integer or None')
        if total_steps is not None and (type(total_steps) is not int or total_steps <= 0):
            raise ValueError('total_steps must be a positive integer or None')
        return predictions, samples

    def loss_only_tensors(self, predictions: Tensor | Sequence[Tensor], samples: Mapping | Sequence[Mapping],
                          step: int | None = None, total_steps: int | None = None, *,
                          reference_components=None) -> tuple[Tensor, dict]:
        predictions, samples = self._inputs(predictions, samples, step, total_steps)
        weights, _ = self.effective_weights(step)
        rows = [self._material(p, s, asynchronous=True, include_diagnostics=False, weights=weights) for p, s in zip(predictions, samples)]
        packet = self._reference_supervision(predictions, samples, reference_components, asynchronous=True)
        self._attach_reference(rows, packet, weights, include_diagnostics=False)
        return torch.stack([r['objective'] for r in rows]).mean(), {
            'mae_ev_tensor': torch.stack([r['primary_mae_ev'].detach() for r in rows]).mean(),
            **self._reference_training_metrics(packet)}

    def forward_tensors(self, predictions: Tensor | Sequence[Tensor], samples: Mapping | Sequence[Mapping],
                        step: int | None = None, total_steps: int | None = None, *,
                        reference_components=None) -> tuple[Tensor, dict]:
        predictions, samples = self._inputs(predictions, samples, step, total_steps)
        weights, ramp = self.effective_weights(step)
        rows = [self._material(p, s, asynchronous=False, include_diagnostics=True, weights=weights) for p, s in zip(predictions, samples)]
        packet = self._reference_supervision(predictions, samples, reference_components, asynchronous=False)
        self._attach_reference(rows, packet, weights, include_diagnostics=True)
        loss = torch.stack([r['objective'] for r in rows]).mean()
        to_float = lambda x: float(x.detach().cpu())
        to_int = lambda x: int(x.detach().cpu())
        stats = dict(objective=self.objective, objective_unit=self.objective_unit, loss_dimensionless=to_float(loss),
            primary_metric=self.primary_metric, relative_slot_mae_ev=to_float(torch.stack([r['primary_mae_ev'] for r in rows]).mean()),
            relative_slot_rmse_ev=to_float(torch.stack([r['primary_mse_ev2'] for r in rows]).mean().sqrt()),
            valid_value_count=sum(to_int(r['primary_count']) for r in rows), material_count=len(rows),
            shape_point_weighted_mae_ev=to_float(torch.stack([r['shape_point_weighted_mae_ev'] for r in rows]).mean()),
            weights=self.weights, effective_weights=weights, auxiliary_ramp=ramp,
            auxiliary_warmup_updates=self.auxiliary_warmup_updates, scales=self.scales, components={}, per_material=[],
            primary_reference='Original declared eV zero; no fitted shift, band sorting or matching.',
            gap_loss_enabled=False, auxiliary_schedule='Default fixed candidate weights; optional min(completed_updates/warmup,1) auxiliary ramp.',
            component_aggregation='Mean across every material; ineligible auxiliary contributions are zero, not renormalized across eligible materials.',
            reference_split_aggregation='Metal only: c*=mean over ALL physical spins and 12 slots at the original first-K anchor; center=|c-c*|; relative spectrum=valid-point mean|Z-(Y-c*)|. Objectives average all materials with nonmetals zero; eligible diagnostic means average metals only.',
            reference_gradient_routing='Center objective reads explicit center_ev only; relative-spectrum objective reads explicit relative_spectrum_ev only. Neither is detached; the shared encoder can receive both gradients.',
            position_aggregation='Material bias: valid-point mean(p-y); relative slot centers: mean_K(p-y) minus the common material bias, averaged equally over nonempty channel/slot pairs.',
            shape_aggregation='Mean valid k within each nonempty channel/rank, then equal nonempty ranks within material; whole fixed-rank path centered once.',
            rms_eligibility='At least 2 valid k and GT centered RMS >= rms_min_target_ev.',
            rms_constant_prediction_limitation='Exactly constant predictions have zero RMS-term gradient; shape/edge and primary terms must break this symmetry.')
        units = dict(energy='eV', shape='eV (rank-balanced centered MAE)', rms='absolute log RMS ratio (dimensionless)', edge='eV (rank edge-increment MAE)',
            material_bias='eV (absolute material mean residual)', relative_slot_center='eV (rank-balanced residual center relative to material bias)',
            reference_center='eV (absolute shared metal anchor-center residual)',
            relative_spectrum='eV (valid-point metal spectrum residual relative to the shared anchor center)')
        for name, weight in weights.items():
            raw = [r['components'][name]['raw'] for r in rows]
            normalized = [r['components'][name]['normalized'] for r in rows]
            counts = [to_int(r['components'][name]['count']) for r in rows]
            normalized_mean = to_float(torch.stack(normalized).mean())
            eligible_raw = [v for v, count in zip(raw, counts) if count]
            stats['components'][name] = dict(raw_mean=to_float(torch.stack(raw).mean()), raw_unit=units[name],
                raw_mean_over_eligible_materials=to_float(torch.stack(eligible_raw).mean()) if eligible_raw else None,
                normalized_loss=normalized_mean, weight=weight, weighted_contribution=normalized_mean * weight,
                eligible_material_count=sum(n>0 for n in counts), valid_unit_count=sum(counts))
        stats['metal_material_count'] = to_int(packet['eligible'].sum())
        stats['reference_center_mae_ev'] = stats['components']['reference_center']['raw_mean_over_eligible_materials']
        stats['relative_spectrum_mae_ev'] = stats['components']['relative_spectrum']['raw_mean_over_eligible_materials']
        for r in rows:
            stats['per_material'].append(dict(loss_dimensionless=to_float(r['objective']), relative_slot_mae_ev=to_float(r['primary_mae_ev']),
                components={name:dict(raw=to_float(c['raw']),normalized=to_float(c['normalized']),weighted_contribution=to_float(c['normalized'])*weights[name],valid_unit_count=to_int(c['count'])) for name,c in r['components'].items()}))
        return loss, stats

    def evaluation_forward_tensors(self, predictions, samples, step=None, total_steps=None, *, reference_components=None):
        """A common full-weight diagnostic objective, independent of train step."""
        self._inputs(predictions, samples, step, total_steps)
        return self.forward_tensors(predictions, samples, step=self.auxiliary_warmup_updates, total_steps=total_steps,
                                    reference_components=reference_components)

    def forward(self, predictions, samples, step=None, total_steps=None, *, reference_components=None):
        return self.forward_tensors(predictions, samples, step, total_steps, reference_components=reference_components)


__all__ = ['RelativeSlotCompositeLoss']
