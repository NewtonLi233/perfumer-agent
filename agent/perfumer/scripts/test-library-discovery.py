"""Input-only discovery, strict geometry boundaries, and lightweight worker integration."""
from contextlib import closing
from copy import deepcopy
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

APP = Path(__file__).resolve().parents[1]
ROOT = APP.parents[1]
sys.path.insert(0, str(APP / 'python'))
import material_library as library
import worker
from structures import load_structure, fingerprint

spec = importlib.util.spec_from_file_location('library_fixtures', APP / 'scripts/test-material-library.py')
fixtures = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixtures)


class DiscoveryTests(unittest.TestCase):
    setUp = fixtures.ReadOnlyLibraryTests.setUp
    add_record = fixtures.ReadOnlyLibraryTests.add_record

    def test_reduced_formulas_parentheses_nested_groups_and_subscripts(self):
        expected = library.formula_composition_key('Dy2H6O6')
        for formula in ['Dy(HO)3', 'Dy(OH)3', 'Dy₂H₆O₆', 'Dy4 H12 O12', 'Dy[(OH)3]']:
            self.assertEqual(library.formula_composition_key(formula), expected, formula)
        self.assertNotEqual(library.formula_composition_key('DyH2O3'), expected)
        for invalid in ['', 'mp-%', "Si' OR 1=1", '../Si.cif', '2H2O', 'Xx2', 'Si0', 'Si1.5',
                        'Dy()', 'Dy(OH', 'Dy(OH]', 'H1000001', '('*10+'Si'+')'*10, None, True]:
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                library.formula_composition_key(invalid)

    def test_bounded_ordered_pages_and_exact_mp_id(self):
        for number in [3, 1, 2]:
            self.add_record(number, fixtures.library_input(cutoff=400.+number))
        before = (self.folder / library.DATABASE_NAME).read_bytes()
        first = library.search_material_library('Ge2Si2', limit=2, library_dir=self.folder)
        self.assertEqual([c['record_id'] for c in first['candidates']], [1, 2])
        self.assertEqual((first['total'], first['has_more'], first['next_offset']), (3, True, 2))
        self.assertFalse(first['geometry_match'])
        second = library.search_material_library('GeSi', limit=2, offset=2, library_dir=self.folder)
        self.assertEqual([c['record_id'] for c in second['candidates']], [3])
        self.assertFalse(second['has_more']); self.assertIsNone(second['next_offset'])
        exact = library.search_material_library('mp-2', library_dir=self.folder)
        self.assertEqual([c['record_id'] for c in exact['candidates']], [2])
        self.assertEqual(exact['candidates'][0]['input_summary']['plane_wave_cutoff_ev']['value'], 402.)
        self.assertEqual(library.search_material_library('mp-20', library_dir=self.folder)['total'], 0)
        # Materials Project's letter spelling of the same number (base 26, a=0): mp-aaaaaaac is mp-2.
        letters = library.search_material_library('mp-aaaaaaac', library_dir=self.folder)
        self.assertEqual((letters['query'], [c['record_id'] for c in letters['candidates']]), ('mp-2', [2]))
        self.assertEqual(library.search_material_library('mp-aaaaaaau', library_dir=self.folder)['total'], 0)
        self.assertEqual((self.folder / library.DATABASE_NAME).read_bytes(), before)

    def test_invalid_parameters_do_not_open_or_create_a_library(self):
        with patch.object(library, '_connect', side_effect=AssertionError('must not open')):
            for options in [{'limit':0}, {'limit':21}, {'limit':True}, {'offset':-1}, {'offset':10001}, {'offset':1.5}]:
                with self.assertRaises(ValueError):
                    library.search_material_library('Si', library_dir=self.folder, **options)
            for value in [True, 0, -1, 1.5, '../file', '1 OR 1=1', '１', '9'*300]:
                with self.assertRaises(ValueError):
                    library.load_material_library_structure(value, self.folder, self.folder)

    def test_export_does_not_overwrite_and_never_exports_conditions_or_outputs(self):
        value = self.add_record(1)
        workspace = self.folder / 'workspace'; workspace.mkdir()
        first = library.load_material_library_structure(1, workspace, self.folder)
        second = library.load_material_library_structure(1, workspace, self.folder)
        self.assertNotEqual(first['structure_path'], second['structure_path'])
        for result in [first, second]:
            # Relative to the conversation workspace, like every other structure_path a tool returns.
            self.assertEqual(Path(result['structure_path']).name, result['structure_path'])
            path = workspace.resolve() / result['structure_path']
            self.assertTrue(path.is_file())
            loaded = load_structure(str(path))
            self.assertEqual(loaded, library.normalize_structure(value['structure']))
            self.assertEqual(set(loaded), {'lattice', 'pbc', 'sites'})
            self.assertFalse(result['qe_verified'])
        marker = workspace / 'library-input-1-collision.json'; marker.write_text('keep', encoding='utf-8')
        with patch.object(library.secrets, 'token_hex', return_value='collision'), self.assertRaises(FileExistsError):
            library.load_material_library_structure(1, workspace, self.folder)
        self.assertEqual(marker.read_text(encoding='utf-8'), 'keep')

    def test_digest_and_input_only_guards_apply_to_search_and_export(self):
        value = self.add_record(1)
        with closing(sqlite3.connect(self.folder / library.DATABASE_NAME)) as db, db:
            db.execute('UPDATE records SET input_sha256=?', ('0'*64,))
        with self.assertRaisesRegex(ValueError, 'SHA256'):
            library.search_material_library('GeSi', library_dir=self.folder)
        value['output'] = 'forbidden reference output'
        with closing(sqlite3.connect(self.folder / library.DATABASE_NAME)) as db, db:
            db.execute('UPDATE records SET input_json=?,input_sha256=?',
                       (library.canonical_json(value), library.input_sha256(value)))
        with self.assertRaisesRegex(ValueError, 'input-only'):
            library.load_material_library_structure(1, self.folder, self.folder)
        with self.assertRaisesRegex(ValueError, 'input-only'):
            library.search_material_library('mp-1', library_dir=self.folder)


