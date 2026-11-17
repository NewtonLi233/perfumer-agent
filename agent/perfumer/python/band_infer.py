"""Verified Perfumer-band model inference with explicit fixed global ranks.

Model/encoder/schema are byte-identical to the checkpoint's training snapshot.
No MACE descriptors, numerical DFT reference, label-derived ranks or old model
weights are used by this implementation. The request format is the fixed-rank
v2 input; the network is the release-3 time-reversal-symmetric Hermitian model.
"""
from __future__ import annotations
import hashlib
import json
import os
import sys
from pathlib import Path
import numpy as np
import torch

ROOT = Path(__file__).resolve().parents[3]
V2 = ROOT / 'band_package' / 'v2'
sys.path.insert(0, str(V2))
from model import PeriodicNQSBandModel
from fixed_band_contract import encode_fixed_input, CONTRACT_VERSION
from band_identity import release_identity, SCHEMA_SHA256
from model_assets import verified_asset, torch_load_asset
from band_input_v2 import build_request, ordered_structure
from resource_budget import check_cancelled, budget_bytes, GIB, count_neighbors, geometry_plan
from band_analysis import analyse_bands
from band_autoselect import (initial_request, update_window_metadata, pilot_step, boundary_separation,
                             require_six_occupied, MAX_PILOT_PASSES, ZERO_TOLERANCE_EV)
from copy import deepcopy
from structures import fingerprint, path_periodicity, chemical_formula
from kpath_request import auto_kpath_labelled, explicit_path, label_points, resolve_kpath, special_points

CKPT = Path(os.environ.get('PERFUMER_BAND_CHECKPOINT', ROOT / 'models' / 'Perfumer-band-model.pt')).resolve()
MODEL_RELEASE = release_identity()
EXPECTED_CHECKPOINT_SHA256 = MODEL_RELEASE['checkpoint_sha256']
MODEL_VERSION = MODEL_RELEASE['label']
FEATURE_VERSION = 'perfumer-band-fixed-rank-v3-frozen-features'
# Architecture of the bundled release, for the memory estimate made before the weights are loaded:
# network width, and the solved matrix (12 requested bands with 2 buffer bands on each side).
HIDDEN, MATRIX = 640, 16
_MODEL_CACHE = _MODEL_CACHE_KEY = None


