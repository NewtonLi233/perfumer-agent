"""Bridge explicit or automatically resolved requests to the frozen v2 contract."""
from copy import deepcopy
from pathlib import Path
import sys
import numpy as np

INPUT_FIELDS = {'schema_version', 'target_kind', 'structure', 'physical_conditions', 'k_geometry', 'band_request'}
REFERENCES = {'vb': 'shared_vbm_zero', 'fermi': 'fermi_zero'}


def ordered_structure(request):
    st = request['structure']
    sites = []
    for site in st['sites']:
        species = site['species']
        if (len(species) != 1 or type(species[0].get('occu')) not in (int, float) or species[0]['occu'] != 1):
            raise ValueError('Perfumer requires fully occupied ordered sites; partial occupancy was not simplified.')
        sites.append({'element': species[0]['element'], 'frac': site['abc']})
    return {'lattice': st['lattice']['matrix'], 'pbc': st['lattice']['pbc'], 'sites': sites}


def fixed_request(ranks, convention, n_spin):
    v2 = str(Path(__file__).resolve().parents[3] / 'band_package/v2')
    if v2 not in sys.path:
        sys.path.insert(0, v2)
    from fixed_band_contract import FIXED_BAND_CONTRACT
    if ranks is None:
        raise ValueError('A resolved band request needs 12 consecutive positive global ranks per channel.')
    if convention not in REFERENCES:
        raise ValueError('BAND_INPUT_REQUIRED: explicitly choose convention="vb" (E-VBM) or "fermi" (E-EF). '
                         'The convention does not determine metallicity or occupations.')
    if type(n_spin) is not int or n_spin not in (1, 2):
        raise ValueError('n_spin must be integer 1 (scalar) or 2 (up/down). SOC is not supported.')
    if (not isinstance(ranks, list) or len(ranks) != n_spin or
            any(not isinstance(row, list) or len(row) != 12 or
                any(type(v) is not int or v < 1 for v in row) or
                any(b != a + 1 for a, b in zip(row, row[1:])) for row in ranks)):
        raise ValueError('requested_band_indices must be consecutive positive integer [n_spin,12], one-based global ranks.')
    return dict(target_kind='fixed_band_spectrum', spectral_contract=dict(FIXED_BAND_CONTRACT),
                selection_rule='fixed_global_energy_rank', band_axis_semantics='fixed_global_energy_rank',
                num_valence_bands=6, num_conduction_bands=6, energy_reference=REFERENCES[convention],
                requested_channels=['scalar'] if n_spin == 1 else ['up', 'down'], requested_band_indices=deepcopy(ranks))


def build_request(structure, kpoints, breaks, labels, *, convention, requested_band_indices,
                  n_spin=None, physical_conditions=None, archived=None):
    """Unknown physical values remain unknown; only explicit inputs are encoded."""
    if convention is None or requested_band_indices is None:
        from band_autoselect import initial_request
        q = archived['k_geometry']['kpoints_fractional'] if archived is not None else kpoints
        convention, requested_band_indices, n_spin, _ = initial_request(structure, q,
            convention=convention, requested_band_indices=requested_band_indices, n_spin=n_spin,
            physical_conditions=physical_conditions, archived=archived)
    if archived is not None:
        if not isinstance(archived, dict) or set(archived) != INPUT_FIELDS:
            raise ValueError('Band input must contain only the six input contract fields, without targets or instructions.')
        request = deepcopy(archived)
        original = request['band_request']
        if request['schema_version'] == 'perfumer-fixedbands-input-v1':
            from fixed_band_contract import validate_request
            validate_request(request)
        elif (request['schema_version'] != 'perfumer-band-v4-model-input-v2' or
              request['target_kind'] not in ('nonmetal_band_edge', 'metal_fermi_window') or
              original.get('band_axis_semantics') != 'energy_rank_at_each_k'):
            raise ValueError('Unsupported archived task; only explicit v2 inputs or the documented legacy input migration are accepted.')
        stored_convention = next((k for k, v in REFERENCES.items() if v == original.get('energy_reference')), None)
        if convention is not None and convention != stored_convention:
            raise ValueError('Requested convention differs from the archived input. Choose library_mode=off for custom conditions.')
        convention = stored_convention
        spin = request['physical_conditions'].get('spin', {}).get('representation')
        stored_spin = {'scalar': 1, 'collinear': 2}.get(spin)
        if stored_spin is None:
            raise ValueError('The archived input requires unsupported or unknown spin representation; supply an explicit scalar/collinear request.')
        if n_spin is not None and n_spin != stored_spin:
            raise ValueError('Requested spin channels differ from the archived input.')
        n_spin = stored_spin
        existing = original.get('requested_band_indices') if original.get('band_axis_semantics') == 'fixed_global_energy_rank' else None
        if existing is not None and requested_band_indices is not None and existing != requested_band_indices:
            raise ValueError('Requested band ranks differ from the archived fixed-rank input.')
        requested_band_indices = existing if existing is not None else requested_band_indices
        if physical_conditions is not None and physical_conditions != request['physical_conditions']:
            raise ValueError('Custom physical conditions cannot silently replace an archived input; use library_mode=off.')
        request['band_request'] = fixed_request(requested_band_indices, convention, n_spin)
        request['schema_version'] = 'perfumer-fixedbands-input-v1'
        request['target_kind'] = 'fixed_band_spectrum'
    else:
        n_spin = 1 if n_spin is None else n_spin
        br = fixed_request(requested_band_indices, convention, n_spin)
        q = np.asarray(kpoints, dtype=float)
        lattice = np.asarray(structure['lattice'], dtype=float)
        reciprocal = 2 * np.pi * np.linalg.inv(lattice).T
        starts = sorted({0, *breaks})
        segments = [{'start_index': a, 'end_index': b - 1} for a, b in zip(starts, starts[1:] + [len(q)])]
        edges = [[k, k + 1] for s in segments for k in range(s['start_index'], s['end_index'])]
        pc = deepcopy(physical_conditions) if physical_conditions is not None else {
            'spin': {'representation': 'scalar' if n_spin == 1 else 'collinear', 'spin_orbit': False, 'noncollinear': False},
            'known_mask': {'spin': {'representation': True, 'spin_orbit': True, 'noncollinear': True}}}
        request = dict(schema_version='perfumer-fixedbands-input-v1', target_kind='fixed_band_spectrum',
            structure={'lattice': {'matrix': lattice.tolist(), 'pbc': structure.get('pbc', [True, True, True])},
                'sites': [{'abc': s['frac'], 'species': [{'element': s['element'], 'occu': 1.0}]} for s in structure['sites']],
                'crystal_system': {'category': None, 'code': None, 'encoding_version': 'crystal-system-v1',
                                   'known_mask': {'category': False, 'code': False}}},
            physical_conditions=pc, band_request=br,
            k_geometry={'kpoints_fractional': q.tolist(), 'reciprocal_lattice_inv_angstrom': reciprocal.tolist(),
                'kpoints_cartesian_inv_angstrom': (q @ reciprocal).tolist(), 'path_break_before': [k in starts for k in range(len(q))],
                'segments': segments, 'neighbor_edges': edges,
                'labels': [{'index': i, 'label': name} for name, indices in labels.items() for i in indices]})
    spin = request['physical_conditions'].get('spin', {})
    if spin.get('spin_orbit') is True or spin.get('noncollinear') is True or spin.get('representation') not in ('scalar', 'collinear'):
        raise ValueError('This release supports explicit scalar or collinear inputs without SOC; unsupported physics was not simplified.')
    return request
