"""Explicit fixed global energy-rank task, independent of path tracking.

Ranks are one based, ordered eigenvalue ranks within each requested channel.
They are NOT raw file column identities and not a per-k Fermi window.
"""
from __future__ import annotations
import copy
import hashlib
import json
import math
from pathlib import Path
import sys
import numpy as np
import torch

EXP = Path(__file__).resolve().parent
if str(EXP / 'vendor') not in sys.path:
    sys.path.insert(0, str(EXP / 'vendor'))
from bandgnn.data import (CHANNEL_CODES, CRYSTAL_CODES, DataValidationError,
    FeatureStats, encode_features, extract_physics, material_group_hash,
    require, spin_condition_from_input, validate_known)

CONTRACT_VERSION = 'fixed_global_rank_6plus6_v1'
FIXED_BAND_CONTRACT = dict(version=CONTRACT_VERSION, selection_rule='fixed_global_energy_rank',
    single_valued=True, fixed_band_set=True, band_count=12, valence_count=6,
    conduction_count=6, index_basis='one_based_energy_rank', ordering='ascending_energy')
REFERENCES = {'fermi_zero': 0, 'shared_vbm_zero': 1}


def decode_record(raw):
    row = json.loads(raw) if isinstance(raw, (str, bytes)) else raw
    require(isinstance(row, dict) and 'input' in row and 'output' in row, 'record needs input/output')
    inp, out = row['input'], row['output']
    return (json.loads(inp) if isinstance(inp, str) else inp,
            json.loads(out) if isinstance(out, str) else out)


def validate_request(inp):
    req = inp.get('band_request', {})
    require(inp.get('target_kind') == req.get('target_kind') == 'fixed_band_spectrum',
            'Requires new fixed_band_spectrum task; historical geometric/Fermi-window data are incompatible')
    contract = req.get('spectral_contract')
    require(isinstance(contract, dict) and contract.keys() == FIXED_BAND_CONTRACT.keys()
            and all(type(contract[key]) is type(expected) and contract[key] == expected
                    for key, expected in FIXED_BAND_CONTRACT.items()),
            'Missing exact typed fixed global-rank spectral_contract')
    require(req.get('selection_rule') == req.get('band_axis_semantics') == 'fixed_global_energy_rank',
            'Only fixed global energy ranks are accepted')
    require(all(type(req.get(name)) is int and req[name] == 6
                for name in ('num_valence_bands', 'num_conduction_bands')), 'Requires integer fixed 6+6 split')
    require(req.get('energy_reference') in REFERENCES, 'Explicit energy reference convention required')
    channels = req.get('requested_channels')
    require(isinstance(channels, list) and 0 < len(channels) <= 2 and len(channels) == len(set(channels))
            and all(c in CHANNEL_CODES for c in channels), 'Explicit semantic requested_channels required')
    ranks = np.asarray(req.get('requested_band_indices'))
    require(ranks.shape == (len(channels), 12) and ranks.dtype.kind in 'iu'
            and (ranks >= 1).all() and (np.diff(ranks, axis=-1) == 1).all(),
            'requested_band_indices must be consecutive integer [S,12], one-based energy ranks')
    # Reuse only the established input-only spin/known-mask parser. Its legacy
    # task names select a reference convention; they never establish metallicity.
    shim = copy.deepcopy(inp)
    reference_kind = 'metal_fermi_window' if req['energy_reference'] == 'fermi_zero' else 'nonmetal_band_edge'
    shim['target_kind'] = reference_kind
    shim['band_request']['target_kind'] = reference_kind
    context = spin_condition_from_input(shim)
    if context['soc_known'] and context['soc_value'] is True:
        require(context['spin_mode_known'] and context['spin_mode'] == 'spinor'
                and channels == ['spinor'], 'Known SOC requires explicit spinor representation and spinor channel')
    context['target_kind'] = 'fixed_band_spectrum'
    context.pop('is_metal')
    return ranks.astype(np.int64), context


