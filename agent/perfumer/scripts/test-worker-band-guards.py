"""Worker failure propagation and QE evidence gates, with explicit mock band output.

No model inference is performed. Real wrong-checkpoint checks are separately in
test-band-lr1e4.py; here the worker must preserve such a failure as a failed job.
"""
from copy import deepcopy
import json
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

APP = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(APP / 'python'))
import worker
from structures import fingerprint, load_structure


class WorkerGuards(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='perfumer-lr1e4-worker-')
        self.addCleanup(self.tmp.cleanup)
        self.ws = Path(self.tmp.name)
        self.structure = load_structure('Si')
        self.structure['sites'][1]['frac'][0] = .24999992928934375
        self.state = dict(schema_version=2, converged=True, engine='Quantum ESPRESSO pw.x',
            refinement_run=True, qe_ionic_converged=True, qe_job_done=True,
            qe_returncode=0, qe_runner_returncode=0, qe_cancelled=False, qe_timed_out=False,
            fmax_target_ev_per_A=.05, fmax_final_ev_per_A=.01,
            input_hash=fingerprint(self.structure), output_hash=fingerprint(self.structure))

    def invoke(self, state=None, cancelled=False, band_error=None, use_relaxed=True):
        (self.ws / 'relaxation-state.json').write_text(json.dumps(state or self.state), encoding='utf-8')
        (self.ws / 'relaxed_structure.json').write_text(json.dumps(self.structure), encoding='utf-8')
        cancel = self.ws / 'cancel'
        if cancelled:
            cancel.touch()
        job = dict(workspace=str(self.ws), resultPath=str(self.ws / 'result.json'),
            cancelPath=str(cancel), tool='predict_band_structure',
            params=dict(structure_spec=self.structure, use_relaxed=use_relaxed))
        path = self.ws / 'job.json'
        path.write_text(json.dumps(job), encoding='utf-8')
        def mocked_predict(structure, **kwargs):
            if band_error:
                raise band_error
            return dict(input_structure=deepcopy(structure), eigenvalues_ev=[[[0.] * 12]],
                kpoints_frac=[[0., 0., 0.]], kpath_x=[0.], band_ids=list(range(12)))
        with patch.dict(sys.modules, {'band_infer': types.SimpleNamespace(predict_bands=mocked_predict)}), \
                patch.object(sys, 'argv', ['worker', str(path)]):
            worker.main()
        return json.loads((self.ws / 'result.json').read_text(encoding='utf-8'))

    def test_complete_evidence_allows_exact_geometry_and_provenance(self):
        result = self.invoke()
        self.assertEqual(result['geometry_source'], 'QE-relaxed')
        self.assertEqual(result['relaxation_verification'], self.state)
        self.assertEqual(fingerprint(result['input_structure']), self.state['output_hash'])
        self.assertEqual(result['input_structure']['sites'][1]['frac'][0], .24999992928934375)

    def test_incomplete_or_failed_qe_evidence_cannot_export_success(self):
        changes = [('schema_version', 1), ('refinement_run', False), ('qe_ionic_converged', False),
            ('qe_job_done', False), ('qe_returncode', 1), ('qe_runner_returncode', 1),
            ('qe_cancelled', True), ('qe_timed_out', True), ('fmax_final_ev_per_A', .051),
            ('fmax_final_ev_per_A', None), ('fmax_final_ev_per_A', float('nan')),
            ('fmax_target_ev_per_A', None), ('fmax_target_ev_per_A', 0.)]
        for key, value in changes:
            with self.subTest(field=key, value=value):
                state = dict(self.state, **{key: value})
                with self.assertRaisesRegex(ValueError, 'verification evidence'):
                    self.invoke(state=state)
                self.assertFalse((self.ws / 'result.json').exists())
                self.assertFalse((self.ws / 'exports').exists())

    def test_cancelled_worker_never_loads_or_exports_band(self):
        with self.assertRaisesRegex(RuntimeError, 'cancelled'):
            self.invoke(cancelled=True)
        self.assertFalse((self.ws / 'result.json').exists())
        self.assertFalse((self.ws / 'exports').exists())

    def test_loader_failure_is_not_reported_as_success(self):
        with self.assertRaisesRegex(ValueError, 'SHA256 mismatch'):
            self.invoke(use_relaxed=False, band_error=ValueError('Band checkpoint SHA256 mismatch (MOCK)'))
        self.assertFalse((self.ws / 'result.json').exists())
        self.assertFalse((self.ws / 'exports').exists())

    def test_direct_band_is_labelled_input_geometry(self):
        result = self.invoke(use_relaxed=False)
        self.assertEqual(result['geometry_source'], 'unrelaxed input')
        self.assertNotIn('relaxation_verification', result)


if __name__ == '__main__':
    unittest.main(verbosity=2)
