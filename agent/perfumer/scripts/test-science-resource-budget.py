"""Band analysis (schema v4), bounded neighbour graph and pre-allocation budgets.

Runs with no arguments and needs no model: the bands are synthetic, laid on the standard path of the
zinc-blende GaAs example (agent/perfumer/examples/GaAs.json), and the planners get the same cell.

  python scripts/test-science-resource-budget.py [--out evidence.json]

Without --out the evidence is written to a temporary folder that is removed after a pass.
"""
import argparse
import copy
import hashlib
import json
from pathlib import Path
import shutil
import sys
import tempfile
import time
import numpy as np

ROOT = Path(__file__).resolve().parents[3]
APP = ROOT / 'agent/perfumer'
sys.path[:0] = [str(APP / 'python'), str(ROOT / 'band_package')]
from band_analysis import analyse_bands, SCHEMA, HC_EV_NM
from bounded_geometry import periodic_graph
from kpath_request import auto_kpath_labelled
from resource_budget import plan_structure, plan_qe

GIB = 1024**3
GAP, VALENCE_SLOPE, CONDUCTION_SLOPE = 1.2, 0.8, 0.3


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


def gaas_bands(lattice, npoints=40):
    """Twelve synthetic bands on the GaAs path: valence maximum at Γ (zero), conduction minimum GAP eV above it at X."""
    q, labels, x, breaks = auto_kpath_labelled(lattice, npoints)
    assert 'G' in labels and 'X' in labels, labels
    reciprocal = 2*np.pi*np.linalg.inv(np.asarray(lattice, float)).T
    cart = q @ reciprocal
    to_x = np.min([np.linalg.norm(cart - cart[i], axis=1) for i in labels['X']], axis=0)
    top = -VALENCE_SLOPE*np.linalg.norm(cart, axis=1)          # Γ is the origin of every Γ point on the path
    bottom = GAP + CONDUCTION_SLOPE*to_x
    bands = np.concatenate([top[:, None] - .7*np.arange(5, -1, -1), bottom[:, None] + .6*np.arange(6)], axis=1)
    assert (np.diff(bands, axis=1) > 0).all()
    kpath = {'labels': labels, 'x': x, 'breaks': breaks, 'kpoints': q.tolist()}
    return bands[None], kpath


def close(a, b, tol=1e-9):
    return a is not None and abs(a - b) <= tol


