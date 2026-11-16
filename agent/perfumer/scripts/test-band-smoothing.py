"""Sample-preservation/export regressions; no Torch/MACE loading or inference.

Execute the real prediction wrapper with a mocked predictor. Curve interpolation
belongs to the frontend and must never alter Python's sampled model outputs.
"""
import ast
import copy
import csv
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'python'))
import torch
from unittest.mock import patch
import band_infer as bi
# The fixtures below are small Si cells standing in for mocked predictions; the
# six-occupied-band check has its own test in test-band-analysis.py.
bi.require_six_occupied = lambda structure, conditions=None: (None, 6)
from result_exports import export_result
from band_analysis import analyse_bands


def values(n=35):
    x = np.linspace(0, 1, n)
    # Include detail far below the old 4-decimal serialization precision.
    rows = np.array([[3 * band + .700000003741 * point + (.160000018739 if i % 2 else -.160000047321)
                     for band in range(12)] for i, point in enumerate(x)], dtype=np.float64)
    return x, rows[None, :, :]


class BandSamplePreservationTests(unittest.TestCase):
    def predict_fixture(self, smoothing, raw=None, x=None, breaks=(), labels=None, custom_path=False):
        default_x, default_raw = values()
        raw = default_raw if raw is None else raw
        x = default_x if x is None else np.asarray(x)
        k = np.column_stack([x, np.zeros(len(x)), np.zeros(len(x))])
        labels = {'G': [0], 'X': [len(x) - 1]} if labels is None else labels
        before = raw.copy()
        calls = []
        def prediction(*args):
            calls.append(True)
            return torch.from_numpy(raw)
        fake = SimpleNamespace(hermitian=SimpleNamespace(), forward_spectrum=prediction)
        structure = {'lattice': (np.eye(3)*2*np.pi).tolist(), 'sites': [{'element': 'Si', 'frac': [0, 0, 0]}]}
        with patch.object(bi, 'load_model', return_value=(fake, {}, {'provenance':{}})), \
             patch.object(bi, 'encode_supported_input', return_value={}), \
             patch.object(bi, 'plan_band_v2', return_value={'query_chunk':32}), \
             patch.object(bi, 'auto_kpath_labelled', return_value=(k, labels, x.tolist(), list(breaks))):
            result = bi.predict_bands(structure, convention='vb', smooth=smoothing, n_spin=raw.shape[0],
                requested_band_indices=[list(range(1,13))]*raw.shape[0],
                **({'kpath_frac': k.tolist()} if custom_path else {}))
        self.assertEqual(len(calls), 1, 'A connecting-curve request must not trigger extra predictions')
        np.testing.assert_array_equal(raw, before)
        return result, raw

    def test_smooth_true_and_false_preserve_every_predictor_value_exactly(self):
        plain, raw = self.predict_fixture(False)
        requested, _ = self.predict_fixture(True)
        for result in [plain, requested]:
            np.testing.assert_array_equal(result['eigenvalues_ev'], raw)
            np.testing.assert_array_equal(json.loads(json.dumps(result))['eigenvalues_ev'], raw)
            self.assertFalse(result['smoothed'])
            self.assertFalse(result['display_smoothing']['applied'])
            self.assertTrue(result['display_smoothing']['sample_values_unchanged'])
            self.assertEqual(result['display_smoothing']['max_change_ev'], 0)
            self.assertEqual(result['display_smoothing']['requested_renderer'], 'frontend_interpolation')
        self.assertTrue(np.any(raw != np.round(raw, 4)))
        self.assertEqual(requested['eigenvalues_ev'], plain['eigenvalues_ev'])
        self.assertEqual(requested['raw_eigenvalues_ev'], plain['eigenvalues_ev'])
        self.assertEqual(requested['analysis'], plain['analysis'])
        self.assertEqual(requested['analysis'], analyse_bands(raw, 'vb', fixed_ranks=[list(range(1,13))]*raw.shape[0], kpath={'labels': requested['highsym_labels'], 'x': requested['kpath_x'], 'breaks': requested['segment_breaks'], 'kpoints': requested['kpoints_frac']}))
        self.assertFalse(plain['display_smoothing']['requested'])
        self.assertTrue(requested['display_smoothing']['requested'])
        self.assertNotIn('raw_eigenvalues_ev', plain)

    def test_invalid_order_is_rejected_instead_of_sorted(self):
        x, raw = values()
        raw[0, 12, 2] = 927.183710249386
        before = raw.copy()
        with self.assertRaisesRegex(ValueError, 'unordered'):
            self.predict_fixture(True, raw=raw, x=x)
        np.testing.assert_array_equal(raw, before)

    def test_all_spin_channels_are_preserved(self):
        x, raw = values()
        both = np.concatenate([raw, raw + .2718281828459], axis=0)
        result, _ = self.predict_fixture(True, raw=both, x=x)
        self.assertEqual(result['n_spin'], 2)
        np.testing.assert_array_equal(result['eigenvalues_ev'], both)
        np.testing.assert_array_equal(result['raw_eigenvalues_ev'], both)

    def test_nonuniform_axis_breaks_labels_and_sample_count_are_preserved(self):
        x, raw = values()
        x = x ** 1.7
        x[18] = x[17]  # Existing path discontinuity; no added connecting sample.
        labels = {'G': [0, 18], 'M': [9], 'X': [17, 34]}
        result, _ = self.predict_fixture(True, raw=raw, x=x, breaks=[18], labels=labels)
        np.testing.assert_allclose(result['kpath_x'], x, rtol=0, atol=1e-14)
        self.assertEqual(result['segment_breaks'], [18])
        self.assertEqual(result['highsym_labels'], labels)
        self.assertEqual(len(result['kpoints_frac']), raw.shape[1])
        np.testing.assert_array_equal(result['eigenvalues_ev'], raw)

    def test_custom_path_and_short_path_do_not_resample_predictions(self):
        x, raw = values(5)
        result, _ = self.predict_fixture(True, raw=raw, x=x, custom_path=True)
        np.testing.assert_array_equal(result['eigenvalues_ev'], raw)
        self.assertEqual(len(result['kpoints_frac']), 5)
        self.assertEqual(len(result['kpath_x']), 5)

    def export_fixture(self, result):
        with tempfile.TemporaryDirectory(prefix='perfumer-band-export-') as folder:
            exported = export_result('predict_band_structure', result, folder, 'fixture')
            csv_file = next(item for item in exported['downloads'] if item['filename'] == 'ml_bands.csv')
            with (Path(folder) / csv_file['path']).open(encoding='utf-8', newline='') as handle:
                rows = list(csv.DictReader(handle))
            recovered = np.array([[float(row[f'band_{band}_eV']) for band in range(12)] for row in rows])
            saved = json.loads((Path(folder) / 'exports/fixture/ml_bands.json').read_text(encoding='utf-8'))
        return csv_file, recovered, saved

    def test_new_csv_and_json_keep_full_sample_precision_with_or_without_curve_request(self):
        for smoothing in [False, True]:
            with self.subTest(smoothing=smoothing):
                result, raw = self.predict_fixture(smoothing)
                original_analysis = copy.deepcopy(result['analysis'])
                file, recovered, saved = self.export_fixture(result)
                self.assertEqual(file['data_source'], 'raw_predictions')
                self.assertIn('不修改任何预测值', file['description'])
                np.testing.assert_array_equal(recovered, raw[0])
                np.testing.assert_array_equal(saved['eigenvalues_ev'], raw)
                self.assertEqual(saved['analysis'], original_analysis)
                self.assertFalse(saved['smoothed'])

    def test_historical_filtered_result_exports_available_raw_instead_of_filtered_values(self):
        result, raw = self.predict_fixture(True)
        result['eigenvalues_ev'] = (raw + .05781203947).tolist()
        result['smoothed'] = True
        result['display_smoothing'] = {'applied': True, 'method': 'legacy-filter'}
        file, recovered, saved = self.export_fixture(result)
        self.assertEqual(file['data_source'], 'raw_predictions')
        np.testing.assert_array_equal(recovered, raw[0])
        self.assertEqual(saved['raw_eigenvalues_ev'], raw.tolist())
        self.assertEqual(saved['eigenvalues_ev'], result['eigenvalues_ev'])

    def test_legacy_filtered_result_without_raw_is_not_mislabelled_or_reconstructed(self):
        result, raw = self.predict_fixture(False)
        filtered = raw + .05781203947
        result['eigenvalues_ev'] = filtered.tolist()
        result['smoothed'] = True
        result['display_smoothing'] = {'applied': True, 'method': 'legacy-filter'}
        result.pop('analysis_source', None)
        file, recovered, saved = self.export_fixture(result)
        self.assertEqual(file['data_source'], 'legacy_smoothed_unrecoverable')
        self.assertIn('原始预测不可恢复', file['description'])
        np.testing.assert_array_equal(recovered, filtered[0])
        self.assertNotIn('raw_eigenvalues_ev', saved)
        self.assertTrue(saved['smoothed'])


if __name__ == '__main__':
    unittest.main(verbosity=2)