def sha256_file(path):
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def load_model(device='cpu'):
    global _MODEL_CACHE, _MODEL_CACHE_KEY
    checkpoint = verified_asset(CKPT, EXPECTED_CHECKPOINT_SHA256, 'Perfumer-band model')
    manifest = json.loads((V2 / 'SOURCE-MANIFEST.json').read_text(encoding='utf-8'))
    hashes = {name: sha256_file(V2 / name) for name in manifest['source_files']}
    if hashes != manifest['source_files'] or sha256_file(V2 / 'feature_schema.json') != SCHEMA_SHA256:
        raise ValueError('Band model source or frozen feature schema integrity check failed')
    key = (checkpoint['path'], checkpoint['sha256'], str(device), tuple(hashes.items()))
    if _MODEL_CACHE is not None and _MODEL_CACHE_KEY == key:
        return _MODEL_CACHE
    # An inference checkpoint holds tensors and plain values only. A complete training
    # checkpoint also has NumPy RNG records, which need these extra safe types. Never unpickle
    # arbitrary checkpoint classes or turn weights_only off; optimizer/RNG state is discarded.
    from numpy._core.multiarray import _reconstruct
    with torch.serialization.safe_globals([_reconstruct, np.ndarray, np.dtype, np.dtypes.UInt32DType]):
        state = torch_load_asset(CKPT, EXPECTED_CHECKPOINT_SHA256, map_location='cpu', weights_only=True)
    config = state['config']
    if config.get('task') != CONTRACT_VERSION or config['model'].get('head_type') != 'hermitian_joint':
        raise ValueError('Checkpoint does not implement the fixed-rank Hermitian architecture')
    if config['model'].get('hidden_dim') != HIDDEN or 12 + 2 * config['model'].get('hermitian_buffer_bands', 0) != MATRIX:
        raise ValueError('Checkpoint architecture differs from the one this application plans memory for')
    if state['fingerprints']['data'].get('feature_schema.json') != SCHEMA_SHA256:
        raise ValueError('Checkpoint was trained against a different feature schema')
    if any(state['fingerprints']['source'].get(name) != digest for name, digest in hashes.items()):
        raise ValueError('Checkpoint training code does not match the bundled architecture/feature encoder')
    model = PeriodicNQSBandModel(**config['model']).float()
    model.load_state_dict(state['model_state'], strict=True)
    if any(not torch.isfinite(t).all() for t in model.state_dict().values()):
        raise ValueError('Band checkpoint contains non-finite model tensors')
    model = model.to(device).eval()
    training_step, export = state['training_state']['successful_updates'], state.get('export')
    training_checkpoint = None if not isinstance(export, dict) else {
        key: export.get(key) for key in ('source_checkpoint_sha256', 'source_checkpoint_bytes', 'model_state_sha256')}
    # The loaded tensors were copied into the model; release them before inference allocates.
    del state
    schema = json.loads((V2 / 'feature_schema.json').read_text(encoding='utf-8'))
    metadata = {'model_config': dict(config['model']), 'provenance': {
        'model_version': MODEL_VERSION, 'model_release_version': MODEL_RELEASE['version'],
        'model_compatibility': MODEL_RELEASE['compatibility'], 'checkpoint': checkpoint,
        'weight_branch': 'model_state', 'strict_load': True, 'dtype': 'float32',
        'architecture': {**config['model'], 'parameter_count': sum(p.numel() for p in model.parameters())},
        'feature_version': FEATURE_VERSION, 'feature_schema_sha256': SCHEMA_SHA256,
        'feature_sources_sha256': hashes, 'training_step': training_step,
        'training_experiment': config.get('experiment'), 'training_checkpoint': training_checkpoint,
        'energy_scale_ev': float(model.energy_scale_ev), 'inference_device': str(device),
        'torch_version': str(torch.__version__), 'descriptor_model': None,
        'output_semantics': 'fixed_global_energy_rank', 'posthoc_energy_shift_ev': 0.0}}
    _MODEL_CACHE_KEY, _MODEL_CACHE = key, (model, schema, metadata)
    return _MODEL_CACHE


