"""Label-free library features and predictions against frozen input-only fixtures."""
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
out = APP / 'validation/material-library-inference'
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
    differences = {}
    for name, expected in arrays.items():
        actual = np.asarray(getattr(record, name))
        assert actual.shape == expected.shape, name
        maximum = float(np.max(np.abs(actual.astype(float)-expected.astype(float)))) if actual.size else 0.
        differences[name] = maximum
        np.testing.assert_allclose(actual, expected, atol=1e-7, rtol=0, err_msg=name)
    n_spin, sg = int(arrays.pop('n_spin')), int(arrays.pop('sg'))
    shape = (n_spin, len(arrays['kfrac']), 12)
    frozen = MaterialRecord(material_id='query', formula=record.formula, split='frozen', n_spin=n_spin, sg=sg,
        y_eigenvalues_ev=np.zeros(shape, np.float32), y_valid_mask=np.zeros(shape, bool), **arrays)
    expected = bi.predict_material(model, frozen, norm, torch.device('cpu'))
    result = bi.predict_bands(z['structure'], library_input=xin)
    np.testing.assert_allclose(result['eigenvalues_ev'], expected, atol=1e-7, rtol=0)
    np.testing.assert_array_equal(result['kpoints_frac'], xin['k_geometry']['kpoints_fractional'])
    assert result['segment_breaks'] == np.flatnonzero(z['breaks']).tolist()
    assert result['calculation_parameters']['condition_protocol'] == 'archived_input_only_known_conditions'
    assert result['calculation_parameters']['unknown_categorical_conditions'] == [name for name, token in zip(bi.CATEGORICAL_ORDER, record.set_tokens) if not token]
    if n_spin == 2:
        assert len(result['analysis_by_spin']) == 2
        assert result['analysis']['band_gap_ev'] == round(max(0., float(expected[:, :, 6].min()-expected[:, :, 5].max())), 4)
    item = {'record_id': record_id, 'convention': result['convention'], 'n_kpoints': len(result['kpoints_frac']),
        'max_feature_difference': max(differences.values()),
        'max_prediction_difference_ev': float(np.max(np.abs(np.asarray(result['eigenvalues_ev'])-expected))),
        'wall_seconds': time.monotonic()-started}
    report['samples'].append(item)
    print(json.dumps(item), flush=True)
report['passed'] = True
(out / 'report.json').write_text(json.dumps(report, indent=2), encoding='utf8')
print('PASS', out / 'report.json')