def canonical_q(q, pbc):
    coords = np.asarray(q, dtype=float).copy()
    coords[:, pbc] %= 1.0
    coords[:, pbc] = np.where(np.isclose(coords[:, pbc], 1., atol=1e-8, rtol=0), 0., coords[:, pbc])
    return np.round(coords, 8)


def validate_fixed_record(inp, out, energy_tolerance_ev=1e-3):
    ranks, context = validate_request(inp)
    req = inp['band_request']
    require(out.get('target_kind') == 'fixed_band_spectrum', 'Output task is not fixed_band_spectrum')
    require(out.get('selection_rule') == out.get('band_axis_semantics') == 'fixed_global_energy_rank', 'Output selected by incompatible rule')
    require(out.get('index_basis') == 'one_based_energy_rank', 'Raw source columns are not global energy ranks')
    require(np.array_equal(np.asarray(out.get('requested_band_indices')), ranks), 'Output/request ranks differ')
    require(out.get('channel_ids') == req['requested_channels'], 'Output channel order differs from request')
    require(out.get('energy_reference') == req['energy_reference'] and out.get('energy_unit') == 'eV', 'Energy reference/unit mismatch')
    structure, kg = inp['structure'], inp['k_geometry']
    lattice = np.asarray(structure['lattice']['matrix'], dtype=float)
    pbc = np.asarray(structure['lattice']['pbc'])
    require(lattice.shape == (3, 3) and np.isfinite(lattice).all() and abs(np.linalg.det(lattice)) > 1e-8, 'Invalid lattice')
    require(pbc.shape == (3,) and pbc.dtype.kind == 'b', 'PBC requires three booleans')
    sites = structure['sites']
    abc = np.asarray([s['abc'] for s in sites], dtype=float)
    require(len(sites) > 0 and abc.shape == (len(sites), 3) and np.isfinite(abc).all(), 'Invalid fractional sites')
    from ase.data import atomic_numbers
    for site in sites:
        species = site['species']
        require(bool(species) and all(s['element'] in atomic_numbers and isinstance(s['occu'], (int, float))
                and 0 < s['occu'] <= 1 for s in species) and sum(s['occu'] for s in species) <= 1 + 1e-6, 'Invalid species/occupancy')
    q = np.asarray(kg['kpoints_fractional'], dtype=float)
    reciprocal = np.asarray(kg['reciprocal_lattice_inv_angstrom'], dtype=float)
    cart = np.asarray(kg['kpoints_cartesian_inv_angstrom'], dtype=float)
    require(q.ndim == 2 and q.shape[1] == 3 and len(q) > 0 and np.isfinite(q).all(), 'Invalid k points')
    require(reciprocal.shape == (3, 3) and np.isfinite(reciprocal).all() and np.allclose(lattice @ reciprocal.T, 2*math.pi*np.eye(3), atol=2e-5, rtol=2e-5), 'Row lattice requires B=2pi inv(A).T')
    require(cart.shape == q.shape and np.isfinite(cart).all() and np.allclose(q @ reciprocal, cart, atol=2e-5, rtol=2e-5), 'Fractional/Cartesian k mismatch')
    breaks = np.asarray(kg['path_break_before'])
    require(breaks.shape == (len(q),) and breaks.dtype.kind == 'b' and breaks[0], 'Invalid path break mask')
    covered, allowed = set(), set()
    for segment in kg['segments']:
        a, b = segment['start_index'], segment['end_index']
        require(type(a) is int and type(b) is int and 0 <= a <= b < len(q), 'Invalid path segment')
        covered.update(range(a, b+1))
        allowed.update((k, k+1) for k in range(a, b) if not breaks[k+1])
    require(len(covered) == len(q), 'Path segments do not cover all k points')
    edge_data = kg['neighbor_edges']
    require(isinstance(edge_data, list) and all(isinstance(e, list) and len(e) == 2 and all(type(i) is int for i in e) for e in edge_data), 'Invalid path edges')
    edges = np.asarray(edge_data, dtype=np.int64).reshape(-1, 2)
    require(all(tuple(sorted(map(int, pair))) in allowed for pair in edges), 'Path edge crosses a break')
    y = np.asarray(out['eigenvalues_ev'], dtype=float)
    mask = np.asarray(out['label_valid_mask'])
    shape = (len(ranks), len(q), 12)
    require(y.shape == mask.shape == shape and mask.dtype.kind == 'b', 'Labels/masks require [S,K,12]')
    require(mask.any() and np.isfinite(y[mask]).all(), 'No finite valid labels')
    for spin in range(len(ranks)):
        for point in range(len(q)):
            require(np.all(np.diff(y[spin, point, mask[spin, point]]) >= -1e-7), 'Fixed-rank labels must be ascending; trajectory labels cannot be silently sorted')
    groups, max_duplicate = {}, 0.
    for point, coord in enumerate(canonical_q(q, pbc)):
        key = tuple(coord)
        for previous in groups.get(key, []):
            valid = mask[:, previous] & mask[:, point]
            if valid.any():
                error = float(np.abs(y[:, previous] - y[:, point])[valid].max())
                max_duplicate = max(max_duplicate, error)
                require(error <= energy_tolerance_ev, 'Repeated physical k has conflicting target spectra')
        groups.setdefault(key, []).append(point)
    evidence = 'declared_global_ranks_not_raw_verified'
    full = out.get('full_spectrum_evidence')
    if full is not None:
        raw = np.asarray(full['eigenvalues_ev'], dtype=float)
        require(raw.ndim == 3 and raw.shape[:2] == shape[:2] and raw.shape[2] >= int(ranks.max())
                and np.isfinite(raw).all(), 'Invalid full spectrum evidence')
        require(full.get('energy_reference') == req['energy_reference'] and full.get('channel_ids') == req['requested_channels'], 'Full spectrum reference/channels mismatch')
        replay = np.take_along_axis(np.sort(raw, axis=-1, kind='stable'), np.broadcast_to(ranks[:, None]-1, shape), axis=-1)
        require(np.max(np.abs(replay-y)[mask]) <= energy_tolerance_ev, 'Full-spectrum rank replay differs from labels')
        evidence = 'full_spectrum_rank_replay_verified'
    crystal = structure['crystal_system']
    validate_known({k: crystal[k] for k in ('category', 'code')}, crystal['known_mask'], 'crystal_system')
    if crystal['category'] is not None:
        require(crystal['category'] in CRYSTAL_CODES, 'Unknown crystal system')
    return dict(ranks=ranks, context=context, lattice=lattice, reciprocal=reciprocal, pbc=pbc,
        abc=abc, k_frac=q, k_cart=cart, k_edges=edges.T, y=np.where(mask, y, 0.), label_mask=mask,
        evidence=evidence, repeated_groups=sum(len(v)>1 for v in groups.values()), max_duplicate_error_ev=max_duplicate)


