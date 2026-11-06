"""CPU acceptance for independent metal anchor-center and relative-spectrum loss.

Synthetic labels only; no prepared VAL/TEST data, GPU, optimizer or checkpoints.
"""
from __future__ import annotations

import importlib
import importlib.util
import json
from pathlib import Path
import sys
import time

import torch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from perfumer_relative12.contract import SPECTRAL_CONTRACT
from perfumer_relative12.loss import RelativeSlotCompositeLoss, _huber
from perfumer_relative12.batched_loss import BatchedRelativeSlotCompositeLoss

RESULT = {"device": "cpu", "data": "synthetic labels only", "checks": [], "max_abs_errors": {}}


def close(actual, expected, name, atol=4e-6):
    actual = torch.as_tensor(actual).detach().double()
    expected = torch.as_tensor(expected).detach().double()
    difference = float((actual - expected).abs().max())
    RESULT["max_abs_errors"][name] = max(difference, RESULT["max_abs_errors"].get(name, 0.))
    assert difference <= atol, (name, difference, actual, expected)


def accepted(name):
    RESULT["checks"].append(name)


def reject(call, text):
    try:
        call()
    except ValueError as exc:
        assert text in str(exc), (text, str(exc))
    else:
        raise AssertionError("Expected rejection: " + text)


