"""Scientific displacement regressions; no model loading or real QE jobs."""
import contextlib
import csv
from copy import deepcopy
import hashlib
import io
import itertools
import json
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

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'python'))
from atomic_motion import analyze_result, capture_frame, displacement_stage, MotionUnavailable
from result_exports import export_result
from structures import to_structure, to_atoms, fingerprint, load_structure
import relax_infer
import qe_infer


def moved(atoms, vectors):
    end = atoms.copy()
    end.positions += np.asarray(vectors)
    return end


def result_for(start, ai, final=None, verified=False):
    result = dict(input_structure=to_structure(start), run_start_structure=to_structure(start),
                  ai_structure=to_structure(ai), relaxed_structure=to_structure(final if final is not None else ai),
                  converged=verified, refinement_run=final is not None)
    if final is not None:
        result['qe'] = dict(converged=verified, geometry_available=True, job_done=verified,
                            returncode=0 if verified else 1, runner=dict(returncode=0 if verified else 1,
                            cancelled=False, timed_out=False), structure=to_structure(final))
    return result


class ConstantForce(Calculator):
    z_table = types.SimpleNamespace(zs=[13])
    implemented_properties = ['energy', 'forces']
    def __init__(self, **kwargs):
        super().__init__()
    def calculate(self, atoms=None, properties=None, system_changes=all_changes):
        super().calculate(atoms, properties, system_changes)
        self.results = dict(energy=0., forces=np.tile([0.3, 0., 0.], (len(atoms), 1)))


