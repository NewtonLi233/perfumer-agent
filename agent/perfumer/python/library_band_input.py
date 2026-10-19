"""Rebuild the archived model input contract without loading any DFT targets."""
from __future__ import annotations

from collections import Counter
import numpy as np


def parse_input(xin):
    from exp.band3.preprocess import CRYSTAL_INDEX
    if xin.get('schema_version') != 'perfumer-band-v4-model-input-v2':
        raise ValueError('Unsupported material-library input schema.')
    if set(xin) != {'structure', 'physical_conditions', 'k_geometry', 'band_request', 'target_kind', 'schema_version'}:
        raise ValueError('Material-library inference accepts the input-only contract, not targets or instructions.')
    st, pc, kg, br = (xin[name] for name in ('structure', 'physical_conditions', 'k_geometry', 'band_request'))
    convention = {'shared_vbm_zero': 'vb', 'fermi_zero': 'fermi'}.get(br.get('energy_reference'))
    if convention is None or br.get('band_axis_semantics') != 'energy_rank_at_each_k':
        raise ValueError('Unsupported library energy reference or band axis.')
    if (br.get('num_valence_bands'), br.get('num_conduction_bands'), br.get('sampling_mode')) != (6, 6, 'full_actual_path'):
        raise ValueError('Library input must request the original full 6+6 rank path.')
    spin = pc['spin']
    n_spin = {'scalar': 1, 'collinear': 2}.get(spin.get('representation'))
    if n_spin is None or spin.get('spin_orbit') is True or spin.get('noncollinear') is True:
        raise ValueError('This material-library input requires unsupported noncollinear/SOC physics; it was not silently simplified.')
    lattice = np.asarray(st['lattice']['matrix'], np.float64)
    pbc = st['lattice'].get('pbc', [True, True, True])
    if pbc != [True, True, True]:
        raise ValueError('Archived full-condition inference currently requires its original three-dimensional periodic cell.')
    species, frac = [], []
    for site in st['sites']:
        sp = site['species']
        if len(sp) != 1 or abs(float(sp[0].get('occu', 1)) - 1) > 1e-6:
            raise ValueError('Partial occupancy cannot be reused as an ordered input.')
        species.append(str(sp[0]['element'])); frac.append(site['abc'])
    frac = np.asarray(frac, np.float64)
    if lattice.shape != (3, 3) or frac.shape != (len(species), 3) or not len(species):
        raise ValueError('Invalid library geometry shapes.')
    if not np.isfinite(lattice).all() or not np.isfinite(frac).all() or abs(np.linalg.det(lattice)) < 1e-9:
        raise ValueError('Invalid library geometry values.')
    kfrac = np.asarray(kg['kpoints_fractional'], np.float64)
    kcart = np.asarray(kg['kpoints_cartesian_inv_angstrom'], np.float64)
    recip = np.asarray(kg['reciprocal_lattice_inv_angstrom'], np.float64)
    K = len(kfrac)
    if K < 1 or K > 10000 or kfrac.shape != (K, 3) or kcart.shape != (K, 3) or recip.shape != (3, 3):
        raise ValueError('Invalid library reciprocal coordinates.')
    if not all(np.isfinite(a).all() for a in (kfrac, kcart, recip)):
        raise ValueError('Non-finite library reciprocal coordinates.')
    if not np.allclose(kfrac @ recip, kcart, atol=1e-6, rtol=0) or not np.allclose(lattice @ recip.T, 2*np.pi*np.eye(3), atol=1e-6, rtol=0):
        raise ValueError('Library reciprocal coordinates do not use the recorded cell and 2 pi convention.')
    segments = np.asarray([[s['start_index'], s['end_index']] for s in kg['segments']], np.int64)
    breaks = np.asarray(kg['path_break_before'], bool)
    if breaks.shape != (K,):
        raise ValueError('Invalid library path breaks.')
    coverage = np.zeros(K, np.int64); segment_id = np.full(K, -1, np.int64)
    for si, (a, b) in enumerate(segments):
        if not 0 <= a <= b < K or breaks[a+1:b+1].any():
            raise ValueError('Invalid library segment or break.')
        coverage[a:b+1] += 1; segment_id[a:b+1] = si
    if not np.all(coverage == 1):
        raise ValueError('Every library k point must belong to exactly one segment.')
    edges = np.asarray(kg['neighbor_edges'], np.int64).reshape(-1, 2)
    for a, b in edges:
        if not 0 <= a < K or not 0 <= b < K or b != a+1 or segment_id[a] != segment_id[b]:
            raise ValueError('Invalid library k-neighbour edge.')
    cs = st['crystal_system']
    cs_index = CRYSTAL_INDEX.get(cs.get('category'), 0) if cs.get('known_mask', {}).get('category') else 0
    hub, prec, occ, km = pc['hubbard'], pc['precision'], pc['occupations'], pc['known_mask']
    u_by_site = np.zeros(len(species), np.float32)
    for term in hub.get('terms') or []:
        if float(term.get('j_ev') or 0) != 0:
            raise ValueError('Non-zero Hubbard J is unsupported by this model input contract.')
        for index in term['site_indices']:
            if not isinstance(index, int) or not 0 <= index < len(species):
                raise ValueError('Invalid Hubbard site index.')
            u_by_site[index] = float(term.get('u_effective_ev') or 0)
    def kv(value, known):
        return (float(value), 1.) if known and value is not None else (0., 0.)
    numeric = [kv(pc.get('electron_count'), km.get('electron_count')),
        kv(prec.get('scf_energy_tolerance_ev'), km.get('precision', {}).get('scf_energy_tolerance_ev')),
        kv(prec.get('plane_wave_cutoff_ev'), km.get('precision', {}).get('plane_wave_cutoff_ev')),
        kv(occ.get('width_ev'), km.get('occupations', {}).get('width_ev')),
        kv(pc.get('total_charge_e'), km.get('total_charge_e'))]
    if not np.isfinite(numeric).all() or not np.isfinite(u_by_site).all():
        raise ValueError('Non-finite library physical conditions.')
    def tri(value, known):
        return 0 if not known or value is None else 2 if value else 1
    tokens = np.asarray([cs_index,
        tri(hub.get('enabled'), km.get('hubbard', {}).get('enabled')),
        tri(spin.get('noncollinear'), km.get('spin', {}).get('noncollinear')),
        tri(spin.get('spin_orbit'), km.get('spin', {}).get('spin_orbit')),
        {'scalar': 1, 'collinear': 2, 'noncollinear': 3}.get(spin.get('representation'), 0),
        {None: 0, 'smearing': 1, 'fixed': 2, 'tetrahedron': 3}.get(occ.get('mode'), 4),
        {None: 0, 'gaussian': 1, 'fermi': 2, 'mp': 3}.get(occ.get('smearing'), 4),
        tri(pc.get('dispersion_correction') is not None, km.get('dispersion_correction')),
        {'vb': 1, 'fermi': 2}[convention]], np.int64)
    return dict(lattice=lattice.astype(np.float32), frac=frac, species=species,
        kfrac=kfrac.astype(np.float32), kcart=kcart.astype(np.float32), recip=recip.astype(np.float32),
        segments=segments, breaks=breaks, neighbor_edges=edges, u_by_site=u_by_site,
        values=np.asarray([x[0] for x in numeric], np.float32),
        known=np.asarray([x[1] for x in numeric], np.float32), tokens=tokens,
        convention=convention, n_spin=n_spin,
        structure={'lattice': lattice.tolist(), 'pbc': pbc,
            'sites': [{'element': s, 'frac': f} for s, f in zip(species, frac.tolist())]},
        original_kfrac=kfrac, original_kcart=kcart,
        formula=''.join(f'{e}{n}' for e, n in sorted(Counter(species).items())))