class InstalledLibraryIntegration(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not os.environ.get('PERFUMER_TEST_LIBRARY') or not os.environ.get('PERFUMER_TEST_DY_CIF'):
            raise unittest.SkipTest('Optional corpus integration requires explicit fixture paths.')
        cls.library_dir = Path(os.environ['PERFUMER_TEST_LIBRARY'])
        cls.upload = Path(os.environ['PERFUMER_TEST_DY_CIF'])
        if not (cls.library_dir / library.DATABASE_NAME).is_file() or not cls.upload.is_file():
            raise unittest.SkipTest('Installed read-only library and recorded Dy CIF are required.')

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='perfumer-library-discovery-')
        self.addCleanup(self.temp.cleanup)
        self.workspace = Path(self.temp.name)
        self.sequence = 0

    def invoke(self, tool, params, *, forbid_structure=False, cancelled=False):
        self.sequence += 1
        target = self.workspace / f'result-{self.sequence}.json'
        job = {'workspace': str(self.workspace), 'resultPath': str(target), 'tool':tool, 'params':params}
        if cancelled:
            cancel = self.workspace / 'cancel'; cancel.touch(); job['cancelPath'] = str(cancel)
        path = self.workspace / f'job-{self.sequence}.json'
        path.write_text(json.dumps(job), encoding='utf-8')
        with patch.dict(os.environ, {'PERFUMER_MATERIAL_LIBRARY_DIR':str(self.library_dir)}), \
                patch.object(sys, 'argv', ['worker.py',str(path)]):
            if forbid_structure:
                with patch.object(worker, 'load_structure', side_effect=AssertionError('Discovery must not load GeSi')):
                    worker.main()
            else:
                worker.main()
        return json.loads(target.read_text(encoding='utf-8'))

    def test_actual_dy_search_forms_and_mp_id_return_the_same_input(self):
        database = self.library_dir / library.DATABASE_NAME
        before = database.stat()
        for query in ['Dy(HO)3', 'Dy2H6O6', 'mp-24074']:
            result = self.invoke('search_material_library', {'query':query}, forbid_structure=True)
            self.assertEqual(result['total'], 1)
            candidate = result['candidates'][0]
            self.assertEqual((candidate['record_id'], candidate['mp_id'], candidate['n_atoms']), (26087,'mp-24074',14))
            self.assertEqual(candidate['input_summary']['n_kpoints'], 129)
            self.assertFalse(candidate['input_summary']['spin_orbit']['value'])
            self.assertTrue(candidate['input_summary']['spin_orbit']['known'])
        after = database.stat()
        self.assertEqual((before.st_size,before.st_mtime_ns), (after.st_size,after.st_mtime_ns))
        self.assertNotIn('band_infer', sys.modules)
        self.assertNotIn('relax_infer', sys.modules)

    def test_loaded_record_inspects_and_routes_exact_library_input_without_replacing_uploaded_cif(self):
        before = hashlib.sha256(self.upload.read_bytes()).hexdigest()
        source = load_structure(str(self.upload))
        original = deepcopy(source)
        result = self.invoke('load_material_library_structure', {'record_id':26087}, forbid_structure=True)
        loaded = load_structure(result['structure_path'])
        self.assertEqual(loaded, library.normalize_structure(library.load_input(26087, self.library_dir)['structure']))
        inspected = self.invoke('inspect_structure', {'structure_spec':result['structure_path']})
        self.assertEqual(inspected['material_library']['record_id'], 26087)
        self.assertIsNone(library.match_same_cell(source, loaded))
        self.assertEqual(library.lookup_structure(source, self.library_dir)['status'], 'none')
        self.assertNotEqual(fingerprint(source), fingerprint(loaded))
        calls = []
        def model(structure, **options):
            calls.append((deepcopy(structure), options))
            return {'input_structure':library.normalize_structure(options['library_input']['structure'])}
        with patch.dict(sys.modules, {'band_infer':types.SimpleNamespace(predict_bands=model),
                                     'result_exports':types.SimpleNamespace(export_result=lambda *args: None)}):
            predicted = self.invoke('predict_band_structure', {'structure_spec':result['structure_path'],
                'use_relaxed':False, 'library_mode':'required', 'library_record_id':26087})
            with self.assertRaisesRegex(ValueError, 'does not match this uploaded structure'):
                self.invoke('predict_band_structure', {'structure_spec':str(self.upload),
                    'use_relaxed':False, 'library_record_id':26087})
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][0], loaded)
        self.assertEqual(len(calls[0][1]['library_input']['k_geometry']['kpoints_fractional']), 129)
        self.assertTrue(predicted['material_library']['reused'])
        self.assertEqual(source, original)
        self.assertEqual(hashlib.sha256(self.upload.read_bytes()).hexdigest(), before)

    def test_worker_cancel_and_unknown_parameters_stop_before_export(self):
        with self.assertRaisesRegex(RuntimeError, 'cancelled'):
            self.invoke('load_material_library_structure', {'record_id':26087}, cancelled=True)
        self.assertEqual(list(self.workspace.glob('library-input-*')), [])
        with self.assertRaisesRegex(ValueError, 'Unsupported parameters'):
            self.invoke('load_material_library_structure', {'record_id':26087,'path':'../outside.json'})


if __name__ == '__main__':
    unittest.main(verbosity=2)
