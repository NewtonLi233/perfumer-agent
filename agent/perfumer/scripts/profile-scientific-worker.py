"""Short real-model profile, started by test-scientific-owned-memory.mjs in an owned process.

--source is a predict_band_structure result written by the worker (input_structure, model_input,
eigenvalues_ev); this helper predicts the same request again in its own process. It writes only --out.
Modes: predict (three repeats, memory growth, a smaller query chunk, cache release), cancel (one
prediction, then waits to be killed), large (a 128-atom synthetic cell, memory stress only).
"""
import argparse
import copy
import ctypes as C
import json
import os
from pathlib import Path
import sys
import time
import numpy as np

ROOT = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(ROOT/'agent/perfumer/python'), str(ROOT/'band_package')]
MIB = 1024**2
REPRODUCE_EV = 2e-5      # the worker's result and this process run the same checkpoint, code and query chunk
CHUNK_EV = .002          # measured fixture check of float32 batch-shape sensitivity, not a universal accuracy bound


def memory():
    if os.name == 'nt':
        class Counters(C.Structure):
            _fields_ = [('cb', C.c_ulong), ('faults', C.c_ulong)]+[(name, C.c_size_t) for name in ('peak_rss', 'rss', 'peak_paged', 'paged', 'peak_nonpaged', 'nonpaged', 'pagefile', 'peak_pagefile', 'private')]
        value = Counters(); value.cb = C.sizeof(value)
        api = C.WinDLL('psapi'); kernel = C.WinDLL('kernel32'); kernel.GetCurrentProcess.restype = C.c_void_p
        if not api.GetProcessMemoryInfo(C.c_void_p(kernel.GetCurrentProcess()), C.byref(value), value.cb):
            raise OSError('memory counters failed')
        return dict(rss_bytes=value.rss, peak_rss_bytes=value.peak_rss, private_bytes=value.private)
    fields = dict(line.split(':', 1) for line in Path('/proc/self/status').read_text().splitlines() if ':' in line)
    kib = lambda name: int(fields[name].split()[0])*1024
    return dict(rss_bytes=kib('VmRSS'), peak_rss_bytes=kib('VmHWM'), private_bytes=kib('RssAnon'))


def holds_tensor(value):
    import torch
    if isinstance(value, torch.Tensor):
        return True
    if isinstance(value, dict):
        return any(holds_tensor(v) for v in value.values())
    if isinstance(value, (list, tuple)):
        return any(holds_tensor(v) for v in value)
    return False


def emit(**record):
    print(json.dumps(record), flush=True)


def main():
    parser = argparse.ArgumentParser(); parser.add_argument('--source', required=True); parser.add_argument('--out', required=True)
    parser.add_argument('--mode', choices=['predict', 'cancel', 'large'], default='predict')
    args = parser.parse_args()
    import band_infer as bi
    from resource_budget import release_models
    before = memory(); started = time.perf_counter(); rows = []; results = []
    if args.mode == 'large':
        grid = np.indices((4, 4, 8)).reshape(3, -1).T
        structure = dict(lattice=np.diag([12., 12., 24.]).tolist(), sites=[dict(element='Si', frac=x.tolist()) for x in grid/np.array([4, 4, 8])])
        path = np.column_stack([np.linspace(0, .5, 10), np.zeros((10, 2))]).tolist()
        result = bi.predict_bands(structure, convention='vb', requested_band_indices=[list(range(1, 13))], kpath_frac=path, n_kpoints=10)
        assert len(result['input_structure']['sites']) == 128 and len(result['eigenvalues_ev'][0]) == 10
        assert result['resource_usage_plan']['estimated_peak_bytes'] <= result['resource_usage_plan']['budget_bytes']
        evidence = dict(passed=True, pid=os.getpid(), before=before, after=memory(), elapsed_seconds=time.perf_counter()-started,
            resource_plan=result['resource_usage_plan'], model_provenance=result['model_provenance'],
            note='128-atom synthetic periodic Si cell, real inference for memory stress only; not a physical accuracy validation.')
        Path(args.out).write_text(json.dumps(evidence, indent=2), encoding='utf-8')
        emit(profile_complete=True, pid=os.getpid(), evidence=args.out)
        return
    raw = json.loads(Path(args.source).read_text(encoding='utf-8'))
    structure, request, reference = raw['input_structure'], raw['model_input'], np.asarray(raw['eigenvalues_ev'])
    models = set()
    for i in range(3 if args.mode == 'predict' else 1):
        result = bi.predict_bands(copy.deepcopy(structure), model_input=copy.deepcopy(request))
        # The cache keeps the built model and plain metadata; the checkpoint's own tensors were released after loading.
        model, schema, metadata = bi._MODEL_CACHE
        assert set(metadata) == {'model_config', 'provenance'} and not holds_tensor(metadata), sorted(metadata)
        models.add(id(model))
        rows.append(dict(iteration=i+1, **memory(), elapsed_seconds=time.perf_counter()-started))
        results.append(np.asarray(result['eigenvalues_ev']))
    assert len(models) == 1, 'the model was loaded again for a repeated prediction'
    assert results[0].shape == reference.shape, (results[0].shape, reference.shape)
    delta = float(np.max(np.abs(results[0]-reference)))
    assert delta < REPRODUCE_EV, delta
    if args.mode == 'cancel':
        emit(profile_ready=True, pid=os.getpid(), resident=memory())
        while True:
            time.sleep(.1)
    assert all(np.array_equal(results[0], r) for r in results[1:]), 'repeated predictions differ'
    growth = rows[-1]['rss_bytes']-rows[0]['rss_bytes']
    assert growth < 256*MIB, growth
    default_chunk = result['model_provenance']['query_chunk']
    # The same request under a genuinely smaller query chunk (decoder rows per batch); the sampled k points stay the same.
    original_plan = bi.plan_band_v2
    def narrow_plan(*a, **kw):
        plan = original_plan(*a, **kw); plan['query_chunk'] = 3; return plan
    bi.plan_band_v2 = narrow_plan
    try:
        narrow = bi.predict_bands(copy.deepcopy(structure), model_input=copy.deepcopy(request))
    finally:
        bi.plan_band_v2 = original_plan
    assert narrow['model_provenance']['query_chunk'] == 3 < default_chunk, (narrow['model_provenance']['query_chunk'], default_chunk)
    chunk_delta = float(np.max(np.abs(results[0]-np.asarray(narrow['eigenvalues_ev']))))
    assert chunk_delta < CHUNK_EV, chunk_delta
    release_models()
    assert bi._MODEL_CACHE is None and bi._MODEL_CACHE_KEY is None
    evidence = dict(passed=True, pid=os.getpid(), source='worker result of examples/band-v2/WSe2-request.json, predicted again here',
        before=before, iterations=rows, after_cache_release=memory(), repeat_exact=True, rss_growth_bytes=growth,
        default_query_chunk=default_chunk, default_chunk_vs3_max_delta_ev=chunk_delta, worker_result_max_delta_ev=delta,
        analysis=result['analysis'], resource_plan=result['resource_usage_plan'], model_provenance=result['model_provenance'],
        chunk_numerics_note='Observed float32 batch-shape sensitivity on this fixture; no universal error bound or physical accuracy claim.')
    Path(args.out).write_text(json.dumps(evidence, indent=2, ensure_ascii=False), encoding='utf-8')
    emit(profile_complete=True, pid=os.getpid(), evidence=args.out)


if __name__ == '__main__':
    main()
