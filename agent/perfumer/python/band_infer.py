"""Verified Perfumer-band model v2 inference with explicit fixed global ranks.

Model/encoder/schema are byte-identical to the checkpoint's training snapshot.
No MACE descriptors, numerical DFT reference, label-derived ranks or old model
weights are used by this implementation.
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
from structures import fingerprint

CKPT = Path(os.environ.get('PERFUMER_BAND_CHECKPOINT', ROOT / 'models' / 'Perfumer-band-model.pt')).resolve()
MODEL_RELEASE = release_identity()
EXPECTED_CHECKPOINT_SHA256 = MODEL_RELEASE['checkpoint_sha256']
MODEL_VERSION = MODEL_RELEASE['label']
FEATURE_VERSION = 'perfumer-band-fixed-rank-v2-frozen-features'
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
    # Only NumPy RNG records need these extra safe types. Never unpickle arbitrary
    # checkpoint classes or turn weights_only off; optimizer/RNG state is discarded.
    from numpy._core.multiarray import _reconstruct
    with torch.serialization.safe_globals([_reconstruct, np.ndarray, np.dtype, np.dtypes.UInt32DType]):
        state = torch_load_asset(CKPT, EXPECTED_CHECKPOINT_SHA256, map_location='cpu', weights_only=True)
    config = state['config']
    if config.get('task') != CONTRACT_VERSION or config['model'].get('head_type') != 'hermitian_joint':
        raise ValueError('Checkpoint does not implement the fixed-rank Hermitian v2 architecture')
    if state['fingerprints']['data'].get('feature_schema.json') != SCHEMA_SHA256:
        raise ValueError('Checkpoint was trained against a different feature schema')
    if any(state['fingerprints']['source'].get(name) != digest for name, digest in hashes.items()):
        raise ValueError('Checkpoint training code does not match the bundled architecture/feature encoder')
    model = PeriodicNQSBandModel(**config['model']).float()
    model.load_state_dict(state['model_state'], strict=True)
    if any(not torch.isfinite(t).all() for t in model.state_dict().values()):
        raise ValueError('Band checkpoint contains non-finite model tensors')
    model = model.to(device).eval()
    schema = json.loads((V2 / 'feature_schema.json').read_text(encoding='utf-8'))
    metadata = {'model_config': dict(config['model']), 'provenance': {
        'model_version': MODEL_VERSION, 'model_release_version': MODEL_RELEASE['version'],
        'model_compatibility': MODEL_RELEASE['compatibility'], 'checkpoint': checkpoint,
        'weight_branch': 'model_state', 'strict_load': True, 'dtype': 'float32',
        'architecture': {**config['model'], 'parameter_count': sum(p.numel() for p in model.parameters())},
        'feature_version': FEATURE_VERSION, 'feature_schema_sha256': SCHEMA_SHA256,
        'feature_sources_sha256': hashes, 'training_step': state['training_state']['successful_updates'],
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
    base = int(1.5 * GIB) + edges * 448 * 4 * 12 + n * n * 4 * 12 + n * 448 * 4 * 24
    per_query = 448 * 4 * 32 + n * 4 * 8 + 12 * 12 * 16 * 16
    chunk = min(1024, n_kpoints * 2, max(0, (budget - base) // per_query))
    if chunk < 1:
        raise ValueError(f'RESOURCE_BUDGET: v2 graph/model estimate exceeds {budget/GIB:.2f} GiB for {n} atoms/{edges} edges.')
    return {'schema_version': 'perfumer-band-v2-resource-budget-v1', 'atom_count': n, 'kpoint_count': n_kpoints,
        'neighbor_edge_upper_bound': edges, 'band_degree_cap': None, 'query_chunk': int(chunk),
        'budget_bytes': budget, 'estimated_peak_bytes': int(base + per_query * chunk),
        'policy': 'full 5 Angstrom graph; bounded queries; no truncation of atoms, band ranks or k points'}


def prepare_band_input(structure, convention=None, n_kpoints=60, kpath_frac=None, n_spin=None,
                  device='cpu', smooth=False, library_input=None, requested_band_indices=None,
                  physical_conditions=None, model_input=None):
    if model_input is not None and library_input is not None:
        raise ValueError('Choose one explicit model input source.')
    archived = model_input if model_input is not None else library_input
    if archived is None:
        archived = structure.get('band_model_input')
    labels, breaks, axis = {}, [], None
    if archived is not None:
        archived_structure = ordered_structure(archived)
        if fingerprint(archived_structure) != fingerprint(structure):
            raise ValueError('Band request geometry differs from the selected structure; stale inputs were not substituted.')
        q = np.asarray(archived['k_geometry']['kpoints_fractional'], dtype=float)
        if kpath_frac is not None and not np.array_equal(q, np.asarray(kpath_frac)):
            raise ValueError('Explicit path differs from the complete archived input path.')
    elif kpath_frac is None:
        q, labels, axis, breaks = auto_kpath_labelled(structure['lattice'], n_kpoints, structure.get('pbc', [True]*3))
    else:
        q = np.asarray(kpath_frac, dtype=float)
    if q.ndim != 2 or q.shape[1:] != (3,) or not len(q) or not np.isfinite(q).all():
        raise ValueError('kpath_frac must have finite shape [K,3].')
    request = build_request(structure, q, breaks, labels, convention=convention,
        requested_band_indices=requested_band_indices, n_spin=n_spin, physical_conditions=physical_conditions, archived=archived)
    structure = ordered_structure(request)
    plan = plan_band_v2(structure, len(q))
    return request, structure, q, plan


def validate_band_input(structure, **kwargs):
    request, structure, q, plan = prepare_band_input(structure, **kwargs)
    if sha256_file(V2 / 'feature_schema.json') != SCHEMA_SHA256:
        raise ValueError('Frozen feature schema integrity check failed')
    schema = json.loads((V2 / 'feature_schema.json').read_text(encoding='utf-8'))
    sample = encode_fixed_input(request, schema, cutoff=5.)
    # Same validation consumed by the actual Hermitian forward pass.
    if bool((sample['k_frac'][:, ~sample['pbc']] != 0).any()):
        raise ValueError('Hermitian spectrum requires zero query coordinates on nonperiodic axes.')
    return {'validated': True, 'model': MODEL_VERSION, 'model_release_version': MODEL_RELEASE['version'],
        'structure_fingerprint': fingerprint(structure), 'band_request': request['band_request'],
        'input_conditions': request['physical_conditions'], 'kpoint_count': len(q), 'resource_usage_plan': plan,
        'model_loaded': False, 'inference_performed': False}


def predict_bands(structure, convention=None, n_kpoints=60, kpath_frac=None, n_spin=None,
                  device='cpu', smooth=False, library_input=None, requested_band_indices=None,
                  physical_conditions=None, model_input=None):
    archived = model_input if model_input is not None else library_input
    if archived is None:
        archived = structure.get('band_model_input')
    request, structure, q, plan = prepare_band_input(structure, convention=convention,
        n_kpoints=n_kpoints, kpath_frac=kpath_frac, n_spin=n_spin, device=device, smooth=smooth,
        library_input=library_input, requested_band_indices=requested_band_indices,
        physical_conditions=physical_conditions, model_input=model_input)
    check_cancelled()
    model, schema, state = load_model(device)
    sample = encode_fixed_input(request, schema, cutoff=5.)
    sample = {k: v.to(device) if isinstance(v, torch.Tensor) else v for k, v in sample.items()}
    model.k_chunk_size = plan['query_chunk']
    model.hermitian.k_chunk_size = plan['query_chunk']
    check_cancelled()
    with torch.inference_mode():
        pred = model.forward_spectrum(sample).cpu().numpy()
    check_cancelled()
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
    analysis = analyse_bands(pred, convention, fixed_ranks=br['requested_band_indices'])
    from ase import Atoms
    structure['formula'] = Atoms([s['element'] for s in structure['sites']]).get_chemical_formula()
    return {'model_version': MODEL_VERSION, 'model_provenance': {**state['provenance'], 'query_chunk': plan['query_chunk']},
        'structure_fingerprint': fingerprint(structure), 'input_structure': structure,
        'band_axis_semantics': 'fixed_global_energy_rank', 'intended_band_axis_semantics': 'fixed_global_energy_rank',
        'requested_band_indices': br['requested_band_indices'], 'spectral_contract': br['spectral_contract'],
        'energy_reference': br['energy_reference'], 'channel_ids': br['requested_channels'],
        'band_ids': ['rank_' + str(i) for i in br['requested_band_indices'][0]],
        'resource_usage_plan': plan, 'convention': convention, 'n_spin': n_spin,
        'kpoints_frac': q.tolist(), 'kpath_x': axis, 'kpath_x_unit': '1/Angstrom',
        'segment_breaks': np.flatnonzero(mask)[1:].tolist(), 'highsym_labels': labels,
        'eigenvalues_ev': pred.tolist(), 'analysis': analysis,
        **({'analysis_by_spin': analysis['spin_channels']} if n_spin == 2 else {}),
        'analysis_source': 'raw fixed-rank Hermitian predictions at the original sampled k-points',
        'smoothed': False, 'display_smoothing': {'requested': bool(smooth), 'applied': False, 'method': 'none',
            'sample_values_unchanged': True, 'max_change_ev': 0.0, 'requested_renderer': 'frontend_interpolation'},
        **({'raw_eigenvalues_ev': pred.tolist()} if smooth else {}),
        'calculation_parameters': {'convention': convention, 'n_spin': n_spin,
            'n_kpoints_requested': n_kpoints if archived is None else None, 'n_kpoints_actual': len(q),
            'kpath_source': 'archived input path' if archived is not None else 'ASE automatic' if kpath_frac is None else 'explicit fractional k-points',
            'condition_protocol': 'fixed_global_rank_6plus6_v1', 'cutoff_A': 5.0,
            'physical_conditions': request['physical_conditions'], 'explicit_SOC': False,
            'production_support': 'scalar or collinear fixed-rank spectrum; no SOC or magnetic ground-state search'},
        'model_input': request,
        **({'library_model_input': request} if library_input is not None else {}),
        'note': '12 requested one-based global energy ranks per channel. The Hermitian matrix is a learned latent representation, not a Kohn-Sham Hamiltonian; no wavefunction, orbital or Berry interpretation.'}

def auto_kpath_labelled(lattice: np.ndarray, npoints: int = 60, pbc=(True, True, True)):
    """ASE standard high-symmetry path + per-point labels where available."""
    from ase.cell import Cell
    bp = Cell(np.asarray(lattice, np.float64)).bandpath(npoints=npoints, pbc=pbc)
    kpts = np.asarray(bp.kpts, np.float64)
    labels: dict[str, list[int]] = {}
    try:
        # get_linear_kpoint_axis returns the ordered path labels (a LIST, not a
        # dict) + their x positions; special_points has name -> fractional k.
        _x_axis, _X_special, order = bp.get_linear_kpoint_axis()
        for name in dict.fromkeys(order):
            kv = np.asarray(bp.special_points[name], np.float64)
            d = np.linalg.norm(kpts - kv[None, :], axis=1)
            indices = np.where(d < 1e-6)[0].tolist()
            if indices:
                labels[name] = indices
    except Exception:                                          # noqa: BLE001
        pass
    x_axis, _, _ = bp.get_linear_kpoint_axis()
    breaks = (np.where(np.diff(x_axis) < 1e-10)[0] + 1).tolist()
    return kpts, labels, x_axis.tolist(), breaks