def make_case(channels=2, points=5, center_error=.2, shape_error=0., masked=False, metal=True):
    k = torch.arange(points, dtype=torch.float32)
    bands = torch.arange(12, dtype=torch.float32)
    spin = torch.linspace(-.3, .3, channels) if channels > 1 else torch.zeros(1)
    y = ((bands * .5 - 2.75)[None, None] + spin[:, None, None] + .23
         + .10 * torch.sin(k[None, :, None] * .7) * (1 + bands[None, None] * .03))
    target_center = y[:, 0].mean().detach()
    perturbation = torch.zeros_like(y)
    perturbation[:, 1:] = shape_error
    raw = (y - target_center + perturbation).detach().clone().requires_grad_()
    z = raw - raw[:, 0].mean()
    center = (target_center + center_error).detach().clone().requires_grad_()
    prediction = z + center
    mask = torch.ones_like(y, dtype=torch.bool)
    if masked:
        mask[0, 1::2, 0] = False
        mask[-1, 2::2, 8:10] = False
        y = y.clone()
        y[~mask] = float('nan')
    q = torch.stack((k * .03125, k * 0, k * 0), -1)
    breaks = torch.zeros(points, dtype=torch.bool)
    breaks[0] = True
    if points > 5:
        breaks[points // 2] = True
    edges = [(i-1, i) for i in range(1, points) if not breaks[i]]
    sample = dict(y=y, label_mask=mask, input_valid_mask=torch.ones((channels, points), dtype=torch.bool),
                  spectral_contract=dict(SPECTRAL_CONTRACT), task_request=0 if metal else 1,
                  k_frac=q, anchor_k_frac=q[0].clone(), k_cart=q * 3.,
                  k_edges=torch.tensor(edges, dtype=torch.long).T.contiguous(), path_break_before=breaks)
    component = dict(center_ev=center, relative_spectrum_ev=z, is_metal=metal)
    return prediction, sample, component, (raw, center)


def inputs(cases):
    return [c[0] for c in cases], [c[1] for c in cases], [c[2] for c in cases]


def simple_loss(**kwargs):
    options = dict(shape_weight=0., rms_weight=0., edge_weight=0.,
                   material_bias_weight=0., relative_slot_center_weight=0.,
                   reference_center_weight=.5, relative_spectrum_weight=.5,
                   reference_center_scale_ev=.1, relative_spectrum_scale_ev=.1)
    options.update(kwargs)
    return RelativeSlotCompositeLoss(**options)


def loss_call(criterion, case):
    return criterion.loss_only_tensors(case[0], case[1], reference_components=case[2])


def independent_reference(case):
    p, sample, component, _ = case
    target = sample['y']
    valid = sample['label_mask']
    center_target = target[:, 0].double().mean()
    center_residual = component['center_ev'].double() - center_target
    relative_residual = component['relative_spectrum_ev'].double()[valid] - (target.double()[valid] - center_target)
    def rho(value):
        return torch.where(value.abs() <= 1., .5 * value.square(), value.abs() - .5)
    return dict(center=center_residual.abs(), relative=relative_residual.abs().mean(),
                center_loss=rho(center_residual / .1), relative_loss=rho(relative_residual / .1).mean())


def old_modules():
    old = ROOT.with_name('relative12slot_refalign_16m_20261103') / 'perfumer_relative12'
    name = '_center_split_unchanged_source'
    spec = importlib.util.spec_from_file_location(name, old / '__init__.py', submodule_search_locations=[str(old)])
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return (importlib.import_module(name + '.loss').RelativeSlotCompositeLoss,
            importlib.import_module(name + '.batched_loss').BatchedRelativeSlotCompositeLoss)


def main():
    torch.set_num_threads(1)
    torch.manual_seed(98241)
    start = time.perf_counter()
    criterion = simple_loss()

    pure = make_case(center_error=.2, shape_error=0.)
    total, stats = criterion.forward_tensors(pure[0], pure[1], reference_components=pure[2])
    close(total, 2.75, 'pure_center_total')
    close(stats['reference_center_mae_ev'], .2, 'pure_center_diagnostic')
    close(stats['relative_spectrum_mae_ev'], 0., 'pure_center_relative_zero')
    accepted('pure_shared_shift_is_center_only_for_added_objectives')

    perfect = make_case(center_error=0., shape_error=0.)
    target_mean = perfect[1]['y'][:, 0].mean()
    assert bool((perfect[1]['y'][:, 0].mean(-1) - target_mean).abs().min() > .1)
    _, perfect_stats = criterion.forward_tensors(perfect[0], perfect[1], reference_components=perfect[2])
    close(perfect_stats['reference_center_mae_ev'], 0., 'two_spin_shared_target_center')
    close(perfect_stats['relative_spectrum_mae_ev'], 0., 'two_spin_relative_offsets_retained')
    accepted('target_center_uses_all_physical_spins_together_not_per_spin')

    cancellation = make_case(points=5, center_error=.4, shape_error=-.5)
    total, stats = criterion.forward_tensors(cancellation[0], cancellation[1], reference_components=cancellation[2])
    close((cancellation[0] - cancellation[1]['y']).mean(), 0., 'compensated_global_bias')
    close(stats['reference_center_mae_ev'], .4, 'compensated_center_error')
    close(stats['relative_spectrum_mae_ev'], .4, 'compensated_relative_error')
    close(total, 5.15, 'compensated_separate_total')
    accepted('center_and_shape_cancellation_does_not_hide_separate_errors')

    masked = make_case(points=8, center_error=-.17, shape_error=.13, masked=True)
    expected = independent_reference(masked)
    _, stats = criterion.forward_tensors(masked[0], masked[1], reference_components=masked[2])
    close(stats['reference_center_mae_ev'], expected['center'], 'masked_center_matches_full_anchor')
    close(stats['relative_spectrum_mae_ev'], expected['relative'], 'masked_relative_mean')
    close(stats['components']['reference_center']['normalized_loss'], expected['center_loss'], 'masked_center_huber')
    close(stats['components']['relative_spectrum']['normalized_loss'], expected['relative_loss'], 'masked_relative_huber')
    accepted('nonanchor_missing_labels_and_nan_targets_respect_masks')

    partial = make_case(masked=True)
    partial[1]['label_mask'][0, 0, 4] = False
    partial[1]['y'][0, 0, 4] = float('nan')
    reject(lambda: loss_call(criterion, partial), 'partial anchors are forbidden')
    moved = make_case()
    moved[1]['k_frac'] = moved[1]['k_frac'].clone()
    moved[1]['k_frac'][0, 0] += .25
    reject(lambda: loss_call(criterion, moved), 'original anchor as the first')
    reject(lambda: criterion.loss_only_tensors(pure[0], pure[1]), 'explicit model reference_components')
    bad_kind = dict(pure[2], is_metal=False)
    reject(lambda: criterion.loss_only_tensors(pure[0], pure[1], reference_components=bad_kind), 'is_metal disagrees')
    bad_gauge = dict(pure[2], relative_spectrum_ev=pure[2]['relative_spectrum_ev'] + .2,
                     center_ev=pure[2]['center_ev'] - .2)
    reject(lambda: criterion.loss_only_tensors(pure[0], pure[1], reference_components=bad_gauge), 'zero shared full-spin anchor mean')
    bad_sum = dict(pure[2], center_ev=pure[2]['center_ev'] + .2)
    reject(lambda: criterion.loss_only_tensors(pure[0], pure[1], reference_components=bad_sum), 'prediction = relative_spectrum_ev + center_ev')
    accepted('missing_anchor_reference_and_inconsistent_decomposition_fail_closed')

    invalid_query = make_case(points=6, center_error=.1, shape_error=.1)
    invalid_query[1]['input_valid_mask'][:, -1] = False
    invalid_query[1]['label_mask'][:, -1] = False
    invalid_query[1]['y'][:, -1] = float('nan')
    valid = invalid_query[1]['input_valid_mask'][..., None]
    p = torch.where(valid, invalid_query[0], torch.full_like(invalid_query[0], float('nan')))
    component = dict(invalid_query[2], relative_spectrum_ev=torch.where(valid, invalid_query[2]['relative_spectrum_ev'],
                                                                       torch.full_like(invalid_query[0], float('nan'))))
    loss, _ = criterion.loss_only_tensors(p, invalid_query[1], reference_components=component)
    assert bool(torch.isfinite(loss))
    accepted('input_invalid_nonanchor_queries_can_be_masked_without_nan_loss')

    for branch in ['reference_center', 'relative_spectrum']:
        case = make_case(center_error=.2, shape_error=.15)
        packet = criterion._reference_supervision([case[0]], [case[1]], [case[2]], asynchronous=False)
        grad_raw, grad_center = torch.autograd.grad(packet[branch].sum(), case[3], allow_unused=True)
        if branch == 'reference_center':
            assert grad_raw is None or bool((grad_raw == 0).all())
            close(grad_center, 10., 'center_loss_scalar_gradient')
        else:
            assert grad_center is None or bool((grad_center == 0).all())
            assert grad_raw is not None and bool(torch.isfinite(grad_raw).all()) and float(grad_raw.abs().sum()) > 0
            close(grad_raw.sum(), 0., 'relative_loss_raw_constant_gauge_gradient')
    accepted('center_objective_does_not_reach_raw_spectrum_branch')
    accepted('relative_objective_does_not_reach_center_branch_and_keeps_gauge')

    for which in ['center', 'relative']:
        case = make_case(center_error=.2, shape_error=.15)
        options = dict(reference_center_weight=.5 if which == 'center' else 0.,
                       relative_spectrum_weight=.5 if which == 'relative' else 0.)
        loss, _ = loss_call(simple_loss(**options), case)
        valid = case[1]['label_mask']
        original = (case[0][valid] - case[1]['y'][valid]).abs().mean() / .1
        grad_raw, grad_center = torch.autograd.grad(loss - original, case[3], allow_unused=True)
        if which == 'center':
            close(grad_raw, torch.zeros_like(grad_raw), 'production_center_term_raw_gradient')
            close(grad_center, 5., 'production_center_term_center_gradient')
        else:
            close(grad_center, 0., 'production_relative_term_center_gradient')
            assert float(grad_raw.abs().sum()) > 0
    accepted('public_loss_gradients_preserve_separate_added_branch_routing')

    nonmetal = make_case(channels=1, points=4, metal=False)
    nonmetal[1].pop('anchor_k_frac')
    loss, stats = criterion.forward_tensors(nonmetal[0], nonmetal[1])
    close(loss, (nonmetal[0] - nonmetal[1]['y']).abs().mean() / .1, 'nonmetal_has_no_new_loss')
    assert stats['metal_material_count'] == 0 and stats['reference_center_mae_ev'] is None and stats['relative_spectrum_mae_ev'] is None
    accepted('nonmetal_excluded_from_new_terms_and_metal_diagnostic_denominator')

    options = dict(reference_center_weight=.5, relative_spectrum_weight=.5,
                   material_bias_weight=0., relative_slot_center_weight=0., auxiliary_warmup_updates=1000)
    for step in [0, 500, 1000, 2000]:
        cases = [make_case(channels=2, points=7, center_error=.3, shape_error=.08, masked=True),
                 make_case(channels=1, points=4, center_error=-.2, shape_error=-.06),
                 make_case(channels=2, points=6, center_error=.1, shape_error=.03, metal=False)]
        p, s, refs = inputs(cases)
        leaves = tuple(value for case in cases for value in case[3])
        reference = RelativeSlotCompositeLoss(**options)
        batched = BatchedRelativeSlotCompositeLoss(**options)
        a, ma = reference.loss_only_tensors(p, s, step=step, reference_components=refs)
        b, mb = batched.loss_only_tensors(p, s, step=step, reference_components=refs)
        close(a, b, 'batched_reference_objective', atol=8e-6)
        for key in ['mae_ev_tensor', 'reference_center_raw_sum_ev_tensor', 'relative_spectrum_raw_sum_ev_tensor', 'metal_material_count_tensor']:
            close(ma[key], mb[key], 'batched_reference_' + key)
        ga = torch.autograd.grad(a, leaves, retain_graph=True)
        gb = torch.autograd.grad(b, leaves, retain_graph=True)
        for ia, ib in zip(ga, gb):
            close(ia, ib, 'batched_reference_gradient', atol=1e-5)
        _, metrics = reference.forward_tensors(p, s, step=step, reference_components=refs)
        assert metrics['metal_material_count'] == 2
        close(metrics['reference_center_mae_ev'], ma['reference_center_raw_sum_ev_tensor'] / 2, 'metal_only_center_denominator')
        close(metrics['relative_spectrum_mae_ev'], ma['relative_spectrum_raw_sum_ev_tensor'] / 2, 'metal_only_relative_denominator')
        close(metrics['components']['reference_center']['raw_mean'], ma['reference_center_raw_sum_ev_tensor'] / 3, 'all_material_objective_denominator')
        assert metrics['components']['reference_center']['eligible_material_count'] == 2
        assert metrics['components']['relative_spectrum']['valid_unit_count'] == int(s[0]['label_mask'].sum() + s[1]['label_mask'].sum())
    accepted('ragged_mixed_spin_mask_batch_matches_reference_values_and_gradients')
    accepted('warmup_and_all_material_objective_vs_metal_only_diagnostics')

    cases = [make_case(), make_case(channels=1, points=7, masked=True)]
    p, s, refs = inputs(cases)
    criterion = RelativeSlotCompositeLoss(**options)
    eval_loss, eval_metrics = criterion.evaluation_forward_tensors(p, s, step=0, reference_components=refs)
    full_loss, _ = criterion.forward_tensors(p, s, step=1000, reference_components=refs)
    close(eval_loss, full_loss, 'evaluation_uses_full_new_weights')
    assert eval_metrics['effective_weights']['reference_center'] == .5
    accepted('evaluation_is_full_weight_and_keeps_original_reference_mae')

    old_reference, old_batched = old_modules()
    old_options = dict(material_bias_weight=.1, relative_slot_center_weight=.1, auxiliary_warmup_updates=1000)
    for before, after in [(old_reference, RelativeSlotCompositeLoss), (old_batched, BatchedRelativeSlotCompositeLoss)]:
        cases = [make_case(masked=True), make_case(channels=1, points=7)]
        p, s, _ = inputs(cases)
        # A legacy loss caller need not provide task or reference information.
        for sample in s:
            sample.pop('task_request'); sample.pop('anchor_k_frac')
        a, _ = before(**old_options).loss_only_tensors(p, s, step=1000)
        b, _ = after(**old_options).loss_only_tensors(p, s, step=1000)
        assert torch.equal(a, b), (before.__name__, a, b)
    accepted('zero_new_weights_bitwise_compatible_with_previous_source')

    RESULT.update(status='passed', elapsed_seconds=time.perf_counter()-start,
                  objective='metal_center_relative_spectrum_v3', tested_model_parameters_added=0)
    report = ROOT / 'reports' / 'center_split_loss_acceptance_cpu.json'
    report.parent.mkdir(parents=True, exist_ok=True)
    report.write_text(json.dumps(RESULT, indent=2), encoding='utf-8')
    print(json.dumps(RESULT, indent=2))


if __name__ == '__main__':
    main()
