"""Exercise real worker/candidate/lineage request construction without QE or weights.

Only the neural forward is synthetic. The actual frozen encoder, request
validation, worker bridge, exports, and original-to-final lineage are used.
"""
from contextlib import ExitStack, redirect_stdout
from copy import deepcopy
import io
import json
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

import numpy as np
import torch

APP = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(APP / 'python'))
import band_infer as bi
# The fixtures below are small Si cells standing in for mocked predictions; the
# six-occupied-band check has its own test in test-band-analysis.py.
bi.require_six_occupied = lambda structure, conditions=None: (None, 6)
from band_input_v2 import ordered_structure
import worker
from relaxation_lineage import save_initial_structure, strict_geometry_sha256
from structures import fingerprint


def spin_only():
    return {'spin': {'representation': 'scalar', 'spin_orbit': False, 'noncollinear': False},
            'known_mask': {'spin': {'representation': True, 'spin_orbit': True, 'noncollinear': True}}}


def silicon():
    return {'lattice': [[0, 2.71545, 2.71545], [2.71545, 0, 2.71545], [2.71545, 2.71545, 0]],
            'pbc': [True] * 3,
            'sites': [{'element': 'Si', 'frac': [0, 0, 0]}, {'element': 'Si', 'frac': [.25, .25, .25]}]}


def prepared_wse2():
    # Geometry-only fixture matching the reported bulk-to-monolayer operation.
    # No user profile or session data is needed by this regression.
    return {'lattice': [[3.282, 0., 0.], [-1.641, 2.842295375220528, 0.], [0., 0., 23.341088]],
            'pbc': [True, True, False],
            'sites': [{'element': 'W', 'frac': [.333333, .666667, .5]},
                      {'element': 'Se', 'frac': [.666667, .333333, .5715709567608844]},
                      {'element': 'Se', 'frac': [.666667, .333333, .42842904323911557]}]}


class SyntheticForward:
    hermitian = type('Head', (), {})()

    def __init__(self):
        self.samples = []

    def forward_spectrum(self, sample):
        self.samples.append({k: v.clone() if isinstance(v, torch.Tensor) else deepcopy(v)
                             for k, v in sample.items()})
        return torch.arange(-6., 6.).repeat(1, len(sample['k_frac']), 1)


