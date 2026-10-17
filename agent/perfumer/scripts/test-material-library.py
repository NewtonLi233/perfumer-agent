"""Scientific identity and read-only lookup tests; no model, QE, or source-data run."""
from copy import deepcopy
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch
import zlib

import numpy as np
from ase import Atoms
from ase.io import read, write

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'python'))
from material_library import (DATABASE_NAME, MANIFEST_NAME, canonical_json, input_sha256,
                              library_index_fields, load_input, lookup_structure,
                              match_same_cell, normalize_structure, status)
from material_library_codec import encode_input_json, decode_input_json, MAGIC


def geometry():
    return {'lattice': [[5., 0., 0.], [0., 6., 0.], [0., 0., 7.]],
            'pbc': [True, True, True],
            'sites': [{'element': 'Si', 'frac': [.2, .3, .4]},
                      {'element': 'Ge', 'frac': [.6, .7, .8]}]}


def library_input(structure=None, cutoff=500.):
    structure = deepcopy(structure or geometry())
    return {'schema_version': 'perfumer-band-v4-model-input-v2',
            'target_kind': 'band_structure',
            'structure': {'lattice': {'matrix': structure['lattice'], 'pbc': structure['pbc']},
                          'sites': [{'species': [{'element': site['element'], 'occu': 1.}],
                                     'abc': site['frac']} for site in structure['sites']]},
            'physical_conditions': {'precision': {'plane_wave_cutoff_ev': cutoff}},
            'k_geometry': {'kpoints_fractional': [[0., 0., 0.], [.5, 0., 0.]]},
            'band_request': {'num_valence_bands': 6, 'num_conduction_bands': 6}}


