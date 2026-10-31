"""Electronic-context parser tests: synthetic files only, no QE/WSL/network."""
import copy
import json
from pathlib import Path
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET
from unittest.mock import patch

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'python'))
import qe_band_context as context
from structures import fingerprint


class ContextTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='perfumer-qe-context-test-')
        self.addCleanup(self.temp.cleanup)
        self.ws = Path(self.temp.name)
        self.folder = self.ws / 'qe' / 'synthetic'
        self.folder.mkdir(parents=True)
        self.xml_path = self.folder / 'scratch' / 'perfumer.save' / 'data-file-schema.xml'
        self.xml_path.parent.mkdir(parents=True)
        (self.folder / 'qe.out').write_text('JOB DONE.\n')
        self.runner = dict(returncode=0, cancelled=False, timed_out=False, memory_limit_exceeded=False)
        self.write_runner()
        self.structure = dict(lattice=np.eye(3).tolist(), pbc=[True, True, True],
            sites=[dict(element='C', frac=[0., 0., 0.]), dict(element='C', frac=[.5, .5, .5])])
        self.state = dict(schema_version=2, converged=True, refinement_run=True,
            engine='Quantum ESPRESSO pw.x', output_hash=fingerprint(self.structure),
            qe_ionic_converged=True, qe_job_done=True, qe_returncode=0, qe_runner_returncode=0,
            qe_cancelled=False, qe_timed_out=False, fmax_target_ev_per_A=.05,
            fmax_final_ev_per_A=.01, qe_artifacts=dict(output='qe/synthetic/qe.out',
                runner='qe/synthetic/runner-status.json'))
        (self.folder / 'pseudo').mkdir()
        self.upf = self.folder / 'pseudo' / 'C.UPF'
        self.upf.write_text('<UPF><PP_HEADER z_valence="6" pseudo_type="NC" /></UPF>')
        self.make_xml()

    def write_runner(self):
        (self.folder / 'runner-status.json').write_text(json.dumps(self.runner))

    def make_xml(self, metal=False, gamma=True, ef=True):
        self.xml = ET.Element('espresso', Units='Hartree atomic units')
        inp = ET.SubElement(self.xml, 'input')
        bands = ET.SubElement(inp, 'bands')
        ET.SubElement(bands, 'tot_charge').text = '0'
        basis = ET.SubElement(inp, 'basis')
        ET.SubElement(basis, 'ecutwfc').text = '30'
        ET.SubElement(basis, 'ecutrho').text = '240'
        control = ET.SubElement(inp, 'electron_control')
        ET.SubElement(control, 'conv_thr').text = '5e-9'
        out = ET.SubElement(self.xml, 'output')
        convergence = ET.SubElement(out, 'convergence_info')
        for kind in ['scf_conv', 'opt_conv']:
            ET.SubElement(ET.SubElement(convergence, kind), 'convergence_achieved').text = 'true'
        st = ET.SubElement(out, 'atomic_structure', nat='2')
        cell = ET.SubElement(st, 'cell')
        for key, row in zip(['a1', 'a2', 'a3'], np.eye(3) / context._BOHR):
            ET.SubElement(cell, key).text = ' '.join(map(str, row))
        positions = ET.SubElement(st, 'atomic_positions')
        for site in self.structure['sites']:
            ET.SubElement(positions, 'atom', name=site['element']).text = ' '.join(map(str, np.array(site['frac']) / context._BOHR))
        species = ET.SubElement(ET.SubElement(out, 'atomic_species'), 'species', name='C')
        ET.SubElement(species, 'pseudo_file').text = 'C.UPF'
        bs = ET.SubElement(out, 'band_structure')
        for key, value in dict(lsda='false', noncolin='false', spinorbit='false', nbnd='12', nelec='12', nks='2', occupations_kind='smearing').items():
            ET.SubElement(bs, key).text = value
        ET.SubElement(bs, 'smearing', degauss='.005').text = 'mv'
        if ef:
            ET.SubElement(bs, 'fermi_energy').text = '0'
        for i in range(2):
            energies = (np.arange(12) - (4.5 if i == 0 else 6.5)) if metal else np.r_[np.arange(-6, 0), np.arange(1, 7)]
            record = ET.SubElement(bs, 'ks_energies')
            ET.SubElement(record, 'k_point', weight='1').text = '0 0 0' if i == 0 and gamma else '.5 0 0'
            ET.SubElement(record, 'eigenvalues', size='12').text = ' '.join(map(str, energies / context._HARTREE))
            ET.SubElement(record, 'occupations', size='12').text = ' '.join('1' if x < 0 else '0' for x in energies)
        self.save_xml()

    def save_xml(self):
        self.xml_path.write_bytes(ET.tostring(self.xml, encoding='utf-8'))

    def load(self):
        return context.load_qe_band_context(self.ws, self.state, self.structure)

    def test_gap_anchor_has_explicit_scope_and_real_conditions(self):
        result = self.load()
        self.assertEqual((result['source'], result['convention'], result['occupied_bands']), ('qe_final_xml', 'vb', [6]))
        self.assertTrue(result['verified'])
        self.assertEqual(result['structure_fingerprint'], self.state['output_hash'])
        self.assertFalse(result['evidence']['model_physical_gap_verified'])
        self.assertAlmostEqual(result['evidence']['scf_mesh_gap_ev'], 2)
        self.assertEqual(result['physical_conditions']['occupations']['smearing'], 'mv')
        self.assertAlmostEqual(result['physical_conditions']['occupations']['width_ev'], .005 * context._HARTREE)
        self.assertEqual(result['physical_conditions']['precision']['scf_convergence_criterion'], 'estimated_scf_energy_error')
        self.assertEqual(result['pseudopotential_provenance']['valence_electron_sum'], 12)
        self.assertEqual(result['pseudopotential_provenance']['files'][0]['type'], 'nc')
        self.assertEqual(result['physical_conditions']['pseudopotentials']['by_site'][0],
                         dict(type='nc', valence_electrons=6.))
        self.assertEqual(result['physical_conditions']['known_mask']['pseudopotentials']['by_site'][0],
                         dict(type=True, valence_electrons=True))

    def test_extracted_known_conditions_fit_frozen_model_feature_schema(self):
        package = Path(__file__).resolve().parents[3] / 'band_package' / 'v2'
        sys.path.insert(0, str(package)); sys.path.insert(0, str(package / 'vendor'))
        from schema_v2 import validate_input_types
        from bandgnn.data import validate_known
        conditions = self.load()['physical_conditions']
        validate_known(conditions, conditions['known_mask'])
        validate_input_types(dict(structure={'sites': self.structure['sites']}, physical_conditions=conditions),
                             json.loads((package / 'feature_schema.json').read_text()))

    def test_metal_counts_strict_gamma_crossing_not_electron_half(self):
        self.make_xml(metal=True)
        result = self.load()
        self.assertEqual(result['occupied_bands'], [5])
        self.assertEqual(result['convention'], 'fermi')
        self.assertEqual(result['anchor_kpoint_fractional'], [0., 0., 0.])
        self.assertEqual(result['electron_count'], 12)

    def test_gamma_is_searched_not_assumed_first(self):
        self.make_xml(metal=True)
        bs = self.xml.find('output/band_structure')
        first = bs.find('ks_energies'); bs.remove(first); bs.append(first)
        self.save_xml()
        result = self.load()
        self.assertEqual(result['occupied_bands'], [5])
        self.assertEqual(result['evidence']['gamma_mesh_index'], 1)

    def test_no_gamma_preserves_electron_evidence_without_window(self):
        self.make_xml(metal=True, gamma=False)
        result = self.load()
        self.assertEqual(result['electron_count'], 12)
        self.assertIsNone(result['occupied_bands'])
        self.assertIsNone(result['anchor_kpoint_fractional'])

    def test_fixed_occupations_without_ef_can_have_gap_anchor(self):
        self.make_xml(ef=False)
        self.assertEqual(self.load()['occupied_bands'], [6])

    def test_small_saved_smearing_count_error_does_not_change_integer_filling(self):
        occ = self.xml.find('output/band_structure/ks_energies/occupations')
        values = occ.text.split(); values[0] = '1.001'
        occ.text = ' '.join(values)
        self.save_xml()
        result = self.load()
        self.assertEqual(result['occupied_bands'], [6])
        self.assertAlmostEqual(result['evidence']['electron_count_from_weighted_occupations'], 12.001)

    def test_missing_or_legacy_evidence_is_unavailable(self):
        self.xml_path.unlink()
        self.assertIsNone(self.load())
        self.make_xml()
        self.state['schema_version'] = 1
        self.assertIsNone(self.load())

    def test_runner_or_relax_failure_blocks_context(self):
        for field, value in [('returncode', 1), ('cancelled', True), ('timed_out', True), ('memory_limit_exceeded', True)]:
            with self.subTest(field=field):
                original = self.runner[field]; self.runner[field] = value; self.write_runner()
                self.assertIsNone(self.load())
                self.runner[field] = original
        self.write_runner()
        self.state['qe_returncode'] = False
        self.assertIsNone(self.load())

    def test_structure_fingerprint_and_final_xml_geometry_must_match(self):
        self.state['output_hash'] = 'stale'
        self.assertIsNone(self.load())
        self.state['output_hash'] = fingerprint(self.structure)
        self.xml.find('output/atomic_structure/atomic_positions/atom').text = '0.3 0 0'
        self.save_xml()
        self.assertIsNone(self.load())

    def test_only_periodic_integer_translation_is_equivalent(self):
        atom = self.xml.find('output/atomic_structure/atomic_positions/atom')
        atom.text = f'0 0 {1 / context._BOHR}'
        self.save_xml()
        self.assertIsNotNone(self.load())
        self.structure['pbc'][2] = False
        self.state['output_hash'] = fingerprint(self.structure)
        self.assertIsNone(self.load())

    def test_output_paths_cannot_escape_or_cross_jobs(self):
        for name, relative in [('output', '../../outside/qe.out'), ('output', str(self.folder / 'qe.out')),
                               ('electronic_structure', '../secret.xml'), ('runner', 'qe/synthetic/qe.out')]:
            with self.subTest(name=name, relative=relative):
                old = copy.deepcopy(self.state['qe_artifacts'])
                self.state['qe_artifacts'][name] = relative
                self.assertIsNone(self.load())
                self.state['qe_artifacts'] = old

    def test_xml_declarations_entities_and_size_are_bounded(self):
        original = self.xml_path.read_bytes()
        for raw in [b'<!DOCTYPE x [<!ENTITY x "12">]>' + original,
                    b'<!ENTITY x SYSTEM "file:///secret">' + original,
                    original.decode().encode('utf-16')]:
            self.xml_path.write_bytes(raw)
            self.assertIsNone(self.load())
        self.xml_path.write_bytes(original)
        with patch.object(context, '_MAX_XML', len(original) - 1):
            self.assertIsNone(self.load())

    def test_array_lengths_nonfinite_and_inconsistent_electrons_are_rejected(self):
        for change in ['size', 'nan', 'occupations', 'weights', 'order']:
            with self.subTest(change=change):
                self.make_xml()
                record = self.xml.find('output/band_structure/ks_energies')
                if change == 'size': record.find('eigenvalues').set('size', '13')
                if change == 'nan': record.find('eigenvalues').text = 'nan ' * 12
                if change == 'occupations': record.find('occupations').text = '0 ' * 12
                if change == 'weights': record.find('k_point').set('weight', '-1')
                if change == 'order': record.find('eigenvalues').text = ' '.join(reversed(record.findtext('eigenvalues').split()))
                self.save_xml()
                self.assertIsNone(self.load())

    def test_soc_unknown_units_or_unconverged_xml_are_rejected(self):
        for field in ['soc', 'units', 'scf', 'ionic']:
            with self.subTest(field=field):
                self.make_xml()
                if field == 'soc': self.xml.find('output/band_structure/spinorbit').text = 'true'
                if field == 'units': self.xml.set('Units', 'Ry')
                if field == 'scf': self.xml.find('output/convergence_info/scf_conv/convergence_achieved').text = 'false'
                if field == 'ionic': self.xml.find('output/convergence_info/opt_conv/convergence_achieved').text = 'false'
                self.save_xml()
                self.assertIsNone(self.load())

    def test_collinear_channel_populations_are_not_guessed(self):
        self.xml.find('output/band_structure/lsda').text = 'true'
        self.save_xml()
        result = self.load()
        self.assertEqual(result['spin_channels'], 2)
        self.assertIsNone(result['occupied_bands'])
        self.assertIsNone(result['convention'])

    def test_missing_upf_never_becomes_atomic_number(self):
        self.upf.unlink()
        result = self.load()
        self.assertEqual(result['electron_count'], 12)
        self.assertIsNone(result['pseudopotential_provenance']['valence_electron_sum'])

    def test_upf_mismatch_rejected_and_old_header_supported(self):
        self.upf.write_text('<UPF><PP_HEADER z_valence="4" /></UPF>')
        self.assertIsNone(self.load())
        self.upf.write_text('6.0000 Z valence\n')
        self.assertEqual(self.load()['pseudopotential_provenance']['valence_electron_sum'], 12)


if __name__ == '__main__':
    unittest.main()