class StandardRequestEntryPoints(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='perfumer-standard-entry-')
        self.addCleanup(self.tmp.cleanup)
        self.ws = Path(self.tmp.name)
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(patch('material_library.lookup_structure', return_value={'status': 'none', 'reason': 'test'}))
        self.stack.enter_context(patch('electronic_prior.lookup', return_value=None))
        self.stack.enter_context(patch('training_band_context.lookup', return_value=None))
        self.model = SyntheticForward()
        self.schema = json.loads((bi.V2 / 'feature_schema.json').read_text(encoding='utf-8'))
        self.loader = self.stack.enter_context(patch.object(bi, 'load_model', return_value=(
            self.model, self.schema, {'provenance': {'test_forward': True}})))
        self.sequence = 0
        self.official = json.loads((APP / 'examples/band-v2/WSe2-request.json').read_text(encoding='utf-8'))

    def invoke(self, tool, structure, **params):
        self.sequence += 1
        result_path = self.ws / f'result-{self.sequence}.json'
        job = {'tool': tool, 'workspace': str(self.ws), 'resultPath': str(result_path),
               'params': {'structure_spec': deepcopy(structure), **deepcopy(params)}}
        path = self.ws / f'job-{self.sequence}.json'
        path.write_text(json.dumps(job), encoding='utf-8')
        with patch.object(sys, 'argv', ['worker', str(path)]), redirect_stdout(io.StringIO()):
            worker.main()
        return json.loads(result_path.read_text(encoding='utf-8'))

    def assert_target_electron_count(self, result, expected):
        request = result['model_input']
        pc = request['physical_conditions']
        self.assertEqual(pc['electron_count'], expected)
        self.assertIs(pc['known_mask']['electron_count'], True)
        self.assertEqual(result['band_request_resolution']['electron_count']['value'], expected)
        encoded = bi.encode_supported_input(request, self.schema)
        field = next(f for f in self.schema['global']['fields'] if f['name'] == 'electron_count')
        # Compare with explicitly disabling this feature; an unused metadata
        # number must not satisfy the regression.
        unknown = deepcopy(request)
        unknown['physical_conditions']['electron_count'] = None
        unknown['physical_conditions']['known_mask']['electron_count'] = False
        hidden = bi.encode_supported_input(unknown, self.schema)
        feature = slice(field['offset'], field['offset'] + field['width'])
        self.assertFalse(torch.equal(encoded['physics'][feature], hidden['physics'][feature]))

    def test_worker_preflight_and_predict_complete_partial_spin_conditions(self):
        st, pc = prepared_wse2(), spin_only()
        before = deepcopy((st, pc))
        checked = self.invoke('validate_band_input', st, physical_conditions=pc, n_kpoints=10)
        self.loader.assert_not_called()
        result = self.invoke('predict_band_structure', st, physical_conditions=pc, use_relaxed=False, n_kpoints=10)
        self.assert_target_electron_count(result, 24.)
        self.assertEqual(checked['input_conditions'], result['model_input']['physical_conditions'])
        self.assertEqual(result['geometry_source'], 'unrelaxed input')
        self.assertEqual(result['input_structure']['pbc'], [True, True, False])
        self.assertEqual(fingerprint(result['input_structure']), fingerprint(st))
        self.assertEqual(result['model_input']['structure']['crystal_system']['category'], 'hexagonal')
        self.assertIs(result['model_input']['structure']['crystal_system']['known_mask']['category'], True)
        self.assertFalse(result['band_request_resolution']['electron_count']['verified'])
        self.assertEqual((st, pc), before)

    def test_structure_only_fallback_encodes_estimate_and_keeps_uncertainty(self):
        result = self.invoke('predict_band_structure', silicon(), use_relaxed=False, n_kpoints=10)
        self.assert_target_electron_count(result, 8.)
        self.assertTrue(result['band_request_resolution']['clipped_low_rank_window'])
        self.assertFalse(result['band_request_resolution']['reference_verified'])
        self.assertTrue(result['analysis']['eligible_for_gap_target'])

    def test_explicit_ne_and_trained_cutoff_override_defaults(self):
        pc = spin_only()
        pc.update(electron_count=26., precision={'plane_wave_cutoff_ev': 600.})
        pc['known_mask'].update(electron_count=True, precision={'plane_wave_cutoff_ev': True})
        result = self.invoke('predict_band_structure', prepared_wse2(), physical_conditions=pc,
                             use_relaxed=False, n_kpoints=10)
        self.assert_target_electron_count(result, 26.)
        self.assertEqual(result['model_input']['physical_conditions']['precision']['plane_wave_cutoff_ev'], 600.)
        self.assertEqual(result['requested_band_indices'], [list(range(8, 20))])

    def test_explicit_selectors_still_get_a_complete_model_target_protocol(self):
        result = self.invoke('predict_band_structure', prepared_wse2(), use_relaxed=False, n_kpoints=10,
                             convention='vb', requested_band_indices=[list(range(7, 19))])
        self.assert_target_electron_count(result, 24.)
        self.assertEqual(result['requested_band_indices'], [list(range(7, 19))])
        self.assertEqual(len(self.model.samples), 1)

    def test_partial_unknown_ne_is_resolved_without_claiming_observation(self):
        pc = spin_only()
        pc['electron_count'] = None
        pc['known_mask']['electron_count'] = False
        result = self.invoke('predict_band_structure', prepared_wse2(), physical_conditions=pc,
                             use_relaxed=False, n_kpoints=10)
        self.assert_target_electron_count(result, 24.)
        self.assertFalse(result['band_request_resolution']['electron_count']['verified'])
        self.assertEqual(pc['electron_count'], None)
        self.assertIs(pc['known_mask']['electron_count'], False)

    def test_complete_explicit_request_is_not_filled_or_reclassified(self):
        request = deepcopy(self.official)
        request['physical_conditions'].pop('electron_count')
        request['physical_conditions']['known_mask']['electron_count'] = False
        request['structure']['crystal_system'].update(category=None, code=None,
            known_mask={'category': False, 'code': False})
        before = deepcopy(request)
        result = self.invoke('predict_band_structure', request, use_relaxed=False)
        self.assertEqual(result['model_input'], before)
        self.assertEqual(request, before)
        self.assertEqual(len(self.model.samples), 1)

    def test_conflicting_explicit_archive_override_rejects_before_forward(self):
        pc = deepcopy(self.official['physical_conditions'])
        pc['electron_count'] = 26.
        with self.assertRaisesRegex(ValueError, 'archived|replace'):
            self.invoke('predict_band_structure', self.official, physical_conditions=pc, use_relaxed=False)
        self.loader.assert_not_called()

    def test_monolayer_intent_preserves_complete_single_layer_archive(self):
        for option in ('monolayer', 'require_monolayer'):
            with self.subTest(option=option), patch.object(worker, 'prepare_monolayer',
                    side_effect=AssertionError('Implicit preparation replaced a complete request')):
                result = self.invoke('predict_band_structure', self.official,
                                     use_relaxed=False, **{option: True})
                self.assertEqual(result['model_input'], self.official)
                self.assertEqual(result['input_structure']['pbc'], [True]*3)
                self.assertNotIn('structure_preparation', result)
        self.assertFalse((self.ws/'prepared').exists())

    def test_monolayer_intent_rejects_complete_bulk_before_preparation(self):
        request = deepcopy(self.official)
        # Two disconnected periodic copies of the slab, still a complete
        # request: monolayer intent must not silently select one of them.
        st = request['structure']
        st['lattice']['matrix'][2][2] *= 2
        original_sites = deepcopy(st['sites'])
        st['sites'] = []
        for shift in (0., .5):
            for site in original_sites:
                site['abc'][2] = site['abc'][2] % 1.
                copy = deepcopy(site)
                copy['abc'][2] = site['abc'][2]/2 + shift
                st['sites'].append(copy)
        pc = request['physical_conditions']
        pc['electron_count'] = 48.
        pc['spin']['initial_moments_mu_b'] *= 2
        pc['pseudopotentials']['by_site'] *= 2
        pc['known_mask']['pseudopotentials']['by_site'] *= 2
        request['band_request']['requested_band_indices'] = [list(range(19, 31))]
        reciprocal = 2*np.pi*np.linalg.inv(st['lattice']['matrix']).T
        request['k_geometry']['reciprocal_lattice_inv_angstrom'] = reciprocal.tolist()
        request['k_geometry']['kpoints_cartesian_inv_angstrom'] = (
            np.asarray(request['k_geometry']['kpoints_fractional']) @ reciprocal).tolist()
        bi.encode_supported_input(request, self.schema)
        with patch.object(worker, 'prepare_monolayer', side_effect=AssertionError('Implicit preparation ran')):
            with self.assertRaisesRegex(ValueError, 'complete band input.*single layer'):
                self.invoke('predict_band_structure', request, use_relaxed=False, require_monolayer=True)
        self.loader.assert_not_called()
        self.assertFalse((self.ws/'prepared').exists())

    def test_explicit_archive_vacuum_constraint_is_checked_without_rewriting(self):
        with patch.object(worker, 'prepare_monolayer', side_effect=AssertionError('Archive geometry changed')):
            accepted = self.invoke('predict_band_structure', self.official, use_relaxed=False,
                                   require_monolayer=True, vacuum_A=12.)
            self.assertEqual(accepted['model_input'], self.official)
            with self.assertRaisesRegex(ValueError, 'explicit vacuum_A constraint.*prepare_structure'):
                self.invoke('predict_band_structure', self.official, use_relaxed=False,
                            require_monolayer=True, vacuum_A=30.)
        self.assertEqual(self.loader.call_count, 1)
        self.assertFalse((self.ws/'prepared').exists())
        self.assertFalse((self.ws/'result-2.json').exists())

    def test_relax_entry_keeps_original_archive_for_lineage_without_using_target_physics(self):
        seen = []
        def relax(structure, **kwargs):
            seen.append((deepcopy(structure), deepcopy(kwargs)))
            # Exercise the real full-precision original persistence hook that
            # relax_infer calls before its actual scientific computation.
            saved = save_initial_structure(self.ws, structure)
            return {'input_structure': deepcopy(structure), 'converged': False, 'lineage': saved}
        fake = types.SimpleNamespace(relax_structure=relax)
        with patch.dict(sys.modules, {'relax_infer': fake}), \
                patch('result_exports.export_result'), \
                patch.object(worker, 'prepare_monolayer', side_effect=AssertionError('Archive geometry changed')):
            result = self.invoke('relax_structure', self.official, require_monolayer=True)
        saved = json.loads((self.ws/'relaxation-input.json').read_text(encoding='utf-8'))
        self.assertEqual(saved['band_model_input'], self.official)
        self.assertEqual(result['input_structure'], saved)
        self.assertEqual(seen[0][1]['ai_steps'], 100)
        self.assertEqual(seen[0][1]['fmax'], .05)
        self.assertNotIn('physical_conditions', seen[0][1])
        self.assertEqual(fingerprint(saved), fingerprint(ordered_structure(self.official)))

    def test_candidate_substitutions_rebuild_target_conditions_for_each_composition(self):
        parent_request = deepcopy(self.official)
        st = silicon()
        parent_request['structure']['lattice'] = {'matrix': st['lattice'], 'pbc': st['pbc']}
        reciprocal = 2 * np.pi * np.linalg.inv(st['lattice']).T
        parent_request['k_geometry']['reciprocal_lattice_inv_angstrom'] = reciprocal.tolist()
        parent_request['k_geometry']['kpoints_cartesian_inv_angstrom'] = (
            np.asarray(parent_request['k_geometry']['kpoints_fractional']) @ reciprocal).tolist()
        parent_request['structure']['sites'] = [
            {'abc': s['frac'], 'species': [{'element': s['element'], 'occu': 1.}]} for s in st['sites']]
        pc = parent_request['physical_conditions']
        pc['electron_count'] = 8.
        pc['spin']['initial_moments_mu_b'] = [1., 1.]
        pc['pseudopotentials']['by_site'] = pc['pseudopotentials']['by_site'][:2]
        pc['known_mask']['pseudopotentials']['by_site'] = pc['known_mask']['pseudopotentials']['by_site'][:2]
        parent_request['band_request']['requested_band_indices'] = [list(range(1, 13))]
        parent = {**ordered_structure(parent_request), 'band_model_input': parent_request,
                  'selection_context': {'electron_count': 999., 'verified': True}}
        original = deepcopy(parent)
        for mode in ('archived_parent', 'geometry_with_partial_conditions'):
            with self.subTest(mode=mode):
                supplied = deepcopy(parent)
                arguments = {}
                if mode == 'geometry_with_partial_conditions':
                    supplied.pop('band_model_input')
                    arguments['physical_conditions'] = spin_only()
                result = self.invoke('generate_material_candidates', supplied, max_candidates=4, n_kpoints=10,
                                     substitutions=[{'from': 'Si', 'to': 'Ge'}], **arguments)
                self.assertEqual(result['candidate_count'], 4)
                counts = []
                for candidate in result['candidates']:
                    self.assertEqual(candidate['screen_status'], 'predicted')
                    self.assertNotIn('band_model_input', candidate['structure'])
                    self.assertNotIn('selection_context', candidate['structure'])
                    self.assertFalse(candidate['provenance']['qe_verified'])
                    structure_path = self.ws / candidate['structure_path']
                    bands = json.loads(structure_path.with_name(structure_path.stem + '-bands.json').read_text(encoding='utf-8'))
                    ne = bands['band_request_resolution']['electron_count']['value']
                    self.assert_target_electron_count(bands, ne)
                    counts.append(ne)
                    self.assertFalse(bands['band_request_resolution']['model_basis']['inheritance_verified'])
                self.assertEqual(counts, [8., 18., 18., 28.])
        self.assertEqual(parent, original)

    def saved_relaxation(self):
        original = {'lattice': (np.eye(3)*4).tolist(), 'pbc': [True]*3,
                    'sites': [{'element': 'Zn', 'frac': [0.,0.,0.]}, {'element': 'Se', 'frac': [.25,.25,.25]}]}
        final = deepcopy(original)
        final['sites'][1]['frac'][0] += .0001
        state = dict(schema_version=3, converged=True, engine='Quantum ESPRESSO pw.x',
                     refinement_run=True, qe_ionic_converged=True, qe_job_done=True,
                     qe_returncode=0, qe_runner_returncode=0, qe_cancelled=False, qe_timed_out=False,
                     fmax_target_ev_per_A=.05, fmax_final_ev_per_A=.01,
                     input_hash=fingerprint(original), output_hash=fingerprint(final),
                     **save_initial_structure(self.ws, original), output_geometry_sha256=strict_geometry_sha256(final))
        (self.ws/'relaxation-state.json').write_text(json.dumps(state), encoding='utf-8')
        (self.ws/'relaxed_structure.json').write_text(json.dumps(final), encoding='utf-8')
        actual = {'source': 'qe_final_xml', 'verified': True, 'electron_count': 26., 'spin_channels': 1,
                  'structure_fingerprint': fingerprint(final), 'physical_conditions': {
                      'electron_count': 26., 'precision': {'charge_density_cutoff_ev': 7619.},
                      'known_mask': {'electron_count': True, 'precision': {'charge_density_cutoff_ev': True}}}}
        return original, final, actual

    def test_verified_lineage_training_template_and_actual_qe_remain_separate(self):
        original, final, actual = self.saved_relaxation()
        target = deepcopy(self.official['physical_conditions'])
        target['electron_count'] = 18.
        target['precision']['plane_wave_cutoff_ev'] = 600.
        target['spin']['initial_moments_mu_b'] = [1., 1.]
        target['pseudopotentials']['by_site'] = target['pseudopotentials']['by_site'][:2]
        target['known_mask']['pseudopotentials']['by_site'] = target['known_mask']['pseudopotentials']['by_site'][:2]
        prior = {'source': 'internal_electronic_prior', 'verified': True, 'electron_count': 18.,
                 'spin_channels': 1, 'convention': 'vb', 'occupied_bands': [9],
                 'training_physical_conditions': target, 'structure_fingerprint': fingerprint(original),
                 'rank_evidence': 'audited_fixed_global_rank_metadata',
                 'evidence': {'record_ids': [1], 'source_sha256': '0'*64}}
        with patch('training_band_context.lookup', return_value=prior), \
                patch('qe_band_context.load_qe_band_context', return_value=actual):
            result = self.invoke('predict_band_structure', original, physical_conditions=spin_only(),
                                 use_relaxed=True, n_kpoints=10)
        self.assert_target_electron_count(result, 18.)
        self.assertEqual(result['qe_electronic_evidence'], actual)
        self.assertEqual(result['model_input']['physical_conditions']['precision']['plane_wave_cutoff_ev'], 600.)
        self.assertNotIn('charge_density_cutoff_ev', result['model_input']['physical_conditions']['precision'])
        self.assertEqual(fingerprint(result['input_structure']), fingerprint(final))
        self.assertTrue(result['relaxation_lineage']['verified'])
        self.assertTrue(result['band_request_resolution']['model_basis']['inheritance_verified'])
        self.assertEqual(result['requested_band_indices'], [list(range(4, 16))])
        self.assertTrue(result['analysis']['eligible_for_gap_target'])

    def test_qe_only_evidence_does_not_supply_model_electrons(self):
        original, _, actual = self.saved_relaxation()
        with patch('qe_band_context.load_qe_band_context', return_value=actual):
            result = self.invoke('predict_band_structure', original, physical_conditions=spin_only(),
                                 use_relaxed=True, n_kpoints=10)
        self.assert_target_electron_count(result, 18.)
        self.assertEqual(result['qe_electronic_evidence']['electron_count'], 26.)
        self.assertFalse(result['band_request_resolution']['model_basis']['inheritance_verified'])
        self.assertFalse(result['band_request_resolution']['electron_count']['verified'])


if __name__ == '__main__':
    torch.set_num_threads(1)
    unittest.main(verbosity=2)