def check_analysis(lattice):
    """What version 4 of the analysis reports; every input array must stay unchanged."""
    gapped, kpath = gaas_bands(lattice)
    ranks = [list(range(7, 19))]                               # fixed global ranks 7..18, as a GaAs-like request has
    direct_expected = float(np.min(gapped[0, :, 6:].min(axis=1) - gapped[0, :, :6].max(axis=1)))
    inputs = {}

    def run(name, pred, convention, **kwargs):
        inputs[name] = (pred, np.array(pred, copy=True))
        out = analyse_bands(pred, convention, **kwargs)
        assert out['schema_version'] == SCHEMA == 'perfumer-band-analysis-v4', out['schema_version']
        assert out['eligible_for_gap_target'] == (out['band_gap_ev'] is not None)
        assert out['eligible_for_metallicity_target'] == (out['is_metallic_by_prediction'] is not None)
        return out

    report = {}
    # 1. A gap: band edges, their band numbers and k points, gap type and character.
    a = run('gap', gapped, 'vb', fixed_ranks=ranks, kpath=kpath)
    assert close(a['band_gap_ev'], GAP) and a['band_overlap_ev'] is None and a['is_metallic_by_prediction'] is False, a
    assert a['energy_reference'] == 'valence_band_maximum' and a['band_numbers'] == ranks[0]
    assert close(a['vbm']['energy_ev'], 0.) and a['vbm']['point'] == 'Γ' and a['vbm']['band'] == 12 and a['occupied_bands'] == 12
    assert close(a['cbm']['energy_ev'], GAP) and a['cbm']['point'] == 'X' and a['cbm']['band'] == 13
    assert a['gap_type'] == 'indirect' and close(a['direct_gap_ev'], direct_expected) and a['direct_gap_ev'] > a['band_gap_ev'] + 1e-3
    assert a['electronic_character'] == 'semiconductor' and close(a['absorption_edge_nm'], HC_EV_NM/GAP)
    assert a['eligible_for_gap_target'] and a['eligible_for_metallicity_target'] and 'spin_channels' not in a
    plain = run('gap_without_ranks', gapped.tolist(), 'vb')       # a JSON list; without ranks bands count 1..12
    assert plain['vbm']['band'] == 6 and plain['cbm']['band'] == 7 and 'point' not in plain['vbm'] and close(plain['band_gap_ev'], GAP)
    report['gap'] = {k: a[k] for k in ('band_gap_ev', 'gap_type', 'direct_gap_ev', 'vbm', 'cbm', 'electronic_character')}

    # 2. Overlapping edges: a metal with gap 0 and the size of the overlap, still eligible for both targets.
    overlap = gapped.copy(); overlap[..., 6:] -= GAP + .3
    o = run('overlap', overlap, 'vb', fixed_ranks=ranks, kpath=kpath)
    assert o['band_gap_ev'] == 0.0 and close(o['band_overlap_ev'], .3) and o['is_metallic_by_prediction'] is True, o
    assert o['gap_type'] is None and o['electronic_character'] == 'semimetal_or_metal' and o['absorption_edge_nm'] is None
    assert close(o['band_edge_separation_ev'], -.3) and o['vbm']['point'] == 'Γ' and o['cbm']['point'] == 'X'
    assert o['eligible_for_gap_target'] and o['eligible_for_metallicity_target']
    report['overlap'] = {k: o[k] for k in ('band_gap_ev', 'band_overlap_ev', 'is_metallic_by_prediction', 'electronic_character')}

    # 3. Two spin channels: edges are taken across both channels; each channel keeps its own analysis.
    for shift, gap, overlap_ev in ((.5, GAP - .5, None), (1.5, 0.0, .3)):
        two = np.concatenate([gapped, gapped + shift], axis=0)
        s = run(f'two_spin_{shift}', two, 'vb', fixed_ranks=ranks*2, kpath=kpath)
        assert s['n_spin'] == 2 and len(s['spin_channels']) == 2
        assert s['vbm']['spin'] == 1 and s['cbm']['spin'] == 0 and close(s['band_gap_ev'], gap), s
        assert (s['band_overlap_ev'] is None) if overlap_ev is None else close(s['band_overlap_ev'], overlap_ev)
        assert s['is_metallic_by_prediction'] is (overlap_ev is not None)
        assert all(close(c['band_gap_ev'], GAP) and c['n_spin'] == 1 for c in s['spin_channels'])
        report[f'two_spin_shift_{shift}'] = {'band_gap_ev': s['band_gap_ev'], 'band_overlap_ev': s['band_overlap_ev'],
            'vbm_spin': s['vbm']['spin'], 'cbm_spin': s['cbm']['spin'],
            'channel_gaps_ev': [c['band_gap_ev'] for c in s['spin_channels']]}

    # 4. The fermi convention: a gap around zero, a band crossing zero (metal), and bands it cannot classify.
    f = run('fermi_gap', gapped - .6, 'fermi', fixed_ranks=ranks, kpath=kpath)
    assert f['energy_reference'] == 'fermi_level' and f['bands_crossing_fermi'] == []
    assert close(f['band_gap_ev'], GAP) and f['is_metallic_by_prediction'] is False and f['vbm']['band'] == 12, f
    m = run('fermi_metal', gapped - 1.3, 'fermi', fixed_ranks=ranks, kpath=kpath)
    assert m['bands_crossing_fermi'] == [13] and m['band_gap_ev'] == 0.0 and m['is_metallic_by_prediction'] is True, m
    assert m['electronic_character'] == 'metal' and 'vbm' not in m and m['eligible_for_gap_target']
    u = run('fermi_unclassifiable', gapped - 10., 'fermi', fixed_ranks=ranks, kpath=kpath)
    assert u['bands_crossing_fermi'] == [] and u['band_gap_ev'] is None and u['is_metallic_by_prediction'] is None, u
    assert not u['eligible_for_gap_target'] and not u['eligible_for_metallicity_target'] and 'vbm' not in u
    report['fermi'] = {'gap': f['band_gap_ev'], 'crossing_metal': m['bands_crossing_fermi'],
                       'unclassifiable': {'band_gap_ev': u['band_gap_ev'], 'is_metallic_by_prediction': u['is_metallic_by_prediction']}}

    # 5. Malformed input is refused, not analysed.
    bad = gapped.copy(); bad[0, 3, 4] = np.nan
    for args in ((bad, 'vb'), (gapped, 'vbm'), (gapped[..., :11], 'vb')):
        try:
            analyse_bands(*args)
        except ValueError:
            pass
        else:
            raise AssertionError('malformed analysis input was accepted')

    for name, (given, before) in inputs.items():
        assert np.array_equal(np.asarray(given), before), name + ' input was modified'
    report['inputs_unchanged'] = sorted(inputs)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--out', help='evidence JSON to keep (default: a temporary folder removed after a pass)')
    args = parser.parse_args()

    source = APP / 'examples/GaAs.json'
    before = source.read_bytes(); gaas = json.loads(before)
    structure = {'lattice': gaas['lattice'], 'sites': gaas['sites']}
    original = copy.deepcopy(structure)
    analysis = check_analysis(gaas['lattice'])

    rng = np.random.default_rng(20261019); graph_cases = []
    for n, lattice in [(8, np.eye(3)*5.8), (12, np.array([[4., 0, 0], [1.1, 4.1, 0], [.2, .4, 7.]])), (144, np.eye(3)*3.)]:
        frac = rng.random((n, 3)); start = time.perf_counter(); expected = dense_reference(lattice, frac); actual = periodic_graph(lattice, frac)
        assert len(actual[0]) > 0
        for a, b in zip(actual, expected):
            assert a.shape == b.shape and np.array_equal(a, b), (n, a.shape, b.shape)
        graph_cases.append(dict(atoms=n, edges=len(actual[0]), seconds=time.perf_counter()-start, exact_match=True))

    grid = np.indices((4, 4, 8)).reshape(3, -1).T
    silicon = dict(lattice=np.diag([12., 12., 24.]).tolist(), sites=[dict(element='Si', frac=x.tolist()) for x in grid/np.array([4, 4, 8])])
    plan = plan_structure(silicon, 400, budget=4*GIB)
    assert 1 <= plan['encoder_k_chunk'] < 32 and plan['estimated_peak_bytes'] <= plan['budget_bytes'], plan
    small = plan_structure(structure, 60, budget=4*GIB)
    assert small['encoder_k_chunk'] == 32 and small['estimated_peak_bytes'] <= small['budget_bytes'] and small['atom_count'] == 2, small
    # Relaxation is what the product plans with plan_structure today (relax_infer.py): one graph at a time.
    relax = plan_structure(structure, 1, relaxation=True, budget=2*GIB)
    assert relax['encoder_k_chunk'] == 1 and relax['estimated_peak_bytes'] <= relax['budget_bytes'], relax
    rejected = []
    for label, st, budget, kwargs in [
            ('budget', silicon, 256*1024**2, {}),
            ('tiny_cell', dict(lattice=(np.eye(3)*.001).tolist(), sites=silicon['sites'][:1]), 8*GIB, {}),
            ('dense', dict(lattice=np.eye(3).tolist(), sites=silicon['sites']), 8*GIB, {}),
            ('relax_budget', silicon, GIB, {'relaxation': True})]:
        try:
            plan_structure(st, 1 if kwargs else 400, budget=budget, **kwargs)
        except ValueError as error:
            assert 'RESOURCE_BUDGET' in str(error), (label, str(error)); rejected.append(dict(case=label, error=str(error)))
        else:
            raise AssertionError(label + ' was not refused')

    qe_plan = plan_qe(structure, 60, 480, [4, 4, 4], 72, 8, budget=4*GIB)
    assert qe_plan['estimated_peak_bytes'] <= qe_plan['budget_bytes'] and 1 <= qe_plan['mpi_ranks'] <= 4, qe_plan
    assert qe_plan['requested_mpi_ranks'] == 8 and qe_plan['full_grid_kpoints'] == 64
    try:
        plan_qe(structure, 600, 4800, [20, 20, 20], 720, 8, budget=4*GIB)
    except ValueError as error:
        assert 'RESOURCE_BUDGET' in str(error); rejected.append(dict(case='qe_basis', error=str(error)))
    else:
        raise AssertionError('QE basis over budget was not refused')
    assert source.read_bytes() == before and structure == original

    evidence = dict(passed=True, structure_source=str(source.relative_to(ROOT)), source_sha256=hashlib.sha256(before).hexdigest(),
        analysis=analysis, graph_equivalence=graph_cases, adaptive_plan=plan, gaas_band_plan=small, gaas_relax_plan=relax,
        qe_plan=qe_plan, rejections=rejected, source_unchanged=True,
        note='No model needed: synthetic bands on the GaAs path; dense reference graph capped at 144 atoms.')
    temp = None if args.out else Path(tempfile.mkdtemp(prefix='perfumer-resource-budget-'))
    out = Path(args.out) if args.out else temp / 'evidence.json'
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(evidence, indent=2, ensure_ascii=False), encoding='utf-8')
    if temp is not None:
        shutil.rmtree(temp)
    print(json.dumps(dict(passed=True, evidence=None if temp is not None else str(out),
        graph_cases=len(graph_cases), rejections=[r['case'] for r in rejected])))


if __name__ == '__main__':
    main()
