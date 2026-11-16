"""Band-gap analysis and actual candidate scoring functions; predictor isolated by mock."""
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


def path_bands():
    """Five k points G-X-L; VBM at G (band 12), CBM at the midpoint of X-L (band 13)."""
    rows = []
    for top, bottom in [(0, 2.0), (-.4, 1.6), (-.5, 1.3), (-.6, 1.0), (-.3, 1.4)]:
        rows.append([top - 5, top - 4, top - 3, top - 2, top - 1, top, bottom, bottom + 1, bottom + 2, bottom + 3, bottom + 4, bottom + 5])
    return np.asarray([rows], dtype=float)


KPATH = {'labels': {'G': [0], 'X': [2], 'L': [4]}, 'x': [0, .5, 1, 1.5, 2], 'breaks': [],
         'kpoints': [[0, 0, 0], [.25, 0, .25], [.5, 0, .5], [.5, .25, .5], [.5, .5, .5]]}
RANKS = [list(range(7, 19))]


class BandAnalysis(unittest.TestCase):
    def test_indirect_gap_reports_bands_points_and_direct_gap(self):
        pred = path_bands(); before = pred.copy()
        a = analyse_bands(pred, 'vb', RANKS, KPATH)
        self.assertEqual(a['schema_version'], 'perfumer-band-analysis-v4')
        self.assertAlmostEqual(a['band_gap_ev'], 1.0)
        self.assertEqual(a['gap_type'], 'indirect')
        self.assertEqual(a['vbm']['band'], 12); self.assertEqual(a['vbm']['point'], 'Γ')
        self.assertEqual(a['cbm']['band'], 13); self.assertEqual(a['cbm']['between'], ['X', 'L']); self.assertEqual(a['cbm']['fraction'], .5)
        self.assertAlmostEqual(a['direct_gap_ev'], 1.6); self.assertEqual(a['direct_gap_at']['k_index'], 3)
        self.assertEqual((a['direct_gap_at']['valence_band'], a['direct_gap_at']['conduction_band']), (12, 13))
        self.assertEqual(a['electronic_character'], 'semiconductor')
        self.assertAlmostEqual(a['absorption_edge_nm'], 1239.84198)
        self.assertTrue(a['eligible_for_gap_target']); self.assertFalse(a['is_metallic_by_prediction'])
        self.assertEqual(a['occupied_bands'], 12)
        np.testing.assert_array_equal(pred, before)

    def test_direct_gap_and_unsorted_columns(self):
        a = analyse_bands(positive(), 'vb')
        self.assertEqual(a['band_gap_ev'], 1); self.assertEqual(a['gap_type'], 'direct')
        self.assertEqual(a['vbm']['band'], 5); self.assertEqual(a['cbm']['band'], 7)

    def test_overlap_is_a_zero_gap_metal(self):
        pred = positive(); pred[0, 1, 4] = 1.25
        a = analyse_bands(pred, 'vb')
        self.assertEqual(a['band_edge_separation_ev'], -.25)
        self.assertEqual(a['band_gap_ev'], 0); self.assertEqual(a['band_overlap_ev'], .25)
        self.assertTrue(a['is_metallic_by_prediction']); self.assertIsNone(a['gap_type'])
        self.assertEqual(a['electronic_character'], 'semimetal_or_metal')

    def test_near_zero_counts_as_no_gap(self):
        for gap in [-5e-7, 0, 5e-7]:
            pred = positive(); pred[0, 0, 6] = gap
            self.assertEqual(analyse_bands(pred, 'vb')['electronic_character'], 'semimetal_or_metal')

    def test_spin_channels_and_fermi_level(self):
        pred = np.concatenate([path_bands(), path_bands() + .5])
        a = analyse_bands(pred, 'vb', RANKS * 2, KPATH)
        self.assertAlmostEqual(a['band_gap_ev'], .5)       # spin-down VBM (0.5) to spin-up CBM (1.0)
        self.assertEqual((a['vbm']['spin'], a['cbm']['spin']), (1, 0))
        self.assertEqual([round(spin['band_gap_ev'], 6) for spin in a['spin_channels']], [1.0, 1.0])
        metal = path_bands() - .1; metal[0, :, 6] -= 1.8
        fermi = analyse_bands(metal, 'fermi', RANKS, KPATH)
        self.assertEqual(fermi['bands_crossing_fermi'], [13]); self.assertTrue(fermi['is_metallic_by_prediction'])
        self.assertEqual(fermi['electronic_character'], 'metal'); self.assertEqual(fermi['band_gap_ev'], 0)
        gapped = analyse_bands(path_bands() - .1, 'fermi', RANKS, KPATH)
        self.assertAlmostEqual(gapped['band_gap_ev'], 1.0); self.assertEqual(gapped['vbm']['band'], 12)

    def test_candidate_ranking_uses_band_gaps(self):
        good = positive(); overlap = good.copy(); overlap[0, 1, 4] = 1.25
        arrays = [overlap, good, good.copy()]; arrays[2][:, :, 6:] += .4
        original = [value.copy() for value in arrays]
        calls = []
        def predict(*args, **kwargs):
            index = len(calls) % 3; calls.append(index)
            return dict(analysis=analyse_bands(arrays[index], 'vb'), model_provenance={})
        fake = SimpleNamespace(auto_path=lambda *args: (np.zeros((10, 3)), {}, None, []),
            predict_bands=predict, validate_band_input=lambda *args, **kwargs: {'validated': True})
        structure = dict(lattice=(np.eye(3) * 5.4).tolist(), pbc=[True, True, True],
                         sites=[dict(element='Si', frac=[0, 0, 0]), dict(element='Si', frac=[.25, .25, .25])])
        before = deepcopy(structure)
        with tempfile.TemporaryDirectory(prefix='perfumer-band-analysis-') as workspace, patch.dict(sys.modules, band_infer=fake):
            result = generate_material_candidates(structure, workspace, dict(max_candidates=3, n_kpoints=10,
                convention='vb', requested_band_indices=[list(range(1,13))], isotropic_strains=[0, .01, .02], target_band_gap_ev=1.))
            self.assertEqual([item['candidate_id'] for item in result['screening']], ['candidate-02', 'candidate-03', 'candidate-01'])
            self.assertEqual(result['screening'][0]['target_gap_error_ev'], 0)
            self.assertTrue(all(item['target_eligible'] for item in result['screening']))
            self.assertEqual(result['screening'][2]['target_gap_error_ev'], 1)
            self.assertEqual(result['candidates'][0]['formula'], 'Si')
            metallic = generate_material_candidates(structure, workspace, dict(max_candidates=3, n_kpoints=10,
                convention='vb', requested_band_indices=[list(range(1,13))], isotropic_strains=[0, .01, .02], target_metallic=True))
            self.assertEqual(metallic['screening'][0]['candidate_id'], 'candidate-01')
            self.assertTrue(metallic['screening'][0]['target_metallicity_match'])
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
        fake = SimpleNamespace(auto_path=lambda *args: (np.zeros((10, 3)), {}, None, []),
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
                self.assertEqual(saved['analysis']['band_gap_ev'], 1)
                self.assertTrue(saved['analysis']['eligible_for_gap_target'])
                self.assertEqual((saved['analysis']['vbm']['band'], saved['analysis']['cbm']['band']), (12, 13))
                self.assertEqual(saved['band_request_resolution'], {'mode':'automatic','estimated':True})


    def test_cells_need_six_occupied_bands(self):
        from band_autoselect import require_six_occupied
        fcc = lambda a: [[0, a / 2, a / 2], [a / 2, 0, a / 2], [a / 2, a / 2, 0]]
        si = dict(lattice=fcc(5.431), sites=[dict(element='Si', frac=[0, 0, 0]), dict(element='Si', frac=[.25, .25, .25])])
        with self.assertRaisesRegex(ValueError, r'BAND_CELL_TOO_SMALL: this Si2 cell has 8 valence electrons, which fill 4 bands'):
            require_six_occupied(si)
        gaas = dict(lattice=fcc(5.653), sites=[dict(element='Ga', frac=[0, 0, 0]), dict(element='As', frac=[.25, .25, .25])])
        self.assertEqual(require_six_occupied(gaas), (18.0, 9))

    def test_candidate_formulas_follow_electronegativity(self):
        from structures import chemical_formula
        self.assertEqual(chemical_formula(['As', 'Ga', 'As', 'Ga']), 'GaAs')
        self.assertEqual(chemical_formula(['Ga', 'As', 'Ga', 'P']), 'Ga2AsP')
        self.assertEqual(chemical_formula(['Ge', 'Si']), 'GeSi')      # nearly equal electronegativities stay alphabetical
        self.assertEqual(chemical_formula(['Se', 'Se', 'W']), 'WSe2')


if __name__ == '__main__': unittest.main()
