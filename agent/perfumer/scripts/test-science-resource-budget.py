"""Read-only InSb evidence regression and bounded preallocation/geometry checks."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import sys
import time
import numpy as np

ROOT = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(ROOT/'agent/perfumer/python'), str(ROOT/'band_package')]
from band_analysis import analyse_bands
from bounded_geometry import periodic_graph
from resource_budget import plan_structure, plan_qe


def dense_reference(lattice, frac, cutoff=6., max_neigh=32):
    frac = np.asarray(frac) % 1.; cart=frac@lattice
    reach=np.maximum(np.ceil(cutoff*np.linalg.norm(np.linalg.inv(lattice),axis=0)).astype(int),1)
    shifts=np.stack(np.meshgrid(*[np.arange(-r,r+1) for r in reach],indexing='ij'),-1).reshape(-1,3).astype(float)
    d=cart[None,:,None,:]+(shifts@lattice)[None,None,:,:]-cart[:,None,None,:]
    r=np.linalg.norm(d,axis=-1);r[r<1e-8]=np.inf
    src,dst,shift,vec=[],[],[],[];nimg=len(shifts)
    for i in range(len(frac)):
        flat=r[i].reshape(-1);keep=np.flatnonzero(flat<cutoff)
        direction=np.rint(d[i].reshape(-1,3)[keep]/1e-8).astype(np.int64)
        shell=np.rint(flat[keep]/1e-8).astype(np.int64)
        order=np.lexsort((keep//nimg,direction[:,2],direction[:,1],direction[:,0],shell))
        keep=keep[order[:max_neigh]]
        src.extend([i]*len(keep));dst.extend(keep//nimg);shift.extend(shifts[keep%nimg]);vec.extend(d[i].reshape(-1,3)[keep])
    return np.asarray(src),np.asarray(dst),np.asarray(shift).reshape(-1,3),np.asarray(vec).reshape(-1,3)


def main():
    parser=argparse.ArgumentParser();parser.add_argument('--insb',required=True);parser.add_argument('--out',required=True)
    args=parser.parse_args();source=Path(args.insb);before=source.read_bytes();data=json.loads(before)
    pred=np.asarray(data['eigenvalues_ev']);copy=pred.copy();analysis=analyse_bands(pred,'vb')
    assert analysis['rank_order']['adjacent_violation_count']==85
    assert abs(analysis['nominal_indirect_gap_ev']-(-.03789037466049194))<1e-9
    assert abs(analysis['diagnostics']['fixed_columns_indirect_gap_ev']-.1971832513809204)<1e-8
    assert analysis['band_gap_ev'] is None and analysis['is_metallic_by_prediction'] is None
    assert not analysis['eligible_for_gap_target'] and np.array_equal(pred,copy)
    positive=np.tile(np.arange(12,dtype=float),(1,3,1));valid=analyse_bands(positive,'vb')
    assert valid['band_gap_ev']==1 and valid['eligible_for_gap_target']
    overlap=positive.copy();overlap[0,1]+=2
    assert analyse_bands(overlap,'vb')['nominal_indirect_gap_ev']==-1
    assert analyse_bands(overlap,'vb')['band_gap_ev'] is None
    two=np.concatenate([positive,positive+2],axis=0);twoval=analyse_bands(two,'vb')
    assert twoval['nominal_indirect_gap_ev']==-1 and len(twoval['spin_channels'])==2
    fermi=analyse_bands(positive-5.5,'fermi');assert fermi['fermi_energy_ev'] is None and fermi['is_metallic_by_prediction'] is None
    rng=np.random.default_rng(20261019);graph_cases=[]
    for n,lattice in [(8,np.eye(3)*5.8),(12,np.array([[4.,0,0],[1.1,4.1,0],[.2,.4,7.]])),(144,np.eye(3)*3.)]:
        frac=rng.random((n,3));start=time.perf_counter();expected=dense_reference(lattice,frac);actual=periodic_graph(lattice,frac)
        for a,b in zip(actual,expected):assert np.array_equal(a,b), (n,np.max(np.abs(a-b)))
        graph_cases.append(dict(atoms=n,edges=len(actual[0]),seconds=time.perf_counter()-start,exact_match=True))
    grid=np.indices((4,4,8)).reshape(3,-1).T
    structure=dict(lattice=np.diag([12.,12.,24.]).tolist(),sites=[dict(element='Si',frac=x.tolist()) for x in grid/np.array([4,4,8])])
    plan=plan_structure(structure,400,budget=4*1024**3)
    assert 1<=plan['encoder_k_chunk']<32 and plan['estimated_peak_bytes']<=plan['budget_bytes']
    rejected=[]
    for label,st,budget in [('budget',structure,256*1024**2),('tiny_cell',dict(lattice=(np.eye(3)*.001).tolist(),sites=structure['sites'][:1]),8*1024**3),('dense',dict(lattice=np.eye(3).tolist(),sites=structure['sites']),8*1024**3)]:
        try:plan_structure(st,400,budget=budget)
        except ValueError as error:
            assert 'RESOURCE_BUDGET' in str(error);rejected.append(dict(case=label,error=str(error)))
        else:raise AssertionError(label+' was not refused')
    assert source.read_bytes()==before
    qe_plan=plan_qe(data['input_structure'],60,480,[4,4,4],72,8,budget=4*1024**3)
    assert qe_plan['estimated_peak_bytes']<=qe_plan['budget_bytes'] and qe_plan['mpi_ranks']<=4
    try:plan_qe(data['input_structure'],600,4800,[20,20,20],720,8,budget=4*1024**3)
    except ValueError as error:
        assert 'RESOURCE_BUDGET' in str(error);rejected.append(dict(case='qe_basis',error=str(error)))
    else:raise AssertionError('QE basis over budget was not refused')
    evidence=dict(passed=True,source_sha256=hashlib.sha256(before).hexdigest(),analysis=analysis,
        graph_equivalence=graph_cases,adaptive_plan=plan,qe_plan=qe_plan,rejections=rejected,
        source_unchanged=True,note='No model needed for analysis or resource refusal; dense reference test capped at 144 atoms.')
    Path(args.out).write_text(json.dumps(evidence,indent=2),encoding='utf-8');print(json.dumps(dict(passed=True,evidence=args.out)))

if __name__=='__main__':main()