def make_fixed_sample(inp, out, schema, cutoff=5., validated=None):
    from ase import Atoms
    from ase.data import atomic_numbers
    from ase.neighborlist import neighbor_list
    from schema_v2 import validate_input_types
    validate_input_types(inp, schema)
    data = validated if validated is not None else validate_fixed_record(inp, out)
    sites, context = inp['structure']['sites'], data['context']
    z = np.zeros((len(sites), 119), dtype=np.float32)
    for i, site in enumerate(sites):
        for species in site['species']:
            z[i, atomic_numbers[species['element']]] += species['occu']
    atoms = Atoms(numbers=z.argmax(-1), scaled_positions=data['abc'], cell=data['lattice'], pbc=data['pbc'])
    i, j, shifts, vec, dist = neighbor_list('ijSDd', atoms, cutoff, self_interaction=False)
    g, nodes = extract_physics(inp)
    crystal = inp['structure']['crystal_system']
    category = crystal.get('category')
    code = CRYSTAL_CODES[category] if category is not None else (crystal['code']+1 if crystal.get('code') is not None else 0)
    sample = dict(z=torch.from_numpy(z), node_physics=torch.from_numpy(np.stack([encode_features(n, schema['node']) for n in nodes])),
        physics=torch.from_numpy(encode_features(g, schema['global'])), crystal_system=torch.tensor(code),
        edge_index=torch.tensor(np.stack([i, j]), dtype=torch.long), edge_shifts=torch.tensor(shifts, dtype=torch.long),
        edge_vec=torch.tensor(vec, dtype=torch.float32), edge_dist=torch.tensor(dist, dtype=torch.float32),
        channels=torch.tensor(context['channels'], dtype=torch.long), q_spin=torch.tensor(context['q_spin']),
        channel_ids=context['channel_ids'], band_ids=[f'fixed_rank_slot_{n}' for n in range(1, 13)],
        spectral_contract=dict(FIXED_BAND_CONTRACT), requested_band_indices=torch.tensor(data['ranks'], dtype=torch.long),
        reference_request=torch.tensor(REFERENCES[inp['band_request']['energy_reference']]),
        label_mask=torch.tensor(data['label_mask']), pbc=torch.tensor(data['pbc']),
        path_break_before=torch.tensor(inp['k_geometry']['path_break_before']), k_edges=torch.tensor(data['k_edges'], dtype=torch.long),
        is_metal=out.get('evaluation', {}).get('is_metal'), evaluation=copy.deepcopy(out.get('evaluation', {})),
        metadata=dict(target_kind='fixed_band_spectrum', selection_rule='fixed_global_energy_rank', band_axis_semantics='fixed_global_energy_rank',
            energy_reference=inp['band_request']['energy_reference'], spin_mode=context['spin_mode'], soc_group=context['soc_group'],
            soc_known=context['soc_known'], soc_value=context['soc_value'], rank_evidence=data['evidence']))
    for key in ('lattice', 'reciprocal', 'k_frac', 'k_cart', 'y'):
        sample[key] = torch.tensor(data[key], dtype=torch.float32)
    sample['frac'] = torch.tensor(data['abc'], dtype=torch.float32)
    sample['input_k_mask'] = torch.ones(len(data['k_frac']), dtype=torch.bool)
    sample['input_channel_mask'] = torch.ones(len(data['ranks']), dtype=torch.bool)
    sample['input_valid_mask'] = torch.ones(data['y'].shape[:2], dtype=torch.bool)
    return sample


def encode_fixed_input(inp, schema, cutoff=5.):
    """Encode a caller request without any labels, DFT reference value or gap."""
    from data import safe_model_input
    ranks, context = validate_request(inp)
    if not isinstance(schema, dict):
        schema = json.loads(Path(schema).read_text(encoding='utf-8'))
    shape = (len(ranks), len(inp['k_geometry']['kpoints_fractional']), 12)
    placeholder = dict(target_kind='fixed_band_spectrum', selection_rule='fixed_global_energy_rank',
        band_axis_semantics='fixed_global_energy_rank', index_basis='one_based_energy_rank',
        requested_band_indices=ranks.tolist(), channel_ids=context['channel_ids'],
        energy_reference=inp['band_request']['energy_reference'], energy_unit='eV',
        eigenvalues_ev=np.zeros(shape).tolist(), label_valid_mask=np.ones(shape, dtype=bool).tolist())
    return safe_model_input(make_fixed_sample(inp, placeholder, schema, cutoff))


def physical_request_key(inp):
    """Conservative exact-coordinate context key; does not merge changed bases."""
    value = {k: inp[k] for k in ('structure', 'physical_conditions', 'band_request')}
    # The request is independent of path ordering, density, and endpoints.
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
