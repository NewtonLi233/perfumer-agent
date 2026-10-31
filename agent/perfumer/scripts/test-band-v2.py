"""V2 contract/exports regressions; actual checkpoint checks opt in via env."""
from copy import deepcopy
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import numpy as np
import torch

APP = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(APP / 'python'))
import band_infer as bi
from band_input_v2 import ordered_structure, build_request
from structures import load_structure
from result_exports import export_result


class Contract(unittest.TestCase):
    def setUp(self):
        self.request = json.loads((APP / 'examples/band-v2/WSe2-request.json').read_text(encoding='utf-8'))
        self.structure = ordered_structure(self.request)
        self.schema = json.loads((bi.V2 / 'feature_schema.json').read_text())

    def test_snapshot_is_checkpoint_pinned_and_model_input_has_no_targets(self):
        manifest = json.loads((bi.V2 / 'SOURCE-MANIFEST.json').read_text())
        for name, checksum in manifest['source_files'].items():
            self.assertEqual(bi.sha256_file(bi.V2 / name), checksum)
        sample = bi.encode_fixed_input(self.request, self.schema)
        self.assertEqual(list(sample['physics'].shape), [92])
        self.assertEqual(list(sample['node_physics'].shape), [3, 115])
        self.assertEqual(sample['requested_band_indices'].tolist(), [list(range(7, 19))])
        self.assertNotIn('y', sample)
        self.assertNotIn('label_mask', sample)
        self.assertNotIn('is_metal', sample)

    def test_missing_window_reference_and_invalid_ranks_fail_before_weights(self):
        for kwargs in [dict(convention='vb'), dict(requested_band_indices=[list(range(7,19))]),
                       dict(convention='vb',requested_band_indices=[list(range(7,18))]),
                       dict(convention='vb',requested_band_indices=[[True]+list(range(8,19))])]:
            with self.subTest(kwargs=kwargs), patch.object(bi, 'load_model', side_effect=AssertionError('weights reached')):
                with self.assertRaises(ValueError):
                    bi.predict_bands(self.structure, kpath_frac=[[0,0,0]], **kwargs)

    def test_legacy_library_input_needs_explicit_window_and_preserves_known_conditions(self):
        old = deepcopy(self.request)
        old['schema_version'] = 'perfumer-band-v4-model-input-v2'
        old['target_kind'] = old['band_request']['target_kind'] = 'nonmetal_band_edge'
        old['band_request']['band_axis_semantics'] = 'energy_rank_at_each_k'
        del old['band_request']['requested_band_indices']
        with self.assertRaisesRegex(ValueError, 'BAND_INPUT_REQUIRED'):
            build_request(self.structure, None, [], {}, convention=None, requested_band_indices=None, archived=old)
        migrated = build_request(self.structure, None, [], {}, convention=None,
            requested_band_indices=[list(range(7,19))], archived=old)
        self.assertEqual(migrated['physical_conditions'], old['physical_conditions'])
        self.assertEqual(migrated['k_geometry'], old['k_geometry'])
        self.assertEqual(migrated['band_request']['band_axis_semantics'], 'fixed_global_energy_rank')

    def test_model_input_json_import_retains_original_input(self):
        st = load_structure(str(APP / 'examples/band-v2/WSe2-request.json'))
        self.assertEqual(st['band_model_input'], self.request)
        self.assertEqual(st['sites'], self.structure['sites'])

    def test_soc_and_stale_geometry_are_not_silently_changed(self):
        for change in ('soc', 'geometry', 'contract'):
            request = deepcopy(self.request)
            if change == 'soc': request['physical_conditions']['spin']['spin_orbit'] = True
            elif change == 'geometry': request['structure']['sites'][0]['abc'][0] += .1
            else: request['band_request']['spectral_contract']['single_valued'] = False
            with self.subTest(change=change), patch.object(bi, 'load_model', side_effect=AssertionError('weights reached')):
                with self.assertRaises(ValueError):
                    bi.predict_bands(self.structure, model_input=request)

    @unittest.skipUnless(os.environ.get('PERFUMER_BAND_CHECKPOINT'), 'actual supplied checkpoint not configured')
    def test_actual_checkpoint_ordered_spectrum_and_exports_no_false_gap(self):
        torch.set_num_threads(2)
        result = bi.predict_bands(self.structure, model_input=self.request, smooth=True)
        values = np.asarray(result['eigenvalues_ev'])
        self.assertEqual(values.shape, (1, 77, 12))
        self.assertTrue(np.isfinite(values).all())
        self.assertTrue((np.diff(values, axis=-1) >= 0).all())
        self.assertEqual(result['eigenvalues_ev'], result['raw_eigenvalues_ev'])
        self.assertFalse(result['smoothed'])
        self.assertEqual(result['model_provenance']['model_release_version'], '2.0.0')
        self.assertIsNone(result['analysis']['band_gap_ev'])
        self.assertFalse(result['analysis']['eligible_for_gap_target'])
        with tempfile.TemporaryDirectory(prefix='perfumer-v2-exports-') as tmp:
            export_result('predict_band_structure', result, tmp, 'v2')
            saved = json.loads((Path(tmp) / 'exports/v2/ml_bands.json').read_text(encoding='utf-8'))
            self.assertEqual(saved['eigenvalues_ev'], result['eigenvalues_ev'])
            self.assertEqual(saved['analysis']['classification'], 'requested_group_separation')
            self.assertIsNone(saved['analysis']['band_gap_ev'])


if __name__ == '__main__':
    unittest.main(verbosity=2)