def build_record(xin, bi, state):
    """Preserve archived conditions/path, using the production canonical input gauge.

    Canonicalize float64 coordinates before the model's float32 conversion: doing
    this after conversion irreversibly changes relative positions upon a shift.
    Legacy archived feature arrays are not the revised protocol's reference.
    """
    from exp.band3 import features as F
    from exp.band3.data import MaterialRecord
    z = parse_input(xin)
    lattice, frac = z['lattice'].astype(np.float64), z['frac'].astype(np.float64)
    species, frac, site_u, _ = bi.bp_predict.canonical_periodic_geometry(z['species'], frac, z['u_by_site'])
    src, dst, shift, vec = F.periodic_graph(lattice, frac, cutoff=float(state['args']['cutoff']), max_neigh=32)
    descriptor = bi.bp_predict._mace_descriptors(species, frac, lattice, bi.MACE_MODEL)
    from model_assets import open_verified_asset
    with open_verified_asset(bi.MACE_NORM, bi.EXPECTED_MACE_NORM_SHA256) as stream, np.load(stream, allow_pickle=False) as norm:
        mace = ((descriptor - norm['mu']) / norm['sd']).astype(np.float32)
    sg, orders = bi.bp_predict._symmetry(lattice, frac, species, z['kfrac'].astype(np.float64))
    shape = (z['n_spin'], len(z['kfrac']), 12)
    record = MaterialRecord(material_id='query', formula=z['formula'], split='library_input_only',
        lattice=z['lattice'], frac=frac.astype(np.float32), atom_z=F.element_indices(species),
        atom_scalar=F.atom_scalars(species, site_u, lattice, frac),
        edge_src=src, edge_dst=dst, edge_shift=shift.astype(np.float32), edge_vec=vec.astype(np.float32),
        kfrac=z['kfrac'], kcart=z['kcart'], recip=z['recip'], segments=z['segments'],
        neighbor_edges=z['neighbor_edges'], set_values=F.scale_numeric(z['values'], z['known']),
        set_known=z['known'], set_tokens=z['tokens'], n_spin=z['n_spin'], atom_mace=mace,
        sg=sg, k_little=orders, y_eigenvalues_ev=np.zeros(shape, np.float32), y_valid_mask=np.zeros(shape, bool))
    return record, z
