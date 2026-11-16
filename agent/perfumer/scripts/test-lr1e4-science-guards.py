"""Isolated logic tests with explicit mock calculators/QE; no model or QE runs."""
import contextlib
from copy import deepcopy
import csv
import io
import json
import hashlib
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

import numpy as np
from ase import Atoms
from ase.calculators.calculator import Calculator, all_changes
from ase.calculators.singlepoint import SinglePointCalculator
from ase.io import write

APP = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(APP / 'python'))
import qe_infer
import relax_infer
import worker
from structures import fingerprint, load_structure, to_structure, to_atoms
from result_exports import export_result
from model_assets import ModelAssetError


class ZeroForce(Calculator):
    implemented_properties = ['energy', 'forces']
    z_table = types.SimpleNamespace(zs=[13])

    def __init__(self, **kwargs):
        super().__init__()

    def calculate(self, atoms=None, properties=None, system_changes=all_changes):
        super().calculate(atoms, properties, system_changes)
        self.results = dict(energy=0., forces=np.zeros((len(atoms), 3)))


class ScienceGuards(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='perfumer-lr1e4-logic-')
        self.addCleanup(self.temp.cleanup)
        self.ws = Path(self.temp.name)
        config_root = self.ws / 'mock-qe-config'
        config_root.mkdir()
        pseudo = b'synthetic pseudopotential for mocked launcher only'
        metadata = {}
        for symbol in ('Al', 'Si'):
            (config_root / (symbol + '.UPF')).write_bytes(pseudo)
            metadata[symbol] = dict(filename=symbol + '.UPF', md5=hashlib.md5(pseudo).hexdigest(), cutoff_wfc=30, cutoff_rho=240)
        (config_root / 'metadata.json').write_text(json.dumps(metadata))
        config = dict(pseudo_directory=str(config_root), pseudo_metadata=str(config_root / 'metadata.json'),
            kspacing_inverse_A=.3, soc=False, occupations='smearing', smearing='mv', degauss_ry=.02,
            nstep=100, timeout_seconds=120, etot_conv_thr_ry=1e-5, conv_thr_ry=1e-8,
            electron_maxstep=100, mixing_beta=.3, wsl_distribution='unused', mpi_ranks=1)
        (config_root / 'qe-config.json').write_text(json.dumps(config))
        config_patch = patch.object(qe_infer, 'ROOT', config_root)
        config_patch.start()
        self.addCleanup(config_patch.stop)
        self.slab = to_structure(Atoms('Al', cell=np.diag([3., 3., 25.]),
            scaled_positions=[[.25, .25, .25]], pbc=[True, True, False]))

    def test_periodic_translations_share_fingerprint(self):
        other = deepcopy(self.slab)
        other['sites'][0]['frac'][0] += 1
        self.assertEqual(fingerprint(other), fingerprint(self.slab))

    def test_nonperiodic_translation_changes_fingerprint(self):
        other = deepcopy(self.slab)
        other['sites'][0]['frac'][2] += 1
        self.assertNotEqual(fingerprint(other), fingerprint(self.slab))

    def test_pbc_changes_fingerprint(self):
        other = deepcopy(self.slab)
        other['pbc'][2] = True
        self.assertNotEqual(fingerprint(other), fingerprint(self.slab))

    def invoke_band(self, structure, use_relaxed=True):
        # The guards protect a prediction that asks for the relaxed geometry; without the request the
        # worker uses a verified relaxation when there is one and the supplied structure otherwise.
        job = dict(workspace=str(self.ws), tool='predict_band_structure',
                   params=dict(structure_spec=structure, use_relaxed=use_relaxed), resultPath=str(self.ws / 'result.json'))
        path = self.ws / 'job.json'
        path.write_text(json.dumps(job), encoding='utf-8')
        with patch.object(sys, 'argv', ['worker', str(path)]):
            return worker.main()

    def saved_mock_state(self, converged=True):
        state = dict(schema_version=2, converged=converged, engine='Quantum ESPRESSO pw.x',
            refinement_run=True, fmax_target_ev_per_A=.05, fmax_final_ev_per_A=.01,
            qe_ionic_converged=True, qe_job_done=True, qe_returncode=0, qe_runner_returncode=0,
            qe_cancelled=False, qe_timed_out=False,
            input_hash=fingerprint(self.slab), output_hash=fingerprint(self.slab))
        (self.ws / 'relaxation-state.json').write_text(json.dumps(state), encoding='utf-8')
        (self.ws / 'relaxed_structure.json').write_text(json.dumps(self.slab), encoding='utf-8')

    def test_nonperiodic_stale_geometry_blocked_before_inference(self):
        self.saved_mock_state()
        other = deepcopy(self.slab)
        other['sites'][0]['frac'][2] += 1
        with self.assertRaisesRegex(ValueError, 'differs'):
            self.invoke_band(other)

    def test_unconverged_state_blocks_band(self):
        self.saved_mock_state(converged=False)
        with self.assertRaisesRegex(ValueError, 'not converged'):
            self.invoke_band(self.slab)

    def test_modified_saved_geometry_blocks_band(self):
        self.saved_mock_state()
        other = deepcopy(self.slab)
        other['sites'][0]['frac'][2] += 1
        (self.ws / 'relaxed_structure.json').write_text(json.dumps(other), encoding='utf-8')
        with self.assertRaisesRegex(ValueError, 'changed after QE'):
            self.invoke_band(self.slab)

    def mock_relax(self, mode):
        failed = dict(converged=False, structure=load_structure('Al'), trajectory=[],
            fmax_final_ev_per_A=None, energy_change_ev=None, artifacts={},
            energy_initial_ev=None, energy_final_ev=None, steps=0, error='MOCK QE failure')
        with patch.dict(sys.modules, {'mace.calculators': types.SimpleNamespace(MACECalculator=ZeroForce)}), \
                patch.object(relax_infer, 'mace_calculator', return_value=ZeroForce()), \
                patch.object(relax_infer, 'relax_qe', return_value=failed), \
                patch.object(relax_infer, 'relax_model_provenance', return_value={'test_double': True}), \
                contextlib.redirect_stdout(io.StringIO()):
            return relax_infer.relax_structure(load_structure('Al'), workspace=self.ws,
                                              ai_steps=100, ai_step_mode=mode)

    def test_fixed_mode_records_100_actual_steps(self):
        result = self.mock_relax('fixed')
        self.assertEqual(result['phases'][0]['steps'], 100)
        self.assertEqual([row['step'] for row in result['trajectory']], list(range(101)))
        self.assertFalse(result['converged'])
        self.assertFalse((self.ws / 'relaxed_structure.json').exists())

    def test_budget_mode_stops_when_force_is_already_zero(self):
        result = self.mock_relax('budget')
        self.assertEqual(result['phases'][0]['steps'], 0)
        self.assertEqual(len(result['trajectory']), 1)
        self.assertFalse(result['converged'])

    def test_cancel_before_loading_or_writing(self):
        cancel = self.ws / 'cancel'
        cancel.touch()
        with self.assertRaisesRegex(RuntimeError, 'cancelled'):
            relax_infer.relax_structure(load_structure('Si'), workspace=self.ws, cancel_file=cancel)
        self.assertFalse((self.ws / 'relaxation-state.json').exists())

    def test_missing_pseudopotential_fails_before_qe(self):
        structure = to_structure(Atoms('Og', cell=np.eye(3) * 5, pbc=True))
        with self.assertRaisesRegex(ValueError, 'pseudopotential.*Og'):
            qe_infer.relax_qe(structure, self.ws)
        self.assertFalse((self.ws / 'qe').exists())

    def test_wrong_relax_checkpoint_hash_fails(self):
        path = self.ws / 'wrong.model'
        path.write_bytes(b'not the deployed model')
        with patch.object(relax_infer, 'RELAX_MODEL', path), self.assertRaisesRegex(ModelAssetError, 'SHA256 does not match'):
            relax_infer.relax_model_provenance()

    def test_relax_model_unsupported_element_fails_before_optimizer(self):
        with patch.dict(sys.modules, {'mace.calculators': types.SimpleNamespace(MACECalculator=ZeroForce)}), \
                patch.object(relax_infer, 'mace_calculator', return_value=ZeroForce()), \
                patch.object(relax_infer, 'relax_model_provenance', return_value={'test_double': True}), \
                contextlib.redirect_stdout(io.StringIO()), self.assertRaisesRegex(ValueError, 'does not support: Si'):
            relax_infer.relax_structure(load_structure('Si'), workspace=self.ws)

    def test_resume_cannot_change_input_structure(self):
        (self.ws / 'ai-state.json').write_text(json.dumps(dict(input_hash=fingerprint(load_structure('Al')),
            structure=load_structure('Al'))), encoding='utf-8')
        with patch.dict(sys.modules, {'mace.calculators': types.SimpleNamespace(MACECalculator=ZeroForce)}), \
                self.assertRaisesRegex(ValueError, 'structure differs'):
            relax_infer.relax_structure(load_structure('Si'), workspace=self.ws, continue_relax=True)

    def mock_qe(self, force=.01, cancelled=False, cell_delta=0., energy=-1.):
        structure = load_structure('Al')
        frame = to_atoms(structure)
        frame.cell[0, 0] += cell_delta
        frame.calc = SinglePointCalculator(frame, energy=energy,
                                           forces=np.tile([force, 0, 0], (len(frame), 1)))
        def launch(*args, **kwargs):
            folder = next((self.ws / 'qe').iterdir())
            (folder / 'qe.out').write_text('bfgs converged in 1 scf cycles and 0 bfgs steps\nJOB DONE.\n')
            (folder / 'runner-status.json').write_text(json.dumps(dict(returncode=0, cancelled=cancelled, timed_out=False)))
            return types.SimpleNamespace(stdout=[], wait=lambda: 0)
        with patch.object(qe_infer.subprocess, 'Popen', side_effect=launch), \
                patch.object(qe_infer, 'read', return_value=[frame]):
            return qe_infer.relax_qe(structure, self.ws)

    def test_qe_high_final_force_is_not_converged(self):
        self.assertFalse(self.mock_qe(force=.06)['converged'])

    def test_cancelled_qe_is_not_converged_despite_success_text(self):
        self.assertFalse(self.mock_qe(cancelled=True)['converged'])

    def test_qe_changed_fixed_cell_is_rejected(self):
        with self.assertRaisesRegex(RuntimeError, 'fixed-cell'):
            self.mock_qe(cell_delta=.001)

    def test_qe_nonfinite_energy_is_rejected(self):
        with self.assertRaisesRegex(RuntimeError, 'non-finite'):
            self.mock_qe(energy=float('nan'))

    def test_unicode_and_space_upload_paths(self):
        folder = self.ws / '中文 上传目录'
        folder.mkdir()
        source = to_atoms(load_structure('Si'))
        for name, fmt in [('硅 结构.cif', 'cif'), ('硅 结构.vasp', 'vasp'), ('POSCAR', 'vasp')]:
            path = folder / name
            write(path, source, format=fmt)
            parsed = to_atoms(load_structure(str(path)))
            self.assertEqual(parsed.get_chemical_symbols(), source.get_chemical_symbols())
            # CIF writes metric cell parameters and may rotate the basis.
            self.assertTrue(np.allclose(parsed.cell.cellpar(), source.cell.cellpar()))
            self.assertTrue(np.allclose(parsed.get_all_distances(mic=True), source.get_all_distances(mic=True)))

    def test_raw_band_csv_preserves_values(self):
        # The model contract has twelve columns; retain high-precision values
        # while exercising the real analysis and CSV export together.
        values = np.arange(24, dtype=float).reshape(1, 2, 12).tolist()
        values[0][0][:2] = [-1.12345678912345, 2.98765432198765]
        values[0][1][:2] = [-.54321098765432, 3.45678901234567]
        expected = deepcopy(values)
        result = dict(eigenvalues_ev=values, convention='vb', kpoints_frac=[[0, 0, 0], [.5, 0, 0]], kpath_x=[0., .123456789])
        export_result('predict_band_structure', result, self.ws, 'mock-band')
        with (self.ws / 'exports/mock-band/ml_bands.csv').open(encoding='utf-8', newline='') as handle:
            rows = list(csv.DictReader(handle))
        self.assertEqual([[float(row[f'band_{i}_eV']) for i in range(12)] for row in rows], expected[0])
        self.assertEqual(result['eigenvalues_ev'], expected)


if __name__ == '__main__':
    unittest.main(verbosity=2)