def plan_band_v2(structure, n_kpoints):
    if type(n_kpoints) is not int or not 1 <= n_kpoints <= 10000:
        raise ValueError('RESOURCE_BUDGET: band path must contain 1..10000 points.')
    lattice, frac = structure['lattice'], [s['frac'] for s in structure['sites']]
    geometry_plan(lattice, frac, cutoff=5.)
    # Full periodic graph upper-bounds partially periodic graphs. No degree cap
    # or atom deletion changes the training neighborhood to fit a budget.
    edges = count_neighbors(lattice, frac, cutoff=5.)
    n, budget = len(frac), budget_bytes()
    # Measured with four threads: Python, torch and the loaded model commit 0.83 GiB for three atoms, and a
    # 432-atom cell with 12,096 edges and 300 k points reaches 0.91 GiB. The graph and query terms are upper bounds.
    base = GIB + edges * HIDDEN * 4 * 12 + n * n * 4 * 12 + n * HIDDEN * 4 * 24
    per_row = HIDDEN * 4 * 32 + n * 4 * 8 + MATRIX * MATRIX * 16 * 16
    # One decoder row per k point, sign of k (time reversal) and spin channel. Up to 1024 rows
    # are decoded together, as in training.
    chunk = min(1024, n_kpoints * 4, max(0, (budget - base) // per_row))
    if chunk < 1:
        raise ValueError(f'RESOURCE_BUDGET: a band prediction for this cell ({n} atoms, {edges} neighbour pairs) needs about '
                         f'{(base + per_row) / GIB:.2f} GB of memory; {budget / GIB:.2f} GB is available to the calculation. '
                         'Close other applications or use a smaller cell.')
    return {'schema_version': 'perfumer-band-v2-resource-budget-v2', 'atom_count': n, 'kpoint_count': n_kpoints,
        'neighbor_edge_upper_bound': edges, 'band_degree_cap': None, 'query_chunk': int(chunk),
        'budget_bytes': budget, 'estimated_peak_bytes': int(base + per_row * chunk),
        'policy': 'full 5 Angstrom graph; bounded queries; no truncation of atoms, band ranks or k points'}


def prepare_band_input(structure, convention=None, n_kpoints=60, kpath_frac=None, n_spin=None,
                  device='cpu', smooth=False, library_input=None, requested_band_indices=None,
                  physical_conditions=None, model_input=None, selection_context=None, path_annotation=None,
                  kpath=None):
    if model_input is not None and library_input is not None:
        raise ValueError('Choose one explicit model input source.')
    if kpath is not None and kpath_frac is not None:
        raise ValueError('KPATH: give the path as kpath (text) or as kpath_frac (coordinates), not both.')
    archived = model_input if model_input is not None else library_input
    if archived is None:
        archived = structure.get('band_model_input')
    labels, breaks, axis, user_path = {}, [], None, None
    if archived is not None:
        archived_structure = ordered_structure(archived)
        if fingerprint(archived_structure) != fingerprint(structure):
            raise ValueError('Band request geometry differs from the selected structure; stale inputs were not substituted.')
        q = np.asarray(archived['k_geometry']['kpoints_fractional'], dtype=float)
        if kpath is not None:
            raise ValueError('KPATH: this input is a complete stored band request with its own k path. '
                             'Pass the plain structure file (or library_mode=off) to predict along another path.')
        if kpath_frac is not None and not np.array_equal(q, np.asarray(kpath_frac)):
            raise ValueError('Explicit path differs from the complete archived input path.')
    elif kpath is not None:
        q, labels, breaks, vertices = resolve_kpath(structure, kpath, n_kpoints)
        user_path = {'text': kpath, 'vertices': vertices}
    elif kpath_frac is None:
        q, labels, axis, breaks = auto_path(structure, n_kpoints)
    elif path_annotation is not None:
        # A path generated by this module for another cell of the same lattice type (candidate screening).
        q = np.asarray(kpath_frac, dtype=float)
        labels, breaks = {name: list(indices) for name, indices in path_annotation[0].items()}, list(path_annotation[1])
    else:
        q, labels, breaks = explicit_path(structure, kpath_frac, n_kpoints)
    if q.ndim != 2 or q.shape[1:] != (3,) or not len(q) or not np.isfinite(q).all():
        raise ValueError('kpath_frac must have finite shape [K,3].')
    convention, requested_band_indices, n_spin, resolution = initial_request(structure, q,
        convention=convention, requested_band_indices=requested_band_indices, n_spin=n_spin,
        physical_conditions=physical_conditions, archived=archived, selection_context=selection_context)
    # After input validation, so malformed conditions report their own error.
    require_six_occupied(structure, archived.get('physical_conditions') if archived is not None else physical_conditions)
    request = build_request(structure, q, breaks, labels, convention=convention,
        requested_band_indices=requested_band_indices, n_spin=n_spin, physical_conditions=physical_conditions, archived=archived,
        resolution=resolution)
    if archived is not None:
        resolution['target_protocol']={'version':'training-compatible-target-v1','kind':'explicit_archive',
            'source':'complete_input_request','estimated':False,'defaulted_fields':[],
            'known_mask_meaning':'specified_model_target_not_measurement','complete_request_preserved':True}
    if user_path is not None:
        resolution['user_kpath'] = user_path
    structure = ordered_structure(request)
    plan = plan_band_v2(structure, len(q))
    return request, structure, q, plan, resolution


def validate_band_input(structure, **kwargs):
    request, structure, q, plan, resolution = prepare_band_input(structure, **kwargs)
    if sha256_file(V2 / 'feature_schema.json') != SCHEMA_SHA256:
        raise ValueError('Frozen feature schema integrity check failed')
    schema = json.loads((V2 / 'feature_schema.json').read_text(encoding='utf-8'))
    sample = encode_supported_input(request, schema)
    # Same validation consumed by the actual Hermitian forward pass.
    if bool((sample['k_frac'][:, ~sample['pbc']] != 0).any()):
        raise ValueError('Hermitian spectrum requires zero query coordinates on nonperiodic axes.')
    return {'validated': True, 'model': MODEL_VERSION, 'model_release_version': MODEL_RELEASE['version'],
        'structure_fingerprint': fingerprint(structure), 'band_request': request['band_request'],
        'input_conditions': request['physical_conditions'], 'kpoint_count': len(q), 'resource_usage_plan': plan,
        'model_input': request,
        'band_request_resolution': resolution,
        'model_loaded': False, 'inference_performed': False}


def encode_supported_input(request, schema):
    """Reject unsupported known fields outside the immutable training encoder."""
    sample = encode_fixed_input(request, schema, cutoff=5.)
    unsupported = []
    from schema_v2 import validate_input_types
    global_leaves,node_leaves=validate_input_types(request,schema)
    for group,rows in (('global',[global_leaves]),('node',node_leaves)):
        for field in schema[group]['fields']:
            if field['kind']=='categorical':
                for leaves in rows:
                    value,known=leaves.get(field['name'],(None,False))
                    if known and value not in field['vocabulary']:
                        unsupported.append(group+':'+field['name']+'='+str(value))
    for group, tensor_name in (('global', 'physics'), ('node', 'node_physics')):
        tensor = sample[tensor_name]
        for field in schema[group]['fields']:
            if field['kind'] == 'unknown' or field['count'] == 0:
                values = tensor[..., field['offset']:field['offset'] + field['width']]
                # Even known numeric zero has a nonzero known-mask feature.
                if bool(torch.count_nonzero(values)):
                    unsupported.append(group + ':' + field['name'])
    if unsupported:
        raise ValueError('Unsupported physical conditions: the frozen model did not observe known values for '
                         + ', '.join(unsupported) + ' during training. Keep these source facts in provenance; do not encode them as model conditions.')
    if bool((sample['k_frac'][:, ~sample['pbc']] != 0).any()):
        raise ValueError('Hermitian spectrum requires zero query coordinates on nonperiodic axes.')
    return sample


def predict_bands(structure, convention=None, n_kpoints=60, kpath_frac=None, n_spin=None,
                  device='cpu', smooth=False, library_input=None, requested_band_indices=None,
                  physical_conditions=None, model_input=None, selection_context=None, path_annotation=None,
                  kpath=None):
    archived = model_input if model_input is not None else library_input
    if archived is None:
        archived = structure.get('band_model_input')
    request, structure, q, plan, resolution = prepare_band_input(structure, convention=convention,
        n_kpoints=n_kpoints, kpath_frac=kpath_frac, n_spin=n_spin, device=device, smooth=smooth,
        library_input=library_input, requested_band_indices=requested_band_indices,
        physical_conditions=physical_conditions, model_input=model_input, selection_context=selection_context,
        path_annotation=path_annotation, kpath=kpath)
    check_cancelled()
    # Same guard as input preflight, before loading a potentially large model.
    if sha256_file(V2 / 'feature_schema.json') != SCHEMA_SHA256:
        raise ValueError('Frozen feature schema integrity check failed')
    encode_supported_input(request, json.loads((V2 / 'feature_schema.json').read_text(encoding='utf-8')))
    model, schema, state = load_model(device)
    model.k_chunk_size = plan['query_chunk']
    model.hermitian.k_chunk_size = plan['query_chunk']
    def forward(current):
        check_cancelled()
        sample = encode_supported_input(current, schema)
        sample = {k: v.to(device) if isinstance(v, torch.Tensor) else v for k, v in sample.items()}
        with torch.inference_mode():
            value = model.forward_spectrum(sample).cpu().numpy()
        check_cancelled()
        expected = (len(current['band_request']['requested_channels']), len(q), 12)
        if value.shape != expected or not np.isfinite(value).all() or (np.diff(value, axis=-1) < -1e-6).any():
            raise ValueError('Hermitian model returned invalid, non-finite or unordered spectra.')
        resolution['inference_pass_count'] += 1
        return value
    if resolution['pilot']['required']:
        if request['band_request']['energy_reference'] == 'shared_vbm_zero':
            pred = forward(request)
            gap = boundary_separation(pred, request['band_request']['requested_band_indices'], resolution)
            resolution['pilot']['estimated_boundary_separation_ev'] = gap
            if resolution['clipped_low_rank_window']:
                resolution['resolution_status'] = 'estimated_uncertain'
                resolution['pilot']['reference_reason'] = 'Fewer than six occupied bands; the lowest twelve bands are used.'
            elif gap is None or gap <= ZERO_TOLERANCE_EV:
                request['band_request']['energy_reference'] = 'fermi_zero'
                resolution['reference_source'] = 'constraint_and_model_overlap_estimate'
                resolution['pilot']['reference_reason'] = 'Valence and conduction bands meet or overlap; the Fermi level is the energy zero.'
            else:
                resolution['resolution_status'] = 'estimated'
                resolution['pilot']['reference_reason'] = 'Valence and conduction bands are separated; the valence band maximum is the energy zero.'
        if request['band_request']['energy_reference'] == 'fermi_zero':
            seen, candidates = set(), []
            for _ in range(MAX_PILOT_PASSES):
                ranks = request['band_request']['requested_band_indices']
                key = tuple(tuple(row) for row in ranks)
                seen.add(key)
                pred = forward(request)
                anchors, next_ranks, bracketed = pilot_step(pred, ranks, resolution)
                score = (int(not bracketed), sum(abs(n - row[5]) for n, row in zip(anchors, ranks)))
                candidates.append((score, deepcopy(request), pred, anchors))
                if (not resolution['pilot']['can_change_ranks'] or next_ranks == ranks
                        or tuple(tuple(row) for row in next_ranks) in seen):
                    break
                request['band_request']['requested_band_indices'] = next_ranks
            chosen_score, request, pred, anchors = min(candidates, key=lambda item: item[0])
            resolution['pilot']['selected_reference_bracketed'] = not bool(chosen_score[0])
            resolution['pilot']['selected_anchor_centered'] = chosen_score[1] == 0
            nominal = resolution['electron_count']['value']
            agrees = nominal is not None and all(abs(n - nominal / 2) < 1e-6 for n in anchors)
            resolution['pilot']['anchor_agrees_with_electron_boundary'] = agrees
            resolution['pilot']['selected_model_anchor_per_channel'] = anchors
            resolution['resolution_status'] = 'estimated' if not chosen_score[0] and agrees else 'estimated_uncertain'
            if resolution['pilot']['can_change_ranks']:
                nominal_counts = resolution['electron_boundary_per_channel']
                resolution['boundary_per_channel'] = [n if n < 6 else row[5] for n, row in
                    zip(nominal_counts, request['band_request']['requested_band_indices'])]
                resolution['rank_source'] = 'constrained_model_fermi_anchor_estimate'
        resolution['estimated'] = True
    else:
        pred = forward(request)
    resolution['provisional'] = False
    update_window_metadata(resolution, request['band_request']['requested_band_indices'])
    br, kg = request['band_request'], request['k_geometry']
    n_spin = len(br['requested_channels'])
    convention = 'vb' if br['energy_reference'] == 'shared_vbm_zero' else 'fermi'
    if pred.shape != (n_spin, len(q), 12) or not np.isfinite(pred).all() or (np.diff(pred, axis=-1) < -1e-6).any():
        raise ValueError('Hermitian model returned invalid, non-finite or unordered spectra.')
    mask = np.asarray(kg['path_break_before'], dtype=bool)
    steps = np.linalg.norm(np.diff(np.asarray(kg['kpoints_cartesian_inv_angstrom']), axis=0), axis=1)
    steps[mask[1:]] = 0
    axis = np.r_[0., np.cumsum(steps)].tolist()
    labels = {}
    for label in kg.get('labels', []):
        labels.setdefault(label['label'], []).append(label['index'])
    if not labels:
        # A stored path without names: name the points that are high-symmetry points of this cell.
        labels = label_points(structure, q)
    analysis = analyse_bands(pred, convention, fixed_ranks=br['requested_band_indices'],
        kpath={'labels': labels, 'x': axis, 'breaks': np.flatnonzero(mask)[1:].tolist(), 'kpoints': q.tolist()})
    from ase import Atoms
    structure['formula'] = Atoms([s['element'] for s in structure['sites']]).get_chemical_formula()
    structure['reduced_formula'] = chemical_formula([s['element'] for s in structure['sites']])
    return {'model_version': MODEL_VERSION, 'model_provenance': {**state['provenance'], 'query_chunk': plan['query_chunk']},
        'structure_fingerprint': fingerprint(structure), 'input_structure': structure,
        'band_axis_semantics': 'fixed_global_energy_rank', 'intended_band_axis_semantics': 'fixed_global_energy_rank',
        'requested_band_indices': br['requested_band_indices'], 'spectral_contract': br['spectral_contract'],
        'energy_reference': br['energy_reference'], 'channel_ids': br['requested_channels'],
        'band_request_resolution': resolution,
        'band_ids': ['rank_' + str(i) for i in br['requested_band_indices'][0]],
        'resource_usage_plan': plan, 'convention': convention, 'n_spin': n_spin,
        'kpoints_frac': q.tolist(), 'kpath_x': axis, 'kpath_x_unit': '1/Angstrom',
        'segment_breaks': np.flatnonzero(mask)[1:].tolist(), 'highsym_labels': labels,
        'eigenvalues_ev': pred.tolist(), 'analysis': analysis,
        **({'analysis_by_spin': analysis['spin_channels']} if n_spin == 2 else {}),
        'analysis_source': 'model output at the sampled k points',
        'smoothed': False, 'display_smoothing': {'requested': bool(smooth), 'applied': False, 'method': 'none',
            'sample_values_unchanged': True, 'max_change_ev': 0.0, 'requested_renderer': 'frontend_interpolation'},
        **({'raw_eigenvalues_ev': pred.tolist()} if smooth else {}),
        'calculation_parameters': {'convention': convention, 'n_spin': n_spin,
            'n_kpoints_requested': n_kpoints if archived is None else None, 'n_kpoints_actual': len(q),
            'kpath_source': 'archived input path' if archived is not None else 'path given by the user' if kpath is not None
                else 'ASE automatic' if kpath_frac is None
                else 'explicit fractional k-points' if path_annotation is not None or len(q) == len(kpath_frac)
                else 'explicit path vertices, sampled along the straight segments between them',
            **({'kpath_text': kpath, 'kpath_vertices': resolution['user_kpath']['vertices']} if kpath is not None else {}),
            'kpath_periodic_directions': path_periodicity(structure),
            'condition_protocol': 'fixed_global_rank_6plus6_v1', 'cutoff_A': 5.0,
            'physical_conditions': request['physical_conditions'], 'explicit_SOC': False,
            'spin_treatment': 'scalar or collinear, without spin-orbit coupling'},
        'model_input': request,
        **({'library_model_input': request} if library_input is not None else {})}


def auto_path(structure, npoints=60):
    """Standard path of the directions that have dispersion: in-plane only for a slab with vacuum."""
    periodic = path_periodicity(structure)
    if not any(periodic):
        return np.zeros((1, 3)), {'G': [0]}, [0.], []
    return auto_kpath_labelled(structure['lattice'], npoints, periodic)
