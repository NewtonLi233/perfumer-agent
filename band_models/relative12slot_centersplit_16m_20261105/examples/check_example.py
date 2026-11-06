"""Exercise the published one-record metal example on CPU with fresh weights."""
import hashlib
import json
import math
import sys
from pathlib import Path

import torch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from perfumer_relative12.contract import parse_record
from perfumer_relative12.data import make_sample, safe_model_input
from perfumer_relative12.model import PeriodicNQSBandModel
from perfumer_relative12.prepare import composition_key, group_split
from perfumer_relative12.train import criterion_from_config


def main():
    torch.set_num_threads(1)
    config = json.loads((ROOT / 'configs/train_center16m.json').read_text(encoding='utf-8'))
    manifest = json.loads((ROOT / 'source_manifest.json').read_text(encoding='utf-8'))
    example = manifest['example']
    raw = (ROOT / example['file']).read_bytes()
    assert len(raw.splitlines()) == 1 and hashlib.sha256(raw).hexdigest() == example['source_line_sha256']
    features = json.loads((ROOT / 'reference_metadata/feature_schema.json').read_text(encoding='utf-8'))
    inputs, labels = parse_record(raw)
    family = composition_key(inputs['structure'])
    assert group_split(family, config['seed']) == 'train' and family == example['composition']
    sample = make_sample(inputs, labels, features, cutoff=config['model']['cutoff'])
    assert tuple(sample['y'].shape) == (example['channels'], example['kpoints'], 12)
    assert bool(sample['label_mask'][:, 0, :].all())
    center_target = sample['y'][:, 0, :].mean()
    torch.manual_seed(config['seed'])
    model = PeriodicNQSBandModel(**config['model']).cpu().train()
    predictions, branches = model.forward_batch_with_reference([safe_model_input(sample)])
    branch = branches[0]
    torch.testing.assert_close(predictions[0], branch['relative_spectrum_ev'] + branch['center_ev'], atol=0, rtol=0)
    criterion = criterion_from_config(config)
    loss, metrics = criterion.loss_only_tensors(predictions, [sample], step=1000, reference_components=branches)
    loss.backward()
    gradients = [weight.grad for weight in model.parameters() if weight.grad is not None]
    assert gradients and all(bool(torch.isfinite(gradient).all()) for gradient in gradients)
    assert int(metrics['metal_material_count_tensor']) == 1
    center_error = float((branch['center_ev'].detach() - center_target).abs())
    relative_error = float((branch['relative_spectrum_ev'].detach() - (sample['y'] - center_target)).abs()[sample['label_mask']].mean())
    assert math.isclose(center_error, float(metrics['reference_center_raw_sum_ev_tensor']), abs_tol=2e-6)
    assert math.isclose(relative_error, float(metrics['relative_spectrum_raw_sum_ev_tensor']), abs_tol=2e-6)
    print(json.dumps({'status': 'passed', 'device': 'cpu', 'initialization': 'fresh_random',
        'composition': family, 'split': 'train', 'shape': list(sample['y'].shape),
        'valid_labels': int(sample['label_mask'].sum()), 'target_center_ev': float(center_target),
        'example_loss': float(loss.detach()), 'center_error_ev': center_error,
        'relative_spectrum_error_ev': relative_error, 'finite_backward': True}, indent=2))


if __name__ == '__main__':
    main()
