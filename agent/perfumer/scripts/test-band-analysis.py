"""Band analysis and actual candidate scoring functions; predictor isolated by mock."""
from copy import deepcopy
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import numpy as np
import json

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'python'))
from band_analysis import analyse_bands
from material_candidates import generate_material_candidates


def positive():
    return np.asarray([[[-5, -4, -3, -2, 0, -1, 1, 3, 2, 4, 5, 6],
                        [-4, -3, -2, -1, 0, -.5, 2, 4, 3, 5, 6, 7]]], dtype=float)


class BandAnalysis(unittest.TestCase):
    def test_rank_inversion_positive_gap_and_no_mutation(self):
        pred = positive(); before = pred.copy(); analysis = analyse_bands(pred, 'vb')
        self.assertEqual(analysis['rank_order']['adjacent_violation_count'], 4)
        self.assertEqual(analysis['validity']['status'], 'predicted')
        self.assertEqual(analysis['band_gap_ev'], 1)
        self.assertTrue(analysis['eligible_for_gap_target'])
        self.assertFalse(analysis['rank_order']['affects_band_group_analysis'])
        self.assertIsNone(analysis['is_metallic_by_prediction'])
        np.testing.assert_array_equal(pred, before)

    def test_overlap_uses_all_six_columns(self):
        pred = positive(); pred[0, 1, 4] = 1.25
        analysis = analyse_bands(pred, 'vb')
        self.assertEqual(analysis['nominal_indirect_gap_ev'], -.25)
        self.assertEqual(analysis['band_overlap_ev'], .25)
        self.assertEqual(analysis['diagnostics']['fixed_columns_indirect_gap_ev'], 1.5)
        self.assertIsNone(analysis['band_gap_ev'])
        self.assertIsNone(analysis['is_metallic_by_prediction'])

    def test_near_zero_keeps_signed_metric(self):
        for gap in [-5e-7, 0, 5e-7]:
            pred = positive(); pred[0, 0, 6] = gap
            analysis = analyse_bands(pred, 'vb')
            self.assertEqual(analysis['nominal_indirect_gap_ev'], gap)
            self.assertEqual(analysis['classification'], 'predicted_near_zero')
            self.assertIsNone(analysis['band_gap_ev'])

    def test_cross_spin_and_fermi_semantics(self):
        pred = np.concatenate([positive(), positive() + 2])
        analysis = analyse_bands(pred, 'vb')
        self.assertEqual(analysis['nominal_indirect_gap_ev'], -1)
        self.assertEqual([spin['band_gap_ev'] for spin in analysis['spin_channels']], [1, 1])
        fermi = analyse_bands(pred, 'fermi')
        self.assertNotIn('nominal_indirect_gap_ev', fermi)
        self.assertIsNone(fermi['band_gap_ev'])
        self.assertIsNone(fermi['is_metallic_by_prediction'])

    def test_candidate_ranking_accepts_inverted_positive_gap(self):
        good = positive(); overlap = good.copy(); overlap[0, 1, 4] = 1.25
        arrays = [overlap, good, good.copy()]; arrays[2][:, :, 6:] += .4
        original = [value.copy() for value in arrays]
        calls = []
        def predict(*args, **kwargs):
            index = len(calls) % 3; calls.append(index)
            return dict(analysis=analyse_bands(arrays[index], 'vb'), model_provenance={})
        fake = SimpleNamespace(auto_kpath_labelled=lambda *args: (np.zeros((10, 3)), {}, None, None),
            predict_bands=predict, validate_band_input=lambda *args, **kwargs: {'validated': True})
        structure = dict(lattice=(np.eye(3) * 5.4).tolist(), pbc=[True, True, True],
                         sites=[dict(element='Si', frac=[0, 0, 0]), dict(element='Si', frac=[.25, .25, .25])])
        before = deepcopy(structure)
        with tempfile.TemporaryDirectory(prefix='perfumer-band-analysis-') as workspace, patch.dict(sys.modules, band_infer=fake):
            result = generate_material_candidates(structure, workspace, dict(max_candidates=3, n_kpoints=10,
                convention='vb', requested_band_indices=[list(range(1,13))], isotropic_strains=[0, .01, .02], target_band_gap_ev=1.))
            self.assertEqual([item['candidate_id'] for item in result['screening']], ['candidate-02', 'candidate-03', 'candidate-01'])
            self.assertEqual(result['screening'][0]['target_gap_error_ev'], 0)
            self.assertTrue(result['screening'][0]['target_eligible'])
            self.assertFalse(result['screening'][2]['target_eligible'])
            metallic = generate_material_candidates(structure, workspace, dict(max_candidates=3, n_kpoints=10,
                convention='vb', requested_band_indices=[list(range(1,13))], isotropic_strains=[0, .01, .02], target_metallic=True))
            self.assertTrue(all(not item['target_eligible'] and item['target_metallicity_match'] is None for item in metallic['screening']))
        self.assertEqual(structure, before)
        for value, saved in zip(arrays, original): np.testing.assert_array_equal(value, saved)

    def test_invalid_arrays_still_fail(self):
        for pred in [np.zeros((1, 0, 12)), np.zeros((3, 4, 12)), np.zeros((1, 3, 11)), np.full((1, 1, 12), np.nan)]:
            with self.assertRaises(ValueError): analyse_bands(pred, 'vb')

    def test_virtual_substitutions_rebuild_band_electrons_without_parent_cache(self):
        from band_autoselect import initial_request
        import electronic_prior
        counts = []
        def predict(candidate, **kwargs):
            self.assertNotIn('band_model_input', candidate)
            self.assertNotIn('selection_context', candidate)
            self.assertIsNone(kwargs.get('physical_conditions'))
            _, _, _, resolution = initial_request(candidate, [[0, 0, 0]])
            counts.append(resolution['electron_count']['value'])
            return dict(analysis={}, model_provenance={}, band_request_resolution=resolution)
        fake = SimpleNamespace(auto_kpath_labelled=lambda *args: (np.zeros((10, 3)), {}, None, None),
            predict_bands=predict, validate_band_input=lambda *args, **kwargs: {'validated': True})
        parent = dict(lattice=(np.eye(3) * 5.4).tolist(), pbc=[True, True, True],
            sites=[dict(element='Si', frac=[0, 0, 0]), dict(element='Si', frac=[.25, .25, .25])],
            band_model_input={'physical_conditions': {'electron_count': 999}},
            selection_context={'electron_count': 999})
        original = deepcopy(parent)
        with tempfile.TemporaryDirectory(prefix='perfumer-candidate-basis-') as workspace, \
                patch.dict(sys.modules, band_infer=fake), patch.object(electronic_prior, 'lookup', return_value=None):
            result = generate_material_candidates(parent, workspace, dict(max_candidates=4, n_kpoints=10,
                substitutions=[{'from': 'Si', 'to': 'Ge'}]))
        self.assertEqual(counts, [8., 18., 18., 28.])
        self.assertEqual(result['candidate_count'], 4)
        self.assertEqual(parent, original)

    def test_fixed_ranks_survive_export_and_reexport(self):
        from result_exports import export_result
        values = np.sort(positive(), axis=-1).tolist()
        result = dict(eigenvalues_ev=deepcopy(values), raw_eigenvalues_ev=deepcopy(values),
            convention='vb', band_axis_semantics='fixed_global_energy_rank',
            spectral_contract={'selection_rule': 'fixed_global_energy_rank'},
            requested_band_indices=[list(range(7,19))], kpoints_frac=[[0,0,0],[.5,0,0]],
            kpath_x=[0,1], kpath_x_unit='1/Angstrom',
            band_request_resolution={'mode':'automatic','estimated':True})
        with tempfile.TemporaryDirectory(prefix='perfumer-fixed-export-') as workspace:
            for export_id in ['first','second']:
                result = export_result('predict_band_structure', result, workspace, export_id)
                saved = json.loads((Path(workspace)/'exports'/export_id/'ml_bands.json').read_text(encoding='utf-8'))
                self.assertEqual(saved['band_axis_semantics'], 'fixed_global_energy_rank')
                self.assertEqual(saved['requested_band_indices'], [list(range(7,19))])
                self.assertEqual(saved['raw_eigenvalues_ev'], values)
                self.assertIsNone(saved['analysis']['band_gap_ev'])
                self.assertFalse(saved['analysis']['eligible_for_gap_target'])
                self.assertEqual(saved['band_request_resolution'], {'mode':'automatic','estimated':True})


if __name__ == '__main__': unittest.main()
