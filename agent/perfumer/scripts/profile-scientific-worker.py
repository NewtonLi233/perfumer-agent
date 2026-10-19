"""Short real-model profile; writes only to the explicitly supplied task folder."""
import argparse
import ctypes as C
import json
import os
from pathlib import Path
import sys
import time
import numpy as np

ROOT=Path(__file__).resolve().parents[3]
sys.path[:0]=[str(ROOT/'agent/perfumer/python'),str(ROOT/'band_package')]


def memory():
    class Counters(C.Structure):
        _fields_=[('cb',C.c_ulong),('faults',C.c_ulong)]+[(name,C.c_size_t) for name in ('peak_rss','rss','peak_paged','paged','peak_nonpaged','nonpaged','pagefile','peak_pagefile','private')]
    value=Counters();value.cb=C.sizeof(value)
    api=C.WinDLL('psapi');kernel=C.WinDLL('kernel32');kernel.GetCurrentProcess.restype=C.c_void_p
    if not api.GetProcessMemoryInfo(C.c_void_p(kernel.GetCurrentProcess()),C.byref(value),value.cb):raise OSError('memory counters failed')
    return dict(rss_bytes=value.rss,peak_rss_bytes=value.peak_rss,private_bytes=value.private)


def main():
    parser=argparse.ArgumentParser();parser.add_argument('--source',required=True);parser.add_argument('--out',required=True);parser.add_argument('--mode',choices=['predict','cancel','large'],default='predict')
    args=parser.parse_args();raw=json.loads(Path(args.source).read_text());structure=raw['input_structure']
    import band_infer as bi
    before=memory();started=time.perf_counter();rows=[];results=[]
    if args.mode=='large':
        grid=np.indices((4,4,8)).reshape(3,-1).T
        structure=dict(lattice=np.diag([12.,12.,24.]).tolist(),sites=[dict(element='Si',frac=x.tolist()) for x in grid/np.array([4,4,8])])
        path=np.column_stack([np.linspace(0,.5,10),np.zeros((10,2))]).tolist()
        result=bi.predict_bands(structure,convention='vb',kpath_frac=path,n_kpoints=10)
        assert len(result['input_structure']['sites'])==128 and len(result['eigenvalues_ev'][0])==10
        assert result['resource_usage_plan']['estimated_peak_bytes']<=4*1024**3
        evidence=dict(passed=True,pid=os.getpid(),before=before,after=memory(),elapsed_seconds=time.perf_counter()-started,
            resource_plan=result['resource_usage_plan'],model_provenance=result['model_provenance'],
            note='128-atom synthetic periodic Si cell, real inference for memory stress only; not a physical accuracy validation.')
        Path(args.out).write_text(json.dumps(evidence,indent=2),encoding='utf-8')
        print(json.dumps(dict(profile_complete=True,pid=os.getpid(),evidence=args.out)),flush=True)
        return
    for i in range(3 if args.mode=='predict' else 1):
        result=bi.predict_bands(structure,convention='vb',kpath_frac=raw['kpoints_frac'],n_kpoints=60)
        assert 'model' not in bi._MODEL_CACHE[2] and 'model_ema' not in bi._MODEL_CACHE[2]
        rows.append(dict(iteration=i+1,**memory(),elapsed_seconds=time.perf_counter()-started))
        results.append(np.asarray(result['eigenvalues_ev']))
    delta=float(np.max(np.abs(results[0]-np.asarray(raw['eigenvalues_ev']))))
    assert delta<2e-5, delta
    if args.mode=='predict':
        assert all(np.array_equal(results[0],r) for r in results[1:])
        assert rows[-1]['rss_bytes']-rows[0]['rss_bytes']<256*1024**2
        # Compare identical full-path inputs under a genuinely smaller encoder chunk.
        original_plan=bi.plan_structure
        def narrow_plan(*a,**kw):
            plan=original_plan(*a,**kw);plan['encoder_k_chunk']=3;return plan
        bi.plan_structure=narrow_plan
        narrow=bi.predict_bands(structure,convention='vb',kpath_frac=raw['kpoints_frac'],n_kpoints=60)
        chunk_delta=float(np.max(np.abs(results[0]-np.asarray(narrow['eigenvalues_ev']))))
        assert chunk_delta<.002,chunk_delta  # measured fixture check, not a universal accuracy bound
        from resource_budget import release_models
        release_models()
        evidence=dict(passed=True,pid=os.getpid(),source='real unmodified packaged checkpoint + new source',before=before,
            iterations=rows,after_cache_release=memory(),repeat_exact=True,chunk32_vs3_max_delta_ev=chunk_delta,
            original_export_max_delta_ev=delta,analysis=result['analysis'],resource_plan=result['resource_usage_plan'])
        evidence['model_provenance']=result['model_provenance']
        evidence['chunk_numerics_note']='Observed float32 batch-shape sensitivity on this fixture; no universal error bound or physical accuracy claim.'
        Path(args.out).write_text(json.dumps(evidence,indent=2),encoding='utf-8')
        print(json.dumps(dict(profile_complete=True,pid=os.getpid(),evidence=args.out)),flush=True)
    else:
        print(json.dumps(dict(profile_ready=True,pid=os.getpid(),resident=memory())),flush=True)
        while True:time.sleep(.1)

if __name__=='__main__':main()
