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

    def test_invalid_ranks_fail_before_weights(self):
        for kwargs in [dict(convention='vb',requested_band_indices=[list(range(7,18))]),
                       dict(convention='vb',requested_band_indices=[[True]+list(range(8,19))])]:
            with self.subTest(kwargs=kwargs), patch.object(bi, 'load_model', side_effect=AssertionError('weights reached')):
                with self.assertRaises(ValueError):
                    bi.predict_bands(self.structure, kpath_frac=[[0,0,0]], **kwargs)

    def test_legacy_library_input_resolves_window_and_preserves_known_conditions(self):
        old = deepcopy(self.request)
        old['schema_version'] = 'perfumer-band-v4-model-input-v2'
        old['target_kind'] = old['band_request']['target_kind'] = 'nonmetal_band_edge'
        old['band_request']['band_axis_semantics'] = 'energy_rank_at_each_k'
        del old['band_request']['requested_band_indices']
        automatic = build_request(self.structure, None, [], {}, convention=None, requested_band_indices=None, archived=old)
        self.assertEqual(automatic['band_request']['requested_band_indices'], [list(range(7,19))])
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
    def test_actual_checkpoint_ordered_spectrum_and_exported_gap(self):
        torch.set_num_threads(2)
        result = bi.predict_bands(self.structure, model_input=self.request, smooth=True)
        values = np.asarray(result['eigenvalues_ev'])
        self.assertEqual(values.shape, (1, 77, 12))
        self.assertTrue(np.isfinite(values).all())
        self.assertTrue((np.diff(values, axis=-1) >= 0).all())
        self.assertEqual(result['eigenvalues_ev'], result['raw_eigenvalues_ev'])
        self.assertFalse(result['smoothed'])
        provenance = result['model_provenance']
        self.assertEqual(provenance['model_release_version'], '3.0.0')
        self.assertEqual(provenance['model_compatibility'], 'perfumer-band-hermitian-fixed-rank-v3')
        self.assertEqual(provenance['training_step'], 551592)
        self.assertEqual(provenance['architecture']['hidden_dim'], bi.HIDDEN)
        self.assertEqual(provenance['training_checkpoint']['source_checkpoint_sha256'],
                         json.loads((bi.V2 / 'SOURCE-MANIFEST.json').read_text())['training_checkpoint']['sha256'])
        # Monolayer WSe2 with the valence band maximum as the requested energy zero.
        analysis = result['analysis']
        self.assertEqual(analysis['electronic_character'], 'semiconductor')
        self.assertTrue(1.0 < analysis['band_gap_ev'] < 2.2)
        self.assertLess(abs(analysis['vbm_ev']), 0.1)
        self.assertTrue(analysis['eligible_for_gap_target'])
        with tempfile.TemporaryDirectory(prefix='perfumer-v2-exports-') as tmp:
            export_result('predict_band_structure', result, tmp, 'v2')
            saved = json.loads((Path(tmp) / 'exports/v2/ml_bands.json').read_text(encoding='utf-8'))
            self.assertEqual(saved['eigenvalues_ev'], result['eigenvalues_ev'])
            self.assertEqual(saved['analysis']['band_gap_ev'], analysis['band_gap_ev'])

    @unittest.skipUnless(os.environ.get('PERFUMER_BAND_CHECKPOINT'), 'actual supplied checkpoint not configured')
    def test_actual_checkpoint_gives_the_same_bands_at_k_and_minus_k(self):
        torch.set_num_threads(2)
        path = np.array([[0.11, 0.07, 0.0], [0.31, -0.23, 0.0], [0.5, 0.0, 0.0], [1 / 3, 1 / 3, 0.0]])
        ranks = self.request['band_request']['requested_band_indices']
        plus = bi.predict_bands(self.structure, convention='vb', requested_band_indices=ranks, kpath_frac=path.tolist())
        minus = bi.predict_bands(self.structure, convention='vb', requested_band_indices=ranks, kpath_frac=(-path).tolist())
        self.assertEqual(plus['eigenvalues_ev'], minus['eigenvalues_ev'])

    def test_memory_plan_follows_the_cell_and_refuses_what_does_not_fit(self):
        gib = 1024 ** 3
        with patch.dict(os.environ, {'PERFUMER_WORKER_MEMORY_BYTES': str(1280 * 1024 ** 2)}):
            plan = bi.plan_band_v2(self.structure, 60)
        # Three atoms fit the smallest budget the service gives a band prediction, in one decoder chunk.
        self.assertLess(plan['estimated_peak_bytes'], 1.25 * gib)
        self.assertEqual(plan['query_chunk'], 240)
        with patch.dict(os.environ, {'PERFUMER_WORKER_MEMORY_BYTES': str(8 * gib)}):
            self.assertEqual(bi.plan_band_v2(self.structure, 600)['query_chunk'], 1024)
        with patch.dict(os.environ, {'PERFUMER_WORKER_MEMORY_BYTES': str(512 * 1024 ** 2)}):
            with self.assertRaisesRegex(ValueError, r'RESOURCE_BUDGET: a band prediction for this cell \(3 atoms, \d+ neighbour pairs\) '
                                                    r'needs about 1\.00 GB of memory; 0\.50 GB is available'):
                bi.plan_band_v2(self.structure, 60)


if __name__ == '__main__':
    unittest.main(verbosity=2)
