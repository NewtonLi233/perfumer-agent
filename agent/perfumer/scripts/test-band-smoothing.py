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
tree = ast.parse((ROOT / 'python/band_infer.py').read_text(encoding='utf-8'))
names = {'analyse_bands', 'predict_bands', '_segment_breaks'}
scope = {'np': np}
exec(compile(ast.Module(body=[node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in names],
    type_ignores=[]), str(ROOT / 'python/band_infer.py'), 'exec'), scope)
sys.path.insert(0, str(ROOT / 'python'))
from result_exports import export_result
from band_analysis import analyse_bands
scope['analyse_bands'] = analyse_bands
scope['plan_structure'] = lambda *args: {'encoder_k_chunk': 32}
scope['check_cancelled'] = lambda: None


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
            return raw  # Deliberately share storage to detect accidental mutation.
        scope.update(load_model=lambda device: (SimpleNamespace(encoder=SimpleNamespace()), None, {'args': {'cutoff': 6.0}}),
            auto_kpath_labelled=lambda *args: (k, labels, x.tolist(), list(breaks)),
            build_record=lambda *args, **kwargs: SimpleNamespace(set_tokens=[0]),
            mace_dim_of=lambda state: 0, use_symm_of=lambda state: False,
            CATEGORICAL_ORDER=['band_convention'], convention_token=lambda value: 1,
            predict_material=prediction, torch=SimpleNamespace(device=lambda value: value),
            MACE_MODEL=None, MACE_NORM=None, BAND_IDS=list(range(12)))
        scope['bp_predict'] = SimpleNamespace(geometry_protocol=lambda: {'name': 'test-periodic-input'})
        structure = {'lattice': np.eye(3).tolist(), 'sites': [{'element': 'Si', 'frac': [0, 0, 0]}]}
        result = scope['predict_bands'](structure, smooth=smoothing, n_spin=raw.shape[0],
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
        self.assertEqual(requested['analysis'], scope['analyse_bands'](raw, 'vb'))
        self.assertFalse(plain['display_smoothing']['requested'])
        self.assertTrue(requested['display_smoothing']['requested'])
        self.assertNotIn('raw_eigenvalues_ev', plain)

    def test_no_filtering_clipping_sorting_or_endpoint_changes(self):
        x, raw = values()
        raw[:, 12, 2] = 927.183710249386
        raw[:, 17, 5] = -573.639103468238
        raw[0, ::2, :2] = raw[0, ::2, :2][:, ::-1]
        raw[:, 0, :] += 123.421837210948
        raw[:, -1, :] -= 934.291736184937
        result, _ = self.predict_fixture(True, raw=raw, x=x)
        np.testing.assert_array_equal(result['eigenvalues_ev'], raw)
        self.assertEqual(result['analysis'], scope['analyse_bands'](raw, 'vb'))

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
        self.assertEqual(result['kpath_x'], x.tolist())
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
