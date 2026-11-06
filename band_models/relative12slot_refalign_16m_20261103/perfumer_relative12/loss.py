"""Composite energy/shape/RMS/edge loss for the declared twelve fixed path slots.

J = mean_material[MAE/energy_scale_ev + w_shape*shape_huber
                  + w_rms*log_rms_huber + w_edge*increment_huber
                  + w_bias*material_bias_huber + w_centers*relative_slot_center_huber].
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
                 relative_slot_center_weight: float = 0.0, relative_slot_center_scale_ev: float = 0.10):
        super().__init__()
        positive = dict(energy_scale_ev=energy_scale_ev, shape_scale_ev=shape_scale_ev,
            rms_log_scale=rms_log_scale, rms_epsilon_ev=rms_epsilon_ev,
            rms_min_target_ev=rms_min_target_ev, edge_scale_ev=edge_scale_ev,
            edge_min_distance_inv_angstrom=edge_min_distance_inv_angstrom,
            material_bias_scale_ev=material_bias_scale_ev,
            relative_slot_center_scale_ev=relative_slot_center_scale_ev)
        nonnegative = dict(shape_weight=shape_weight, rms_weight=rms_weight,
            edge_weight=edge_weight, crossing_tolerance_ev=crossing_tolerance_ev,
            material_bias_weight=material_bias_weight, relative_slot_center_weight=relative_slot_center_weight)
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

    @property
    def weights(self) -> dict:
        return dict(energy=1.0, shape=self.shape_weight, rms=self.rms_weight, edge=self.edge_weight,
            material_bias=self.material_bias_weight, relative_slot_center=self.relative_slot_center_weight)

    @property
    def scales(self) -> dict:
        return dict(energy_scale_ev=self.energy_scale_ev, shape_scale_ev=self.shape_scale_ev,
            rms_log_scale=self.rms_log_scale, rms_epsilon_ev=self.rms_epsilon_ev,
            rms_min_target_ev=self.rms_min_target_ev, edge_scale_ev=self.edge_scale_ev,
            crossing_tolerance_ev=self.crossing_tolerance_ev,
            edge_min_distance_inv_angstrom=self.edge_min_distance_inv_angstrom,
            material_bias_scale_ev=self.material_bias_scale_ev,
            relative_slot_center_scale_ev=self.relative_slot_center_scale_ev)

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
                          step: int | None = None, total_steps: int | None = None) -> tuple[Tensor, dict]:
        predictions, samples = self._inputs(predictions, samples, step, total_steps)
        weights, _ = self.effective_weights(step)
        rows = [self._material(p, s, asynchronous=True, include_diagnostics=False, weights=weights) for p, s in zip(predictions, samples)]
        return torch.stack([r['objective'] for r in rows]).mean(), {
            'mae_ev_tensor': torch.stack([r['primary_mae_ev'].detach() for r in rows]).mean()}

    def forward_tensors(self, predictions: Tensor | Sequence[Tensor], samples: Mapping | Sequence[Mapping],
                        step: int | None = None, total_steps: int | None = None) -> tuple[Tensor, dict]:
        predictions, samples = self._inputs(predictions, samples, step, total_steps)
        weights, ramp = self.effective_weights(step)
        rows = [self._material(p, s, asynchronous=False, include_diagnostics=True, weights=weights) for p, s in zip(predictions, samples)]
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
            position_aggregation='Material bias: valid-point mean(p-y); relative slot centers: mean_K(p-y) minus the common material bias, averaged equally over nonempty channel/slot pairs.',
            shape_aggregation='Mean valid k within each nonempty channel/rank, then equal nonempty ranks within material; whole fixed-rank path centered once.',
            rms_eligibility='At least 2 valid k and GT centered RMS >= rms_min_target_ev.',
            rms_constant_prediction_limitation='Exactly constant predictions have zero RMS-term gradient; shape/edge and primary terms must break this symmetry.')
        units = dict(energy='eV', shape='eV (rank-balanced centered MAE)', rms='absolute log RMS ratio (dimensionless)', edge='eV (rank edge-increment MAE)',
            material_bias='eV (absolute material mean residual)', relative_slot_center='eV (rank-balanced residual center relative to material bias)')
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
        for r in rows:
            stats['per_material'].append(dict(loss_dimensionless=to_float(r['objective']), relative_slot_mae_ev=to_float(r['primary_mae_ev']),
                components={name:dict(raw=to_float(c['raw']),normalized=to_float(c['normalized']),weighted_contribution=to_float(c['normalized'])*weights[name],valid_unit_count=to_int(c['count'])) for name,c in r['components'].items()}))
        return loss, stats

    def evaluation_forward_tensors(self, predictions, samples, step=None, total_steps=None):
        """A common full-weight diagnostic objective, independent of train step."""
        self._inputs(predictions, samples, step, total_steps)
        return self.forward_tensors(predictions, samples, step=self.auxiliary_warmup_updates, total_steps=total_steps)

    def forward(self, predictions, samples, step=None, total_steps=None):
        return self.forward_tensors(predictions, samples, step, total_steps)


__all__ = ['RelativeSlotCompositeLoss']
