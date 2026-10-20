"""Canonical library input invariance, preserved conditions/path and migration drift.

Frozen input features are a legacy comparison, not an expectation that a revised
geometry protocol preserves legacy spectra. No DFT target arrays are loaded.
"""
import copy
import dataclasses
import json
import os
from pathlib import Path
import sys
import time

for key in ('OMP_NUM_THREADS', 'MKL_NUM_THREADS', 'OPENBLAS_NUM_THREADS'):
    os.environ[key] = '4'
APP = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(APP / 'python'))
import numpy as np
import torch
import band_infer as bi
from library_band_input import parse_input, build_record
from exp.band3.data import MaterialRecord

torch.set_num_threads(4)
base = Path(os.environ['PERFUMER_FROZEN_INPUT_FIXTURES'])
out = Path(os.environ.get('PERFUMER_SCIENCE_VALIDATION_OUT', APP / 'validation/material-library-inference'))
out.mkdir(parents=True, exist_ok=True)
report = {'passed': False, 'labels_used': False, 'samples': []}
model, norm, state = bi.load_model('cpu')
for record_id in (61860, 56093, 58555):
    folder = base / 'samples' / f'record_{record_id}'
    xin = json.loads(json.loads((folder / 'source.jsonl').read_text(encoding='utf8'))['input'])
    try:
        parse_input({**xin, 'output': {}})
        raise AssertionError('Target-bearing object was accepted')
    except ValueError:
        pass
    started = time.monotonic()
    record, z = build_record(xin, bi, state)
    with np.load(folder / 'model_input_features.npz', allow_pickle=False) as source:
        arrays = {name: source[name] for name in source.files}
    assert not any(name.startswith('y_') for name in arrays)
    # The scientific metadata and original reciprocal sampling remain exact.
    for name in ('lattice', 'kfrac', 'kcart', 'recip', 'segments', 'neighbor_edges',
                 'set_values', 'set_known', 'set_tokens', 'n_spin'):
        np.testing.assert_array_equal(getattr(record, name), arrays[name], err_msg=name)
    _, canonical_frac, _, order = bi.bp_predict.canonical_periodic_geometry(z['species'], z['frac'], z['u_by_site'])
    np.testing.assert_array_equal(record.frac, canonical_frac.astype(np.float32))
    np.testing.assert_array_equal(record.atom_z, arrays['atom_z'][order])
    np.testing.assert_array_equal(record.atom_scalar, arrays['atom_scalar'][order])
    n_spin, sg = int(arrays.pop('n_spin')), int(arrays.pop('sg'))
    shape = (n_spin, len(arrays['kfrac']), 12)
    frozen = MaterialRecord(material_id='query', formula=record.formula, split='frozen', n_spin=n_spin, sg=sg,
        y_eigenvalues_ev=np.zeros(shape, np.float32), y_valid_mask=np.zeros(shape, bool), **arrays)
    legacy_prediction = bi.predict_material(model, frozen, norm, torch.device('cpu'))
    expected = bi.predict_material(model, record, norm, torch.device('cpu'))
    result = bi.predict_bands(z['structure'], library_input=xin)
    np.testing.assert_allclose(result['eigenvalues_ev'], expected, atol=1e-7, rtol=0)
    np.testing.assert_array_equal(result['kpoints_frac'], xin['k_geometry']['kpoints_fractional'])
    assert result['segment_breaks'] == np.flatnonzero(z['breaks']).tolist()
    assert result['calculation_parameters']['condition_protocol'] == 'archived_input_only_known_conditions'
    assert result['model_provenance']['feature_version'] == 'perfumer-descriptor256-library-canonical-periodic-v2'
    assert result['calculation_parameters']['geometry_protocol']['checkpoint_retrained'] is False
    assert result['calculation_parameters']['unknown_categorical_conditions'] == [name for name, token in zip(bi.CATEGORICAL_ORDER, record.set_tokens) if not token]
    if n_spin == 2:
        assert len(result['analysis_by_spin']) == 2
        assert result['analysis']['nominal_indirect_gap_ev'] == float(expected[:, :, 6:].min()-expected[:, :, :6].max())
        assert result['analysis']['is_metallic_by_prediction'] is None
    shifted = copy.deepcopy(xin)
    permutation = np.arange(len(z['species']))[::-1]
    inverse = np.argsort(permutation)
    for site in shifted['structure']['sites']:
        site['abc'] = ((np.asarray(site['abc']) + [.9, -.3, 1.4]) % 1 + [2, -3, 1]).tolist()
    shifted['structure']['sites'] = [shifted['structure']['sites'][i] for i in permutation]
    for term in shifted['physical_conditions']['hubbard'].get('terms') or []:
        term['site_indices'] = [int(inverse[i]) for i in term['site_indices']]
    equivalent, _ = build_record(shifted, bi, state)
    for field in dataclasses.fields(record):
        original_value = getattr(record, field.name)
        if isinstance(original_value, np.ndarray):
            np.testing.assert_array_equal(original_value, getattr(equivalent, field.name), err_msg=field.name)
    invariant = bi.predict_material(model, equivalent, norm, torch.device('cpu'))
    np.testing.assert_array_equal(invariant, expected)
    item = {'record_id': record_id, 'convention': result['convention'], 'n_kpoints': len(result['kpoints_frac']),
        'max_equivalent_prediction_difference_ev': float(np.max(np.abs(invariant-expected))),
        'legacy_prediction_drift_max_ev': float(np.max(np.abs(legacy_prediction-expected))),
        'legacy_prediction_drift_mean_ev': float(np.mean(np.abs(legacy_prediction-expected))),
        'max_prediction_difference_ev': float(np.max(np.abs(np.asarray(result['eigenvalues_ev'])-expected))),
        'wall_seconds': time.monotonic()-started}
    report['samples'].append(item)
    print(json.dumps(item), flush=True)
report['passed'] = True
(out / 'report.json').write_text(json.dumps(report, indent=2), encoding='utf8')
print('PASS', out / 'report.json')