class AtomicMotionTests(unittest.TestCase):
    def setUp(self):
        self.start = Atoms('HHe', positions=[[1, 2, 3], [4, 5, 6]], cell=np.eye(3) * 10, pbc=True)

    def test_cartesian_lengths_summary_and_zero_direction(self):
        end = moved(self.start, [[0.3, 0.4, 0], [0, 0, 0]])
        stage = displacement_stage(self.start, end)
        self.assertAlmostEqual(stage['summary']['max_displacement_A'], .5)
        self.assertAlmostEqual(stage['summary']['mean_displacement_A'], .25)
        self.assertAlmostEqual(stage['summary']['rms_displacement_A'], np.sqrt(.125))
        self.assertEqual(stage['summary']['max_atom_index'], 1)
        self.assertTrue(np.allclose(stage['atoms'][0]['unit_direction_cart'], [.6, .8, 0]))
        self.assertEqual(stage['atoms'][1]['unit_direction_cart'], [0, 0, 0])
        self.assertEqual(stage['atoms'][1]['direction_status'], 'zero')
        json.dumps(stage, allow_nan=False)

    def test_periodic_crossing_and_raw_vs_nearest_endpoint(self):
        start = Atoms('H', scaled_positions=[[.98, .5, .5]], cell=np.eye(3) * 10, pbc=True)
        end = start.copy(); end.set_scaled_positions([[.02, .5, .5]])
        row = displacement_stage(start, end)['atoms'][0]
        self.assertTrue(np.allclose(row['displacement_cart_A'], [.4, 0, 0]))
        self.assertTrue(np.allclose(row['end_cart_A'], [.2, 5, 5]))
        self.assertTrue(np.allclose(row['end_unwrapped_cart_A'], [10.2, 5, 5]))

    def test_oblique_cell_matches_brute_force_not_component_rounding(self):
        cell = np.array([[3., 0, 0], [2.9, .5, 0], [0, 0, 10.]])
        start = Atoms('H', scaled_positions=[[0, 0, .5]], cell=cell, pbc=True)
        end = start.copy(); end.set_scaled_positions([[.49, .49, .5]])
        delta = end.positions[0] - start.positions[0]
        candidates = [delta - np.asarray(shift) @ cell for shift in itertools.product(range(-3, 4), repeat=3)]
        shortest = min(candidates, key=np.linalg.norm)
        row = displacement_stage(start, end)['atoms'][0]
        self.assertAlmostEqual(row['displacement_A'], np.linalg.norm(shortest))
        self.assertLess(row['displacement_A'], np.linalg.norm(delta) / 5)

    def test_slab_z_is_never_wrapped(self):
        start = Atoms('H', positions=[[1, 1, 1]], cell=np.diag([5, 5, 50]), pbc=[True, True, False])
        end = moved(start, [[0, 0, 48]])
        row = displacement_stage(start, end)['atoms'][0]
        self.assertEqual(row['displacement_A'], 48)
        self.assertEqual(row['displacement_cart_A'], [0, 0, 48])
        self.assertEqual(row['unit_direction_cart'], [0, 0, 1])

    def test_incompatible_endpoints_are_unavailable(self):
        cases = []
        count = self.start.copy(); del count[-1]; cases.append((count, 'atom_count_mismatch'))
        order = self.start.copy(); order.set_chemical_symbols(['He', 'H']); cases.append((order, 'element_order_mismatch'))
        cell = self.start.copy(); cell.cell[0, 0] += .01; cases.append((cell, 'cell_mismatch'))
        pbc = self.start.copy(); pbc.pbc[2] = False; cases.append((pbc, 'pbc_mismatch'))
        bad = self.start.copy(); bad.positions[0, 0] = np.nan; cases.append((bad, 'nonfinite_coordinates'))
        for end, reason in cases:
            with self.subTest(reason=reason), self.assertRaises(MotionUnavailable) as caught:
                displacement_stage(self.start, end)
            self.assertEqual(caught.exception.code, reason)
        raw = result_for(self.start, self.start)
        raw['relaxed_structure']['lattice'][0][0] += .01
        motion = analyze_result(raw)
        self.assertFalse(motion['available']); self.assertEqual(motion['reason'], 'cell_mismatch')
        self.assertEqual(motion['stages'], [])

    def test_qe_print_rounding_and_identical_species_ambiguity(self):
        end = self.start.copy(); end.cell[0, 0] += 1e-7
        self.assertEqual(displacement_stage(self.start, end)['n_atoms'], 2)
        start = Atoms('HH', positions=[[1, 0, 0], [2, 0, 0]], cell=np.eye(3) * 10, pbc=True)
        exchanged = start.copy(); exchanged.positions = start.positions[::-1]
        motion = analyze_result(result_for(start, exchanged))
        self.assertTrue(motion['available'])
        self.assertIn('Same-element exchanges cannot be identified', ' '.join(motion['notes']))
        self.assertEqual(motion['stages'][0]['atoms'][0]['index'], 1)

    def test_hexagonal_wse2_qe_print_roundtrip_is_fixed_cell(self):
        # Representative real fixed-cell QE rounding: the second lattice
        # vector's y component differs by 1.341e-6 A after the printed alat
        # and axes are parsed. Coordinates remain the actual recorded values.
        before_cell = [[3.31993292, 0, 0], [-1.6599664599999993, 2.8751462475802505, 0], [0, 0, 30.]]
        after_cell = [[3.3199329193889468, 0, 0], [-1.6599664596944734, 2.875144906513813, 0], [0, 0, 30.000000089]]
        start = Atoms('WSe2', scaled_positions=[[0, 0, .5], [1/3, 2/3, .55], [1/3, 2/3, .45]],
                      cell=before_cell, pbc=[True, True, False])
        final = start.copy(); final.set_cell(after_cell, scale_atoms=False)
        final.positions += [[.002, 0, 0], [0, .003, 0], [0, 0, -.004]]
        motion = analyze_result(result_for(start, final))
        self.assertTrue(motion['available'])
        self.assertEqual(motion['cell_tolerance_A'], 1e-5)
        self.assertTrue(np.allclose([atom['displacement_A'] for atom in motion['stages'][0]['atoms']], [.002, .003, .004]))
        self.assertTrue(np.allclose(motion['stages'][0]['atoms'][2]['end_cart_A'], final.positions[2]))
        for actual_cell_change in [2e-5, 1e-3, 1e-2]:
            changed = final.copy(); changed.cell[1, 1] = start.cell[1, 1] + actual_cell_change
            invalid = analyze_result(result_for(start, changed))
            self.assertFalse(invalid['available'])
            self.assertEqual(invalid['reason'], 'cell_mismatch')

    def test_phase_trends_use_real_frames_and_phase_origins(self):
        ai = moved(self.start, [[.3, 0, 0], [0, .4, 0]])
        final = moved(ai, [[0, 0, .2], [0, 0, -.2]])
        frames = [capture_frame(self.start, 'ai', 0), capture_frame(ai, 'ai', 7),
                  capture_frame(ai, 'qe', 0), capture_frame(final, 'qe', 1)]
        motion = analyze_result(result_for(self.start, ai, final, True), frames)
        self.assertTrue(motion['available']); self.assertTrue(motion['trajectory_available'])
        self.assertEqual([(row['phase'], row['step']) for row in motion['trend']], [('ai', 0), ('ai', 7), ('qe', 0), ('qe', 1)])
        self.assertAlmostEqual(motion['trend'][-1]['rms_displacement_A'], .2)
        self.assertEqual([stage['id'] for stage in motion['stages']], ['total', 'ai', 'qe'])
        self.assertEqual([stage['verified'] for stage in motion['stages']], [True, False, True])
        candidate = analyze_result(result_for(self.start, ai, final, False), frames)
        self.assertFalse(any(stage['verified'] for stage in candidate['stages']))

    def test_parsing_failure_or_bad_trajectory_is_not_a_zero_qe_motion(self):
        data = result_for(self.start, self.start, self.start, False)
        data['qe']['geometry_available'] = False
        self.assertEqual(analyze_result(data)['reason'], 'qe_geometry_unavailable')
        data['qe']['geometry_available'] = True
        frames = [capture_frame(self.start, 'ai', 0)]
        frames[0]['pbc'][2] = False
        motion = analyze_result(data, frames)
        self.assertEqual(motion['reason'], 'pbc_mismatch'); self.assertFalse(motion['available'])
        frames = [capture_frame(self.start, 'ai', 0), capture_frame(self.start, 'ai', 0)]
        self.assertEqual(analyze_result(data, frames)['reason'], 'trajectory_step_order_invalid')

    def test_qe_single_point_values_survive_slab_pbc_restoration(self):
        # Exercise the real result-processing path with parsed ASE frames, but
        # replace the launcher: no process, MACE model, or QE job is started.
        start = Atoms('Al', positions=[[0, 0, 15]], cell=np.diag([5., 5., 30.]), pbc=[True, True, False])
        parsed = []
        for index in range(2):
            frame = start.copy(); frame.positions[0, 2] += index * .1; frame.pbc = True
            frame.calc = SinglePointCalculator(frame, energy=-10. - index, forces=np.zeros((1, 3)))
            parsed.append(frame)
        with tempfile.TemporaryDirectory(prefix='perfumer-qe-motion-parser-') as tmp:
            root = Path(tmp)
            (root / 'Al.UPF').write_text('test pseudo')
            metadata = dict(Al=dict(filename='Al.UPF', md5=hashlib.md5(b'test pseudo').hexdigest(), cutoff_wfc=30, cutoff_rho=240))
            (root / 'metadata.json').write_text(json.dumps(metadata))
            config = dict(pseudo_directory=tmp, pseudo_metadata=str(root / 'metadata.json'), kspacing_inverse_A=.3,
                soc=False, occupations='smearing', smearing='mv', degauss_ry=.02, nstep=100, timeout_seconds=120,
                etot_conv_thr_ry=1e-5, conv_thr_ry=1e-8, electron_maxstep=100, mixing_beta=.3, wsl_distribution='unused', mpi_ranks=1)
            (root / 'qe-config.json').write_text(json.dumps(config))
            def fake_launcher(*args, **kwargs):
                folder = next((root / 'qe').iterdir())
                (folder / 'qe.out').write_text('bfgs converged in 2 scf cycles and 1 bfgs steps\nJOB DONE.')
                (folder / 'runner-status.json').write_text(json.dumps(dict(returncode=0, cancelled=False, timed_out=False)))
                return types.SimpleNamespace(stdout=[], wait=lambda: 0)
            with (patch.object(qe_infer, 'ROOT', root),
                  patch.object(qe_infer.subprocess, 'Popen', side_effect=fake_launcher),
                  patch.object(qe_infer, 'write_espresso_in'),
                  patch.object(qe_infer, 'inspect_structure', return_value=dict(layer_count=1, thickness_A=0)),
                  patch.object(qe_infer, 'read', return_value=parsed)):
                result = qe_infer.relax_qe(to_structure(start), root)
            self.assertTrue(result['converged'])
            self.assertEqual(result['energy_final_ev'], -11.)
            self.assertEqual(len(result['_internal_motion_frames']), 2)
            self.assertTrue(all(frame['pbc'] == [True, True, False] for frame in result['_internal_motion_frames']))
            self.assertEqual(result['structure']['pbc'], [True, True, False])
            saved = next((root / 'qe').glob('*/qe-result.json')).read_text()
            self.assertNotIn('_internal_motion_frames', saved)
            self.assertNotIn('positions_cart_A', saved)

    def test_exports_real_coordinates_and_removes_private_frames(self):
        ai = moved(self.start, [[.3, .4, 0], [0, 0, 0]])
        frames = [capture_frame(self.start, 'ai', 0), capture_frame(ai, 'ai', 1)]
        raw = result_for(self.start, ai)
        raw['_internal_motion_frames'] = frames
        with tempfile.TemporaryDirectory(prefix='perfumer-motion-') as tmp:
            result = export_result('relax_structure', raw, tmp, 'run')
            folder = Path(tmp) / 'exports/run'
            self.assertNotIn('_internal_motion_frames', result)
            self.assertNotIn('positions_cart_A', json.dumps(result))
            self.assertTrue(result['atomic_motion']['trajectory_available'])
            with (folder / 'atomic_motion_trajectory.csv').open(newline='', encoding='utf-8') as handle:
                rows = list(csv.DictReader(handle))
            self.assertEqual(len(rows), 4)
            self.assertAlmostEqual(float(rows[2]['x_A']), 1.3)
            saved = json.loads((folder / 'atomic_motion_trajectory.json').read_text(encoding='utf-8'))
            self.assertEqual(saved['frames'], frames)
            with (folder / 'atomic_displacements.csv').open(newline='', encoding='utf-8') as handle:
                endpoints = list(csv.DictReader(handle))
            self.assertEqual(len(endpoints), 4)
            self.assertAlmostEqual(float(endpoints[0]['displacement_A']), .5)
            self.assertEqual(endpoints[1]['direction_status'], 'zero')
            self.assertNotIn('_internal_motion_frames', (folder / 'relaxation_result.json').read_text(encoding='utf-8'))

    def test_old_endpoint_only_result_never_invents_step_coordinates(self):
        legacy = dict(input_structure=to_structure(self.start), relaxed_structure=to_structure(moved(self.start, [[1, 0, 0], [0, 0, 0]])),
                      converged=True, trajectory=[dict(step=i, phase='ai', energy_ev=-i) for i in range(101)])
        with tempfile.TemporaryDirectory(prefix='perfumer-legacy-motion-') as tmp:
            result = export_result('relax_structure', legacy, tmp, 'old')
            motion = result['atomic_motion']
            self.assertTrue(motion['available']); self.assertFalse(motion['trajectory_available'])
            self.assertEqual(len(motion['stages']), 1)
            self.assertEqual(motion['trend'], [])
            self.assertFalse(motion['stages'][0]['verified'])
            self.assertFalse((Path(tmp) / 'exports/old/atomic_motion_trajectory.csv').exists())

    def test_continue_uses_only_this_calls_ai_start_and_keeps_request_provenance(self):
        original = load_structure('Al')
        previous = to_atoms(original); previous.positions += [.25, 0, 0]
        with tempfile.TemporaryDirectory(prefix='perfumer-resume-motion-') as tmp:
            Path(tmp, 'ai-state.json').write_text(json.dumps(dict(input_hash=fingerprint(original), structure=to_structure(previous))))
            calculator = types.SimpleNamespace(MACECalculator=ConstantForce)
            with (patch.dict(sys.modules, {'mace.calculators': calculator}),
                  patch.object(relax_infer, 'mace_calculator', return_value=ConstantForce()),
                  patch.object(relax_infer, 'preflight_pseudopotentials'),
                  patch.object(relax_infer, 'relax_model_provenance', return_value={'test_double': True}),
                  patch.object(relax_infer, 'relax_qe') as qe,
                  contextlib.redirect_stdout(io.StringIO())):
                result = relax_infer.relax_structure(original, workspace=tmp, ai_steps=1, ai_step_mode='fixed', continue_relax=True)
            qe.assert_not_called()
            self.assertEqual(result['input_hash'], fingerprint(original))
            self.assertEqual(result['input_structure'], original)
            self.assertTrue(result['continued_from_ai_state'])
            self.assertTrue(np.allclose(to_atoms(result['run_start_structure']).positions, previous.positions))
            motion = result['atomic_motion']
            self.assertTrue(motion['available'])
            self.assertTrue(np.allclose(motion['stages'][0]['atoms'][0]['start_cart_A'], previous.positions[0]))
            self.assertLess(motion['stages'][0]['summary']['max_displacement_A'], .05)
            self.assertEqual([row['step'] for row in motion['trend']], [0, 1])
            self.assertEqual(len(result['_internal_motion_frames']), 2)


if __name__ == '__main__':
    unittest.main(verbosity=2)
