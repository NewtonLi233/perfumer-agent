"""Every structure format a user uploads reads correctly, and every unreadable input fails with a named reason."""
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'python'))
import numpy as np
from ase import Atoms
from ase.io import write
from ase.units import Bohr
from qe_input import read_pw_input
from structures import chemical_formula, inspect_structure, load_structure, make_supercell

LATTICE = [[0, 2.8265, 2.8265], [2.8265, 0, 2.8265], [2.8265, 2.8265, 0]]
PARTIAL_CIF = """data_partial
_cell_length_a 5.5
_cell_length_b 5.5
_cell_length_c 5.5
_cell_angle_alpha 90
_cell_angle_beta 90
_cell_angle_gamma 90
_symmetry_space_group_name_H-M 'F d -3 m'
_symmetry_Int_Tables_number 227
loop_
_atom_site_label
_atom_site_type_symbol
_atom_site_fract_x
_atom_site_fract_y
_atom_site_fract_z
_atom_site_occupancy
Si1 Si 0.125 0.125 0.125 0.5
Ge1 Ge 0.125 0.125 0.125 0.5
"""
QE_HEXAGONAL = """&CONTROL
   calculation = 'scf',
   prefix = 'WSe2',
/
&SYSTEM
   ibrav = 4,
   A = 3.320,
   C = 20,
   nat = 3,
   ntyp = 2,
   ecutwfc = 60.0,   ! comment after a value
/
&ELECTRONS
   conv_thr = 1.0d-10
/
ATOMIC_SPECIES
  W 183.84 W.UPF
  Se 78.97 Se.UPF
ATOMIC_POSITIONS {crystal}
W        0.333333335   0.666666666   0.260206533
Se       0.666666667   0.333333332   0.177305302
Se       0.666666668   0.333333332   0.343107764
K_POINTS {automatic}
  16 16 1 0 0 0
"""


def system_cell(system):
    text = ('&SYSTEM\n' + ''.join(f'  {key} = {value},\n' for key, value in system.items())
            + '  nat = 1, ntyp = 1\n/\nATOMIC_SPECIES\n Si 28 Si.UPF\nATOMIC_POSITIONS crystal\nSi 0 0 0\nK_POINTS gamma\n')
    return read_pw_input(text).cell


