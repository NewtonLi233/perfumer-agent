"""Worker routing tests with explicit mock library/model data; no inference or QE."""
from copy import deepcopy
import json
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import Mock, patch

APP = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(APP / 'python'))
import material_library
import worker
from structures import fingerprint, load_structure


def group(number, equivalent=()):
    def source(record):
        return {'record_id': record, 'record_number': record, 'mp_id': f'mp-{record}',
                'source_line': record, 'source_row_sha256': str(record).zfill(64),
                'engine': 'VASP', 'engine_verified': False, 'provenance_verified': True,
                'provenance': {'source_record': record}, 'query_to_library_atom_indices': [0, 1]}
    records = [source(record) for record in (number, *equivalent)]
    return {**records[0], 'equivalent_record_ids': [r['record_id'] for r in records],
            'equivalent_records': records}


def matched(*groups):
    return {'status': 'matched' if len(groups) == 1 else 'ambiguous', 'matches': list(groups),
            'reason': 'one_equivalent_input_group' if len(groups) == 1 else 'multiple_distinct_inputs'}


class WorkerLibraryGuards(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='perfumer-worker-library-test-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.run_number = 0
        self.structure = load_structure('Si')
        self.archived_structure = deepcopy(self.structure)
        self.archived_structure['sites'].reverse()
        self.archived_input = {
            'schema_version': 'perfumer-band-v4-model-input-v2',
            'structure': self.archived_structure,
            'band_request': {'energy_reference': 'fermi_zero'},
            'k_geometry': {'kpoints_fractional': [[i / 20., 0., 0.] for i in range(12)]}}
        self.verified_state = dict(schema_version=2, converged=True, engine='Quantum ESPRESSO pw.x',
            refinement_run=True, qe_ionic_converged=True, qe_job_done=True,
            qe_returncode=0, qe_runner_returncode=0, qe_cancelled=False, qe_timed_out=False,
            fmax_target_ev_per_A=.05, fmax_final_ev_per_A=.01,
            input_hash=fingerprint(self.structure), output_hash=fingerprint(self.structure))
        self.model_calls = []

    def invoke(self, params=None, lookup=None, state=None, final_structure=None, cancelled=False):
        self.run_number += 1
        ws = self.root / str(self.run_number)
        ws.mkdir()
        if state is not None:
            (ws / 'relaxation-state.json').write_text(json.dumps(state), encoding='utf-8')
            (ws / 'relaxed_structure.json').write_text(json.dumps(final_structure or self.structure), encoding='utf-8')
        cancel_file = ws / 'cancel'
        if cancelled:
            cancel_file.touch()
        job = {'workspace': str(ws), 'resultPath': str(ws / 'result.json'),
               'cancelPath': str(cancel_file), 'tool': 'predict_band_structure',
               'params': {'structure_spec': self.structure, **(params or {})}}
        job_path = ws / 'job.json'
        job_path.write_text(json.dumps(job), encoding='utf-8')
        self.lookup_mock = Mock(return_value=deepcopy(lookup if lookup is not None else matched(group(1))))
        self.input_mock = Mock(return_value=deepcopy(self.archived_input))

        def model(structure, **options):
            self.model_calls.append({'structure': deepcopy(structure), **deepcopy(options)})
            return {'input_structure': deepcopy(options['library_input']['structure']
                                                if options.get('library_input') else structure)}

        with patch.object(material_library, 'lookup_structure', self.lookup_mock), \
                patch.object(material_library, 'load_input', self.input_mock), \
                patch.dict(sys.modules, {'band_infer': types.SimpleNamespace(predict_bands=model),
                                         'result_exports': types.SimpleNamespace(export_result=lambda *args: None)}), \
                patch.object(sys, 'argv', ['worker.py', str(job_path)]):
            worker.main()
        return json.loads((ws / 'result.json').read_text(encoding='utf-8'))

    def test_matched_default_reuses_full_input_and_its_own_geometry(self):
        result = self.invoke()
        self.input_mock.assert_called_once_with(1)
        self.assertEqual(self.model_calls[-1]['library_input'], self.archived_input)
        self.assertEqual(result['input_structure'], self.archived_structure)
        self.assertEqual(result['structure_fingerprint'], fingerprint(self.archived_structure))
        self.assertTrue(result['material_library']['reused'])
        self.assertEqual(result['material_library']['selected_record']['mp_id'], 'mp-1')
        self.assertIn('MP/VASP', result['geometry_source'])
        self.assertNotIn('relaxation_verification', result)

    def test_explicit_qe_cannot_be_bypassed_by_a_match(self):
        with self.assertRaisesRegex(ValueError, 'No verified QE-relaxed'):
            self.invoke({'use_relaxed': True})
        self.assertEqual(self.model_calls, [])
        self.input_mock.assert_not_called()

    def test_incomplete_qe_evidence_still_blocks_even_with_library_match(self):
        for field, value in [('qe_job_done', False), ('qe_ionic_converged', False),
                             ('qe_cancelled', True), ('fmax_final_ev_per_A', .08)]:
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, 'verification evidence'):
                self.invoke({'use_relaxed': True}, state={**self.verified_state, field: value})
        self.assertEqual(self.model_calls, [])

    def test_verified_qe_keeps_saved_geometry_and_does_not_load_library_input(self):
        final = deepcopy(self.structure)
        final['sites'][0]['frac'][0] += .001
        state = {**self.verified_state, 'output_hash': fingerprint(final)}
        result = self.invoke({'use_relaxed': True}, state=state, final_structure=final)
        self.assertEqual(result['geometry_source'], 'QE-relaxed')
        self.assertEqual(result['input_structure'], final)
        self.assertEqual(result['relaxation_verification'], state)
        self.assertIsNone(self.model_calls[-1]['library_input'])
        self.input_mock.assert_not_called()
        self.assertFalse(result['material_library']['reused'])

    def test_tampered_final_qe_geometry_still_rejected(self):
        final = deepcopy(self.structure)
        final['sites'][0]['frac'][0] += .001
        with self.assertRaisesRegex(ValueError, 'changed after QE verification'):
            self.invoke({'use_relaxed': True}, state=self.verified_state, final_structure=final)
        self.assertEqual(self.model_calls, [])

    def test_stale_qe_input_still_rejected(self):
        state = {**self.verified_state, 'input_hash': 'different', 'output_hash': 'different'}
        with self.assertRaisesRegex(ValueError, 'differs from the saved QE'):
            self.invoke({'use_relaxed': True}, state=state)
        self.assertEqual(self.model_calls, [])

    def test_ambiguous_input_requires_a_record_choice(self):
        with self.assertRaisesRegex(ValueError, 'multiple different library inputs'):
            self.invoke(lookup=matched(group(1), group(3)))
        self.assertEqual(self.model_calls, [])
        self.input_mock.assert_not_called()

    def test_explicit_ambiguous_choice_loads_only_that_record(self):
        result = self.invoke({'library_record_id': 3}, lookup=matched(group(1), group(3)))
        self.input_mock.assert_called_once_with(3)
        self.assertEqual(result['material_library']['selected_record']['record_id'], 3)

    def test_duplicate_choice_retains_its_own_provenance(self):
        result = self.invoke({'library_record_id': 2}, lookup=matched(group(1, equivalent=(2,))))
        selected = result['material_library']['selected_record']
        self.assertEqual((selected['record_id'], selected['mp_id'], selected['source_line']), (2, 'mp-2', 2))
        self.assertEqual(selected['provenance'], {'source_record': 2})
        self.assertEqual(selected['equivalent_record_ids'], [1, 2])

    def test_mismatched_record_id_is_never_loaded(self):
        with self.assertRaisesRegex(ValueError, 'does not match this uploaded structure'):
            self.invoke({'library_record_id': 99})
        self.assertEqual(self.model_calls, [])
        self.input_mock.assert_not_called()

    def test_record_id_type_is_strict(self):
        for record in (True, '1', 1.0):
            with self.subTest(record=record), self.assertRaisesRegex(ValueError, 'must be an integer'):
                self.invoke({'library_record_id': record})

    def test_convention_override_is_not_silently_applied(self):
        with self.assertRaisesRegex(ValueError, 'differs from the stored input'):
            self.invoke({'convention': 'vb'})
        self.assertEqual(self.model_calls, [])

    def test_a_path_chosen_by_the_user_is_a_custom_prediction_not_a_changed_library_input(self):
        """The stored input keeps its own path: with another path or sampling the structure is predicted on its own."""
        for custom in ({'n_kpoints': 20}, {'kpath_frac': [[0., 0., 0.]]}, {'kpath': 'G-X'}):
            with self.subTest(custom=custom):
                result = self.invoke(custom)
                self.assertIsNone(self.model_calls[-1]['library_input'])
                self.assertEqual({key: self.model_calls[-1].get(key) for key in custom}, custom)
                self.assertFalse(result['material_library']['reused'])
                self.assertEqual(result['material_library']['reason'], 'custom_k_path')
                self.assertEqual(result['geometry_source'], 'unrelaxed input')
        # A record the user selected, or a required library input, is never replaced.
        for pinned in ({'library_record_id': 1}, {'library_mode': 'required'}):
            with self.subTest(pinned=pinned), self.assertRaisesRegex(ValueError, 'differs from the stored input'):
                self.invoke({'n_kpoints': 20, **pinned})

    def test_exact_original_convention_path_and_count_are_allowed(self):
        result = self.invoke({'convention': 'fermi', 'n_kpoints': 12,
                              'kpath_frac': self.archived_input['k_geometry']['kpoints_fractional']})
        self.assertTrue(result['material_library']['reused'])

    def test_mode_off_keeps_custom_inference_and_skips_library_read(self):
        path = [[0., 0., 0.], [.5, 0., 0.]]
        result = self.invoke({'library_mode': 'off', 'use_relaxed': False,
                              'convention': 'vb', 'n_kpoints': 20, 'kpath_frac': path})
        self.lookup_mock.assert_not_called()
        self.input_mock.assert_not_called()
        self.assertIsNone(self.model_calls[-1]['library_input'])
        self.assertEqual(self.model_calls[-1]['kpath_frac'], path)
        self.assertEqual(self.model_calls[-1]['convention'], 'vb')
        self.assertEqual(result['geometry_source'], 'unrelaxed input')

    def test_mode_off_and_record_id_are_conflicting(self):
        with self.assertRaisesRegex(ValueError, 'conflicts with library_mode=off'):
            self.invoke({'library_mode': 'off', 'library_record_id': 1})
        self.lookup_mock.assert_not_called()

    def test_qe_and_explicit_library_selection_are_conflicting(self):
        for custom in ({'library_record_id': 1}, {'library_mode': 'required'}):
            with self.subTest(custom=custom), self.assertRaisesRegex(ValueError, 'cannot replace a requested QE'):
                self.invoke({'use_relaxed': True, **custom}, state=self.verified_state)
        self.assertEqual(self.model_calls, [])

    def test_unmatched_default_predicts_the_supplied_structure(self):
        """Without a relaxation the structure is predicted as supplied; the relaxed one must be asked for."""
        unmatched = {'status': 'none', 'matches': [], 'reason': 'no_same_cell_match'}
        result = self.invoke(lookup=unmatched)
        self.assertEqual(result['geometry_source'], 'unrelaxed input')
        self.assertNotIn('relaxation_verification', result)
        self.assertIsNone(self.model_calls[-1]['library_input'])
        with self.assertRaisesRegex(ValueError, 'No verified QE-relaxed.*use_relaxed=false'):
            self.invoke({'use_relaxed': True}, lookup=unmatched)

    def test_unmatched_explicit_unrelaxed_input_retains_normal_prediction(self):
        result = self.invoke({'use_relaxed': False}, lookup={'status': 'none', 'matches': [], 'reason': 'no_same_cell_match'})
        self.assertEqual(result['geometry_source'], 'unrelaxed input')
        self.assertIsNone(self.model_calls[-1]['library_input'])
        self.input_mock.assert_not_called()

    def test_missing_library_does_not_block_explicit_normal_prediction(self):
        result = self.invoke({'use_relaxed': False}, lookup={'status': 'none', 'matches': [], 'reason': 'library_not_installed'})
        self.assertEqual(result['input_structure'], self.structure)
        self.assertFalse(result['material_library']['reused'])

    def test_required_library_unmatched_does_not_fall_back(self):
        with self.assertRaisesRegex(ValueError, 'No verified matching input'):
            self.invoke({'use_relaxed': False, 'library_mode': 'required'},
                        lookup={'status': 'none', 'matches': [], 'reason': 'no_same_cell_match'})
        self.assertEqual(self.model_calls, [])

    def test_cancelled_job_cannot_read_or_infer_library(self):
        with self.assertRaisesRegex(RuntimeError, 'cancelled'):
            self.invoke(cancelled=True)
        self.lookup_mock.assert_not_called()
        self.input_mock.assert_not_called()
        self.assertEqual(self.model_calls, [])


if __name__ == '__main__':
    unittest.main(verbosity=2)