class GeometryMatchingTests(unittest.TestCase):
    def test_dataset_normalizes_without_reordering_or_rounding(self):
        source = library_input()['structure']
        saved = deepcopy(source)
        self.assertEqual(normalize_structure(source), geometry())
        self.assertEqual(source, saved)

    def test_atomic_permutation_and_periodic_integer_wrap(self):
        reference = geometry()
        query = deepcopy(reference)
        query['sites'].reverse()
        query['sites'][0]['frac'][0] += 2
        query['sites'][1]['frac'][2] -= 1
        match = match_same_cell(query, reference)
        self.assertEqual(match['query_to_library_atom_indices'], [1, 0])
        self.assertLess(match['max_site_distance_A'], 1e-12)
        self.assertEqual(library_index_fields(query)['structure_key'],
                         library_index_fields(reference)['structure_key'])

    def test_partial_occupancy_rejected(self):
        source = library_input()['structure']
        source['sites'][0]['species'][0]['occu'] = .5
        with self.assertRaisesRegex(ValueError, 'Partial'):
            normalize_structure(source)

    def test_pbc_and_nonperiodic_translation_must_match(self):
        reference = geometry()
        reference['pbc'][2] = False
        query = deepcopy(reference)
        query['sites'][0]['frac'][2] += 1
        self.assertIsNone(match_same_cell(query, reference))
        query = geometry()
        self.assertIsNone(match_same_cell(query, reference))

    def test_negative_zero_and_periodic_boundary(self):
        reference = geometry()
        reference['sites'][0]['frac'] = [0., 0., 0.]
        query = deepcopy(reference)
        query['sites'][0]['frac'] = [-0., 1., -1.]
        self.assertEqual(library_index_fields(query)['structure_key'],
                         library_index_fields(reference)['structure_key'])
        self.assertIsNotNone(match_same_cell(query, reference))

    def test_same_formula_different_positions_are_not_equivalent(self):
        query = geometry()
        query['sites'][0]['frac'][1] += .01
        self.assertIsNone(match_same_cell(query, geometry()))

    def test_element_coordinate_association_is_preserved(self):
        query = geometry()
        query['sites'][0]['element'], query['sites'][1]['element'] = 'Ge', 'Si'
        self.assertIsNone(match_same_cell(query, geometry()))

    def test_coordinates_are_not_sorted_independently_by_axis(self):
        reference = geometry()
        reference['sites'][1]['element'] = 'Si'
        query = deepcopy(reference)
        query['sites'][0]['frac'][1], query['sites'][1]['frac'][1] = (
            query['sites'][1]['frac'][1], query['sites'][0]['frac'][1])
        self.assertNotEqual(library_index_fields(query)['structure_key'],
                            library_index_fields(reference)['structure_key'])
        self.assertIsNone(match_same_cell(query, reference))

    def test_site_distance_tolerance_is_in_angstrom(self):
        query = geometry()
        query['sites'][0]['frac'][0] += 1e-7  # 0.5 micro-A in this 5 A cell
        self.assertIsNotNone(match_same_cell(query, geometry()))
        query['sites'][0]['frac'][0] += 1e-6  # > 1 micro-A
        self.assertIsNone(match_same_cell(query, geometry()))

    def test_cell_tolerance_and_same_cell_restriction(self):
        query = geometry()
        query['lattice'][0][0] += .5e-6
        self.assertIsNotNone(match_same_cell(query, geometry()))
        query['lattice'][0][0] += 1e-6
        self.assertIsNone(match_same_cell(query, geometry()))
        translated = geometry()
        for site in translated['sites']:
            site['frac'][0] += .1
        self.assertIsNone(match_same_cell(translated, geometry()))
        rotated = geometry()
        rotated['lattice'][0], rotated['lattice'][1] = rotated['lattice'][1], rotated['lattice'][0]
        self.assertIsNone(match_same_cell(rotated, geometry()))

    def test_matching_requires_a_bijection(self):
        reference = geometry()
        reference['sites'] = [{'element': 'Si', 'frac': [x, 0., 0.]} for x in [.1, .7, .7]]
        query = deepcopy(reference)
        query['sites'] = [{'element': 'Si', 'frac': [x, 0., 0.]} for x in [.1, .1, .7]]
        self.assertIsNone(match_same_cell(query, reference))

    def test_triclinic_periodic_wrap(self):
        reference = geometry()
        reference['lattice'] = [[4., 0., 0.], [3., 3., 0.], [.2, .5, 6.]]
        query = deepcopy(reference)
        query['sites'][1]['frac'] = [v + d for v, d in zip(query['sites'][1]['frac'], [1., -2., 3.])]
        self.assertIsNotNone(match_same_cell(query, reference))

    def test_actual_ase_cif_roundtrip_rigid_frame(self):
        reference = geometry()
        reference['lattice'] = [[3.2, 1.4, .2], [-.7, 4.2, .8], [.3, -.4, 6.1]]
        original = Atoms([s['element'] for s in reference['sites']],
                         scaled_positions=[s['frac'] for s in reference['sites']],
                         cell=reference['lattice'], pbc=True)
        with tempfile.TemporaryDirectory(prefix='perfumer-library-cif-test-') as directory:
            path = Path(directory) / 'same-crystal.cif'
            write(path, original, format='cif')
            imported = read(path, format='cif')
        query = {'lattice': imported.cell.array.tolist(), 'pbc': imported.pbc.tolist(),
                 'sites': [{'element': element, 'frac': frac.tolist()} for element, frac in
                           zip(imported.get_chemical_symbols(), imported.get_scaled_positions())]}
        self.assertGreater(np.max(np.abs(imported.cell.array - original.cell.array)), .1)
        match = match_same_cell(query, reference)
        self.assertIsNotNone(match)
        self.assertTrue(match['rigid_cell_frame_change'])
        self.assertLess(match['max_site_distance_A'], 1e-6)
        self.assertLess(match['max_lattice_difference_A'], 1e-6)
        query['lattice'][0][0] += 1e-4
        self.assertIsNone(match_same_cell(query, reference))

    def test_reflection_is_only_a_cartesian_frame_change(self):
        reference = geometry()
        query = deepcopy(reference)
        for vector in query['lattice']:
            vector[0] *= -1
        match = match_same_cell(query, reference)
        self.assertIsNotNone(match)
        self.assertAlmostEqual(np.linalg.det(match['query_to_library_cartesian_transform']), -1.)

    def test_invalid_geometry_rejected(self):
        for value in (float('nan'), float('inf')):
            source = geometry()
            source['sites'][0]['frac'][0] = value
            with self.assertRaises(ValueError):
                normalize_structure(source)
        source = geometry()
        source['lattice'][0] = [0., 0., 0.]
        with self.assertRaises(ValueError):
            normalize_structure(source)


class ReadOnlyLibraryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='perfumer-material-library-test-')
        self.addCleanup(self.temp.cleanup)
        self.folder = Path(self.temp.name)
        (self.folder / MANIFEST_NAME).write_text(json.dumps({'schema_version': 1, 'status': 'ready'}))
        with closing(sqlite3.connect(self.folder / DATABASE_NAME)) as db, db:
            db.execute('''CREATE TABLE records (
                record_number INTEGER PRIMARY KEY, mp_id TEXT, source_line INTEGER,
                source_row_sha256 TEXT, structure_key TEXT, structure_json TEXT,
                input_json TEXT, engine TEXT, provenance_json TEXT,
                provenance_verified INTEGER, engine_verified INTEGER,
                composition_key TEXT, pbc_key TEXT, n_atoms INTEGER, input_sha256 TEXT)''')
            db.execute('CREATE INDEX geometry_candidates ON records(composition_key,pbc_key,n_atoms)')

    def add_record(self, number, value=None):
        value = deepcopy(value or library_input())
        structure = normalize_structure(value['structure'])
        fields = library_index_fields(structure)
        with closing(sqlite3.connect(self.folder / DATABASE_NAME)) as db, db:
            db.execute('INSERT INTO records VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
                       (number, f'mp-{number}', number, str(number).zfill(64),
                        fields['structure_key'], canonical_json(structure), canonical_json(value),
                        'VASP', canonical_json({'source_kind': 'Materials Project package',
                                               'engine_evidence': 'package declaration'}),
                        1, 0, fields['composition_key'], fields['pbc_key'], fields['n_atoms'],
                        input_sha256(value)))
        return value

    def test_matching_duplicate_inputs_grouped_with_all_provenance(self):
        value = self.add_record(1)
        self.add_record(2, value)
        found = lookup_structure(geometry(), self.folder)
        self.assertEqual(found['status'], 'matched')
        self.assertEqual(found['record_id'], 1)
        self.assertEqual(found['matched_record_count'], 2)
        self.assertEqual(found['matches'][0]['equivalent_record_ids'], [1, 2])
        self.assertFalse(found['matches'][0]['engine_verified'])
        self.assertEqual(found['matches'][0]['engine'], 'VASP')
        self.assertEqual(load_input('1', self.folder), value)

    def test_same_geometry_different_parameters_remain_ambiguous(self):
        self.add_record(1)
        self.add_record(2, library_input(cutoff=600.))
        found = lookup_structure(geometry(), self.folder)
        self.assertEqual(found['status'], 'ambiguous')
        self.assertEqual(found['input_group_count'], 2)
        self.assertNotIn('record_id', found)

    def test_close_geometry_different_hash_still_checked(self):
        self.add_record(1)
        query = geometry()
        query['sites'][0]['frac'][0] += 1e-7
        self.assertNotEqual(library_index_fields(query)['structure_key'],
                            library_index_fields(geometry())['structure_key'])
        found = lookup_structure(query, self.folder)
        self.assertEqual(found['status'], 'matched')
        self.assertLessEqual(found['matches'][0]['max_site_distance_A'], 1e-6)

    def test_nonmatching_geometry_does_not_match_formula(self):
        self.add_record(1)
        query = geometry()
        query['sites'][0]['frac'][1] += .01
        self.assertEqual(lookup_structure(query, self.folder)['status'], 'none')

    def test_missing_or_invalid_library_does_not_block_structure_work(self):
        missing = self.folder / 'not-installed'
        self.assertEqual(lookup_structure(geometry(), missing)['reason'], 'library_not_installed')
        self.assertFalse(missing.exists(), 'read-only lookup must not create files')
        (self.folder / DATABASE_NAME).write_bytes(b'not a database')
        self.assertEqual(lookup_structure(geometry(), self.folder)['status'], 'none')

    def test_manifest_building_status(self):
        (self.folder / MANIFEST_NAME).write_text(json.dumps({'status': 'building'}))
        self.assertFalse(status(self.folder)['available'])

    def test_bad_record_id_cannot_become_path_or_sql(self):
        self.add_record(1)
        for value in ('../library.sqlite3', '1 OR 1=1', '1; DROP TABLE records', '-1', True, 1.0, '１'):
            with self.assertRaises(ValueError):
                load_input(value, self.folder)
        self.assertEqual(lookup_structure(geometry(), self.folder)['status'], 'matched')

    def test_changed_input_fails_digest_verification(self):
        self.add_record(1)
        with closing(sqlite3.connect(self.folder / DATABASE_NAME)) as db, db:
            db.execute('UPDATE records SET input_json=?', (canonical_json(library_input(cutoff=800.)),))
        with self.assertRaisesRegex(ValueError, 'SHA256'):
            load_input(1, self.folder)

    def test_output_or_instruction_cannot_be_returned_as_input(self):
        for key in ['output', 'instruction']:
            value = library_input()
            value[key] = 'not model input'
            self.add_record(1 if key == 'output' else 2, value)
            with self.assertRaisesRegex(ValueError, 'input-only'):
                load_input(1 if key == 'output' else 2, self.folder)

    def test_read_calls_do_not_modify_database(self):
        self.add_record(1)
        before = (self.folder / DATABASE_NAME).read_bytes()
        lookup_structure(geometry(), self.folder)
        load_input(1, self.folder)
        status(self.folder)
        self.assertEqual((self.folder / DATABASE_NAME).read_bytes(), before)

    def test_compressed_input_preserves_precision_unicode_and_matching(self):
        value = library_input()
        value['structure']['sites'][0]['abc'][0] = .12345678901234567
        value['physical_conditions']['note'] = '原始输入；未知值保留'
        self.add_record(1, value)
        encoded = encode_input_json(canonical_json(value))
        with closing(sqlite3.connect(self.folder / DATABASE_NAME)) as db, db:
            db.execute('UPDATE records SET input_json=? WHERE record_number=1', (encoded,))
        self.assertEqual(decode_input_json(encoded), canonical_json(value))
        self.assertEqual(load_input(1, self.folder), value)
        self.assertEqual(lookup_structure(normalize_structure(value['structure']), self.folder)['record_id'], 1)

    def test_compressed_record_corruption_is_rejected(self):
        self.add_record(1)
        with closing(sqlite3.connect(self.folder / DATABASE_NAME)) as db, db:
            db.execute('UPDATE records SET input_json=?', (encode_input_json(canonical_json(library_input()))[:-2],))
        with self.assertRaisesRegex(ValueError, 'truncated'):
            load_input(1, self.folder)
        self.assertEqual(lookup_structure(geometry(), self.folder)['reason'], 'library_unavailable')

    def test_compressed_changed_value_still_requires_matching_digest(self):
        self.add_record(1)
        with closing(sqlite3.connect(self.folder / DATABASE_NAME)) as db, db:
            db.execute('UPDATE records SET input_json=?', (encode_input_json(canonical_json(library_input(cutoff=900.))),))
        with self.assertRaisesRegex(ValueError, 'SHA256'):
            load_input(1, self.folder)


class InputStorageCodecTests(unittest.TestCase):
    def test_legacy_text_remains_readable(self):
        self.assertEqual(decode_input_json('{"value":0.12345678901234567}'), '{"value":0.12345678901234567}')

    def test_unknown_corrupt_trailing_and_non_utf8_payloads_rejected(self):
        for value in (b'unknown', MAGIC+b'invalid', encode_input_json('{}')+b'trailing', MAGIC+zlib.compress(b'\xff')):
            with self.subTest(value=value):
                with self.assertRaises(ValueError):
                    decode_input_json(value)

    def test_decompression_and_encoding_have_memory_bound(self):
        with patch('material_library_codec.MAX_INPUT_BYTES', 128):
            value = 'a'*128
            self.assertEqual(decode_input_json(encode_input_json(value)), value)
            with self.assertRaisesRegex(ValueError, 'bound'):
                encode_input_json(value+'a')
            with self.assertRaisesRegex(ValueError, 'bound'):
                decode_input_json(MAGIC+zlib.compress(b'a'*1024))


if __name__ == '__main__':
    unittest.main()
