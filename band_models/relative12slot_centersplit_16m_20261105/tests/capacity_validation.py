"""Full-size disposable CUDA resume and throughput checks, using TRAIN only.

No tested weights are supplied to the production run. The resume check uses
deterministic algorithms for an exact comparison; the benchmark uses the normal
production algorithm settings and full production batch/auxiliary semantics.
"""
import os
os.environ['CUBLAS_WORKSPACE_CONFIG'] = ':4096:8'
import copy
import gc
import json
import math
import sys
import time
from pathlib import Path

import torch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from perfumer_relative12.train import resolve_config, train


def read(path):
    return json.loads(path.read_text('utf-8'))


def run_case(config, name, updates, resume=False):
    cfg = copy.deepcopy(config)
    cfg['run_dir'] = str(ROOT / 'work' / 'capacity_validation' / name)
    dest = Path(cfg['run_dir'])
    if not resume:
        assert not dest.exists(), f'Disposable run already exists: {dest}'
    train(cfg, resume=resume, max_updates=updates)
    status = read(dest / 'status.json')
    assert status['status'] == 'stopped_at_update_limit'
    assert status['successful_updates'] == updates
    assert status['samples_exposed'] == status['offset'] == updates * cfg['batch_size']
    assert status['epoch'] == 0
    assert status['total_trainable_parameters'] == json.loads((ROOT / 'reports/parameter_count.json').read_text('utf-8'))['total_trainable_parameters']
    gc.collect()
    torch.cuda.empty_cache()
    return dest, status


def compare(a, b, path='root'):
    if torch.is_tensor(a):
        assert torch.equal(a, b), (path, float((a - b).abs().max()))
        return a.numel()
    if isinstance(a, dict):
        assert a.keys() == b.keys(), path
        return sum(compare(a[k], b[k], path + '.' + str(k)) for k in a)
    if isinstance(a, (list, tuple)):
        assert len(a) == len(b), path
        return sum(compare(x, y, path + '.' + str(i)) for i, (x, y) in enumerate(zip(a, b)))
    assert a == b, (path, a, b)
    return 0


def main():
    started = time.monotonic()
    config = resolve_config(ROOT / 'configs' / 'train_center16m.json')
    assert config['device'] == 'cuda' and config['initialization'] == 'fresh_random'
    assert torch.cuda.is_available()
    torch.use_deterministic_algorithms(True)
    full, _ = run_case(config, 'uninterrupted', 12)
    resumed, _ = run_case(config, 'resumed', 5)
    middle = torch.load(resumed / 'latest.pt', map_location='cpu', weights_only=True)
    assert middle['training_state']['offset'] == 160
    assert math.isclose(middle['optimizer']['param_groups'][0]['lr'], 1e-6)
    del middle
    run_case(config, 'resumed', 12, resume=True)
    a = torch.load(full / 'latest.pt', map_location='cpu', weights_only=True)
    b = torch.load(resumed / 'latest.pt', map_location='cpu', weights_only=True)
    sections = ('model', 'auxiliary', 'optimizer', 'scheduler', 'python_rng', 'numpy_rng', 'torch_rng', 'cuda_rng')
    compared = {key: compare(a[key], b[key], key) for key in sections}
    state_a, state_b = dict(a['training_state']), dict(b['training_state'])
    state_a.pop('elapsed_seconds'); state_b.pop('elapsed_seconds')
    compare(state_a, state_b, 'training_state')
    assert a['data_fingerprint'] == b['data_fingerprint'] == '67e2e2c847f14fb1f88f268d1028ff5c5c3b95675330939db56f718f94ee13cb'
    resume_report = dict(status='passed', updates=12, interrupted_after=5, samples_exposed=384,
        comparison='bitwise exact', tensor_elements_compared=compared,
        deterministic_algorithms=True, production_weights=False,
        restored=['model', 'auxiliary', 'optimizer', 'scheduler', 'offset', 'sample_count', 'all_rng'])
    del a, b
    gc.collect()
    torch.cuda.empty_cache()
    torch.use_deterministic_algorithms(False)
    bench, status = run_case(config, 'throughput', 180)
    rows = [json.loads(line) for line in (bench / 'training.jsonl').read_text('utf-8').splitlines()]
    assert all(math.isfinite(row[key]) for row in rows for key in ('loss_dimensionless', 'mae_ev', 'gradient_norm'))
    stable = [row for row in rows if row['successful_updates'] > 30]
    seconds = sum(row['window_seconds'] for row in stable)
    samples = sum(row['window_materials'] for row in stable)
    benchmark_report = dict(status='passed', updates=180, stable_materials=samples,
        stable_seconds=seconds, materials_per_second=samples / seconds,
        finite_loss_and_gradient_all_windows=True,
        peak_allocated_gib=status['gpu_peak_allocated_gib'], peak_reserved_gib=status['gpu_peak_reserved_gib'],
        effective_batch_size=config['batch_size'], microbatch_materials=config['microbatch_materials'],
        k_chunk_size=config['model']['k_chunk_size'], data_workers=config['data_workers'],
        torch_threads=config['torch_threads'], deterministic_algorithms=False, production_weights=False,
        note='Warmup-only speed check, not a model-quality estimate; production measurement follows.')
    report = dict(status='passed', torch_version=torch.__version__, gpu=torch.cuda.get_device_name(0),
        model_parameters=status['model_parameters'], auxiliary_parameters=status['auxiliary_parameters'],
        total_trainable_parameters=status['total_trainable_parameters'],
        resume=resume_report, benchmark=benchmark_report, elapsed_seconds=time.monotonic() - started)
    (ROOT / 'reports' / 'capacity_validation_center16m.json').write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    print(json.dumps(report), flush=True)


if __name__ == '__main__':
    main()
