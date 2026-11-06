"""Disposable CUDA parity check for the scalar and padded composite losses.

Synthetic ragged, mixed-spin metal/nonmetal samples only. No model weights,
datasets, optimizer, or training run are read or modified. Run this separately
from other GPU checks. The authoring agent does not execute it on CUDA.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
import time

import torch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from center_split_loss_acceptance import make_case
from perfumer_relative12.loss import RelativeSlotCompositeLoss
from perfumer_relative12.batched_loss import BatchedRelativeSlotCompositeLoss


def cuda_case(**options):
    _, sample, component, leaves = make_case(**options)
    sample = {key: value.to('cuda') if isinstance(value, torch.Tensor) else value
              for key, value in sample.items()}
    raw = leaves[0].detach().to('cuda').requires_grad_()
    center = leaves[1].detach().to('cuda').requires_grad_()
    relative = raw - raw[:, 0].mean()
    prediction = relative + center
    component = dict(center_ev=center, relative_spectrum_ev=relative,
                     is_metal=component['is_metal'])
    return prediction, sample, component, (raw, center)


def difference(a, b, *, atol=3e-6, rtol=1e-5):
    torch.testing.assert_close(a, b, atol=atol, rtol=rtol)
    return float((a.detach().double() - b.detach().double()).abs().max())


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', type=Path, default=ROOT / 'reports' / 'center_loss_cuda_parity.json')
    args = parser.parse_args()
    if not torch.cuda.is_available():
        raise RuntimeError('CUDA is required; no CPU fallback for this parity check')
    torch.set_num_threads(1)
    torch.manual_seed(19461)
    torch.backends.cuda.matmul.allow_tf32 = False
    torch.backends.cudnn.allow_tf32 = False
    torch.cuda.synchronize()
    started = time.perf_counter()
    settings = dict(material_bias_weight=0., relative_slot_center_weight=0.,
                    reference_center_weight=.5, relative_spectrum_weight=.5,
                    reference_center_scale_ev=.1, relative_spectrum_scale_ev=.1,
                    auxiliary_warmup_updates=1000)
    scalar = RelativeSlotCompositeLoss(**settings)
    padded = BatchedRelativeSlotCompositeLoss(**settings)
    definitions = [
        dict(channels=2, points=19, center_error=.2, shape_error=-.12, masked=True),
        dict(channels=1, points=7, center_error=-.2, shape_error=.08, masked=True),
        dict(channels=2, points=11, center_error=.1, shape_error=.03, metal=False),
        dict(channels=1, points=5, center_error=-.05, shape_error=.02, metal=False),
        dict(channels=2, points=2, center_error=.07, shape_error=.02),
        dict(channels=1, points=31, center_error=.3, shape_error=-.1, masked=True),
    ]
    rows = []
    for step in (0, 500, 1000):
        cases = [cuda_case(**definition) for definition in definitions]
        predictions, samples, references = ([case[i] for case in cases] for i in range(3))
        leaves = tuple(leaf for case in cases for leaf in case[3])
        a, metrics_a = scalar.loss_only_tensors(predictions, samples, step=step, reference_components=references)
        b, metrics_b = padded.loss_only_tensors(predictions, samples, step=step, reference_components=references)
        objective_error = difference(a, b, atol=3e-6, rtol=2e-6)
        gradients_a = torch.autograd.grad(a, leaves, retain_graph=True)
        gradients_b = torch.autograd.grad(b, leaves)
        gradient_errors = [difference(ga, gb) for ga, gb in zip(gradients_a, gradients_b)]
        assert all(bool(torch.isfinite(g).all()) for g in (*gradients_a, *gradients_b))
        metric_errors = {key: difference(metrics_a[key], metrics_b[key], atol=3e-6, rtol=2e-6)
                         for key in ('mae_ev_tensor', 'reference_center_raw_sum_ev_tensor',
                                     'relative_spectrum_raw_sum_ev_tensor', 'metal_material_count_tensor')}
        assert int(metrics_a['metal_material_count_tensor']) == 4
        assert all(not value.requires_grad for value in metrics_a.values())
        assert all(not value.requires_grad for value in metrics_b.values())
        rows.append(dict(step=step, auxiliary_ramp=min(step/1000, 1.),
                         loss_scalar=float(a.detach()), loss_batched=float(b.detach()),
                         objective_abs_error=objective_error, gradient_max_abs_error=max(gradient_errors),
                         metric_abs_errors=metric_errors, metal_materials=4, total_materials=6))

    # Check the additional branch objectives themselves on CUDA, independently
    # of the primary original-reference energy term that legitimately uses both.
    case = cuda_case(channels=2, points=17, center_error=.2, shape_error=.15, masked=True)
    packet = scalar._reference_supervision([case[0]], [case[1]], [case[2]], asynchronous=True)
    center_grad = torch.autograd.grad(packet['reference_center'].sum(), case[3], retain_graph=True, allow_unused=True)
    spectrum_grad = torch.autograd.grad(packet['relative_spectrum'].sum(), case[3], allow_unused=True)
    assert center_grad[0] is None or bool((center_grad[0] == 0).all())
    assert center_grad[1] is not None and bool(torch.isfinite(center_grad[1]).all()) and float(center_grad[1].abs()) > 0
    assert spectrum_grad[1] is None or bool((spectrum_grad[1] == 0).all())
    assert spectrum_grad[0] is not None and bool(torch.isfinite(spectrum_grad[0]).all()) and float(spectrum_grad[0].abs().sum()) > 0
    torch.cuda.synchronize()
    result = dict(status='passed', device='cuda', gpu=torch.cuda.get_device_name(),
                  torch_version=torch.__version__, data='synthetic only; no TRAIN/VAL/TEST records',
                  checks=['ragged_mixed_spin_masked_reference_batched_objectives',
                          'ragged_mixed_spin_masked_reference_batched_gradients',
                          'warmup_steps_0_500_1000', 'metal_only_diagnostic_sums_and_counts',
                          'diagnostics_detached', 'center_and_relative_branch_gradient_isolation'],
                  cases=definitions, results=rows, elapsed_seconds=time.perf_counter()-started)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, indent=2), encoding='utf-8')
    print(json.dumps(result, indent=2))


if __name__ == '__main__':
    main()