class StructureFormats(unittest.TestCase):
    def setUp(self):
        self.folder = Path(tempfile.mkdtemp(prefix='perfumer-formats-'))
        self.gaas = Atoms('GaAs', scaled_positions=[[0, 0, 0], [.25, .25, .25]], cell=LATTICE, pbc=True)

    def save(self, name, data, encoding='utf-8'):
        path = self.folder / name
        path.write_bytes(data if isinstance(data, bytes) else data.encode(encoding))
        return name

    def formula(self, spec):
        structure = load_structure(spec, self.folder)
        return chemical_formula([site['element'] for site in structure['sites']]), len(structure['sites'])

    def test_every_supported_file_format_reads(self):
        for kind, name in (('cif', 'a.cif'), ('vasp', 'POSCAR'), ('vasp', 'b.vasp'), ('extxyz', 'c.xyz'), ('xsf', 'd.xsf'), ('espresso-in', 'e.pwi')):
            extra = dict(pseudopotentials={'Ga': 'Ga.UPF', 'As': 'As.UPF'}) if kind == 'espresso-in' else {}
            write(str(self.folder / name), self.gaas, format=kind, **extra)
            with self.subTest(name=name):
                self.assertEqual(self.formula(name), ('GaAs', 2))

    def test_format_is_recognised_from_content_whatever_the_name_or_encoding(self):
        write(str(self.folder / 'a.cif'), self.gaas, format='cif')
        write(str(self.folder / 'POSCAR'), self.gaas, format='vasp')
        write(str(self.folder / 'c.xyz'), self.gaas, format='extxyz')
        cif, poscar, xyz = ((self.folder / name).read_text(encoding='utf-8') for name in ('a.cif', 'POSCAR', 'c.xyz'))
        cases = {'bom.cif': b'\xef\xbb\xbf' + cif.encode(), 'crlf.cif': cif.replace('\n', '\r\n'), 'structure.txt': cif,
                 'POSCAR.txt': poscar, 'MoS2.CONTCAR': poscar, 'bom.xyz': b'\xef\xbb\xbf' + xyz.encode()}
        for name, data in cases.items():
            with self.subTest(name=name):
                self.assertEqual(self.formula(self.save(name, data)), ('GaAs', 2))
        self.assertEqual(self.formula(self.save('utf16.cif', cif, 'utf-16')), ('GaAs', 2))

    def test_quantum_espresso_input_with_a_bravais_index(self):
        structure = load_structure(self.save('WSe2_scf.in', QE_HEXAGONAL), self.folder)
        self.assertEqual(chemical_formula([site['element'] for site in structure['sites']]), 'WSe2')
        from structures import to_atoms
        self.assertTrue(np.allclose(to_atoms(structure).cell.cellpar(), [3.32, 3.32, 20, 90, 90, 120], atol=1e-6))
        self.assertEqual(inspect_structure(structure)['layer_count'], 1)
        slab = load_structure(self.save('slab.in', QE_HEXAGONAL.replace("ecutwfc = 60.0,", "ecutwfc = 60.0,\n   assume_isolated = '2D',")), self.folder)
        self.assertEqual(slab['pbc'], [True, True, False])

    def test_every_bravais_index_gives_its_lattice(self):
        a, b, c = 4.0, 5.0, 6.0
        angle = lambda cosine: float(np.degrees(np.arccos(cosine)))
        expected = {
            1: (dict(ibrav=1, A=a), [a, a, a, 90, 90, 90]),
            2: (dict(ibrav=2, A=a), [a / 2 ** .5] * 3 + [60, 60, 60]),
            -3: (dict(ibrav=-3, A=a), [a * 3 ** .5 / 2] * 3 + [109.4712] * 3),
            4: (dict(ibrav=4, A=a, C=c), [a, a, c, 90, 90, 120]),
            5: (dict(ibrav=5, A=a, cosAB=0.3), [a, a, a] + [angle(0.3)] * 3),
            -5: (dict(ibrav=-5, A=a, cosAB=0.3), [a, a, a] + [angle(0.3)] * 3),
            6: (dict(ibrav=6, A=a, C=c), [a, a, c, 90, 90, 90]),
            8: (dict(ibrav=8, A=a, B=b, C=c), [a, b, c, 90, 90, 90]),
            12: (dict(ibrav=12, A=a, B=b, C=c, cosAB=0.2), [a, b, c, 90, 90, angle(0.2)]),
            -12: (dict(ibrav=-12, A=a, B=b, C=c, cosAC=0.2), [a, b, c, 90, angle(0.2), 90]),
            14: (dict(ibrav=14, A=a, B=b, C=c, cosAB=0.2, cosAC=0.1, cosBC=0.3), [a, b, c, angle(0.3), angle(0.1), angle(0.2)]),
        }
        for index, (system, parameters) in expected.items():
            with self.subTest(ibrav=index):
                self.assertTrue(np.allclose(system_cell(system).cellpar(), parameters, atol=1e-3))
        # Centred lattices: the conventional volume divided by the number of lattice points.
        for index, points in {3: 2, -3: 2, 2: 4, 7: 2, 9: 2, -9: 2, 91: 2, 10: 4, 11: 2}.items():
            volume = a ** 3 if abs(index) in (2, 3) else a * a * c if index == 7 else a * b * c
            with self.subTest(ibrav=index):
                self.assertAlmostEqual(system_cell(dict(ibrav=index, A=a, B=b, C=c)).volume, volume / points, places=6)
        for index, key in {13: 'cosAB', -13: 'cosAC'}.items():
            self.assertAlmostEqual(system_cell({'ibrav': index, 'A': a, 'B': b, 'C': c, key: 0.2}).volume, a * b * c * 0.96 ** .5 / 2, places=6)
        celldm = system_cell({'ibrav': 4, 'celldm(1)': a / Bohr, 'celldm(3)': c / a})
        self.assertTrue(np.allclose(celldm.cellpar(), [a, a, c, 90, 90, 120], atol=1e-6))

    def test_unusable_files_name_their_reason(self):
        cases = {
            'PARTIAL_OCCUPANCY': self.save('partial.cif', PARTIAL_CIF),
            'XYZ_NO_LATTICE': self.save('plain.xyz', '2\ncomment\nGa 0 0 0\nAs 1.4 1.4 1.4\n'),
            'QE_INPUT': self.save('bad.in', '&CONTROL\n calculation = "scf"\n/\n&SYSTEM\n ibrav = 1\n/\n'),
            'STRUCTURE_FILE': self.save('notes.txt', 'this is not a crystal structure\n'),
            'STRUCTURE_NOT_FOUND': 'uploads/none.cif',
            'STRUCTURE_JSON': self.save('array.json', '[1, 2, 3]'),
        }
        for code, spec in cases.items():
            with self.subTest(code=code), self.assertRaisesRegex(ValueError, '^' + code):
                load_structure(spec, self.folder)
        with self.assertRaises(ValueError) as caught:
            load_structure('uploads/none.cif', self.folder)
        self.assertNotIn(str(self.folder), str(caught.exception))       # no host path in the message

    def test_json_structures_in_common_spellings(self):
        sites = [{'element': 'Ga', 'frac': [0, 0, 0]}, {'element': 'As', 'frac': [.25, .25, .25]}]
        plain = {'lattice': LATTICE, 'sites': sites}
        self.assertIs(load_structure(plain), plain)                      # a valid structure is used untouched
        variants = {
            'cartesian': {'lattice': LATTICE, 'sites': [{'element': 'Ga', 'xyz': [0, 0, 0]}, {'element': 'As', 'xyz': [1.41325, 1.41325, 1.41325]}]},
            'lower case': {'lattice': LATTICE, 'sites': [{'element': 'ga', 'frac': [0, 0, 0]}, {'element': 'as', 'frac': [.25, .25, .25]}]},
            'pymatgen': {'@class': 'Structure', 'lattice': {'matrix': LATTICE, 'pbc': [True, True, True]}, 'sites': [
                {'species': [{'element': 'Ga', 'occu': 1}], 'abc': [0, 0, 0]}, {'species': [{'element': 'As', 'occu': 1}], 'abc': [.25, .25, .25]}]},
        }
        for name, data in variants.items():
            with self.subTest(name=name):
                structure = load_structure(data)
                self.assertEqual([site['element'] for site in structure['sites']], ['Ga', 'As'])
                self.assertTrue(np.allclose([site['frac'] for site in structure['sites']], [[0, 0, 0], [.25, .25, .25]], atol=1e-6))
        self.assertEqual(self.formula(self.save('inline.txt', json.dumps(plain))), ('GaAs', 2))
        for code, data in {
            'STRUCTURE_JSON': {'lattice': LATTICE, 'sites': [{'element': 'Xx', 'frac': [0, 0, 0]}]},
            'STRUCTURE_JSON.*frac': {'lattice': LATTICE, 'sites': [{'element': 'Ga'}]},
            'STRUCTURE_JSON.*lattice': {'sites': sites},
            'PARTIAL_OCCUPANCY': {'lattice': {'matrix': LATTICE}, 'sites': [{'species': [{'element': 'Si', 'occu': .5}, {'element': 'Ge', 'occu': .5}], 'abc': [0, 0, 0]}]},
            'ATOMS_OVERLAP': {'lattice': LATTICE, 'sites': [{'element': 'Ga', 'frac': [0, 0, 0]}, {'element': 'As', 'frac': [0, 0, 0]}]},
        }.items():
            with self.subTest(code=code), self.assertRaisesRegex(ValueError, code):
                load_structure(data)

    def test_formulas_read_cation_first(self):
        for symbols, expected in ((['As', 'Ga'], 'GaAs'), (['Ge', 'Si'], 'GeSi'), (['Cl', 'Na'] * 4, 'NaCl'), (['Se', 'Se', 'W'], 'WSe2'),
                                  (['Ga', 'Ga', 'As', 'P'], 'Ga2AsP'), (['Mo', 'Se', 'Se', 'W', 'Se', 'Se'], 'MoWSe4'), (['C', 'Si'], 'SiC'),
                                  (['N', 'B'], 'BN'), (['O', 'Ti', 'O'], 'TiO2')):
            self.assertEqual(chemical_formula(symbols), expected)
        report = inspect_structure(load_structure('GaAs'))
        self.assertEqual((report['formula'], report['reduced_formula'], report['layer_count']), ('AsGa', 'GaAs', None))
        self.assertIn('Three-dimensional crystal', report['interpretation'])

    def test_built_in_monolayer_example(self):
        # The built-in WSe2 cell is one trigonal-prismatic layer with the PBE lattice of the Materials Project
        # (mp-1023936), used as supplied: nothing has to be cut from it.
        layer = load_structure('WSe2')
        report = inspect_structure(layer)
        self.assertEqual((report['reduced_formula'], report['n_atoms'], report['layer_count']), ('WSe2', 3, 1))
        self.assertAlmostEqual(report['vacuum_gap_A'], 13.3336, places=3)
        self.assertAlmostEqual(report['thickness_A'], 3.3245, places=3)
        cell = np.array(layer['lattice'])
        self.assertAlmostEqual(float(np.linalg.norm(cell[0])), 3.31794, places=4)
        self.assertAlmostEqual(float(np.degrees(np.arccos(cell[0] @ cell[1] / np.linalg.norm(cell[0]) / np.linalg.norm(cell[1])))), 120., places=3)
        tungsten = next(np.array(site['frac']) for site in layer['sites'] if site['element'] == 'W')
        bonds = []
        for site in layer['sites']:
            if site['element'] == 'Se':
                delta = np.array(site['frac']) - tungsten; delta[:2] -= np.round(delta[:2])
                bonds.append(float(np.linalg.norm(delta @ cell)))
        self.assertEqual(len(bonds), 2)
        for bond in bonds:
            self.assertAlmostEqual(bond, 2.5363, places=3)
        # GeSi was a built-in example up to 1.6.0 and stays readable for conversations saved then.
        self.assertEqual(inspect_structure(load_structure('GeSi'))['n_atoms'], 2)

    def test_supercell(self):
        result = make_supercell(load_structure('Si'), self.folder, [2, 2, 2])
        self.assertEqual((result['formula'], result['n_atoms']), ('Si', 16))
        saved = load_structure(result['structure_path'], self.folder)
        self.assertEqual(len(saved['sites']), 16)
        self.assertEqual(saved['preparation']['operation'], 'make_supercell')
        for repeat in ([1, 1, 1], [2, 2], [9, 1, 1], 'x', [2.0, 1, 1]):
            with self.subTest(repeat=repeat), self.assertRaisesRegex(ValueError, '^SUPERCELL'):
                make_supercell(load_structure('Si'), self.folder, repeat)


if __name__ == '__main__':
    unittest.main()
