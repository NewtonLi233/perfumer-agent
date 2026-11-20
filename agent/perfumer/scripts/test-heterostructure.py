"""Stacked layers: registry, orientation, interlayer gap, lattice matching and the slab's in-plane band path."""
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'python'))
import numpy as np
from ase import Atoms
from ase.build import graphene, mx2
from heterostructure import STACKINGS, build_heterostructure
from band_infer import auto_path
from structures import inspect_structure, path_periodicity, to_atoms, to_structure


def monolayer(formula, a, thickness=3.32, mirror=False):
    atoms = mx2(formula=formula, kind='2H', a=a, thickness=thickness, vacuum=9.0)
    atoms.pbc = True
    if mirror:                      # the same layer turned by 180 degrees, as the second layer of a 2H crystal
        atoms.positions[:, :2] *= -1
        atoms.wrap()
    return to_structure(atoms, name=formula)


def bulk_2h(formula, a, c=12.9, thickness=3.32):
    """Two layers per cell in the 2H order: the metal of one layer above the chalcogens of the other."""
    first = mx2(formula=formula, kind='2H', a=a, thickness=thickness, vacuum=0.)
    symbols = first.get_chemical_symbols()
    frac = first.get_scaled_positions()
    z = (first.positions[:, 2] - first.positions[:, 2].mean()) / c
    lower = np.column_stack([frac[:, 0], frac[:, 1], 0.25 + z])
    upper = np.column_stack([-frac[:, 0], -frac[:, 1], 0.75 + z]) % 1
    cell = first.cell.array.copy()
    cell[2] = [0, 0, c]
    return to_structure(Atoms(symbols * 2, scaled_positions=np.vstack([lower, upper]), cell=cell, pbc=True), name=formula + '_2H')


class Heterostructures(unittest.TestCase):
    def setUp(self):
        self.folder = Path(tempfile.mkdtemp(prefix='perfumer-hetero-'))
        self.mose2, self.wse2 = monolayer('MoSe2', 3.32), monolayer('WSe2', 3.30)

    def build(self, layers=None, **params):
        return build_heterostructure(layers or [self.mose2, self.wse2], self.folder, params)

    def test_each_named_stacking_puts_the_named_atoms_above_each_other(self):
        expected = {'AB': ['W above Se'], 'AA': ['Se above Se', 'W above Mo'], 'BA': ['Se above Mo'],
                    "AA'": ['Se above Mo', 'W above Se'], "AB'": ['W above Mo'], "A'B": ['Se above Se']}
        self.assertEqual(set(expected), set(STACKINGS))
        for name, above in expected.items():
            with self.subTest(stacking=name):
                stack = self.build(stacking=name)['heterostructure']
                interface = stack['interfaces'][0]
                self.assertEqual(interface['atoms_directly_above'], above)
                self.assertEqual(interface['orientation'], 'aligned' if STACKINGS[name][0] == 0 else 'rotated by 180 degrees')
                # Staggered registries sit closer than eclipsed chalcogens; all are van der Waals distances.
                self.assertTrue(6.2 < interface['interlayer_distance_A'] < (7.2 if 'Se above Se' in above else 6.7))
                self.assertAlmostEqual(interface['closest_atoms']['van_der_waals_fraction'], 0.965, places=2)

    def test_default_stack_is_a_valid_slab_with_layers_in_order(self):
        result = self.build()
        stack, structure = result['heterostructure'], result['structure']
        self.assertEqual((stack['label'], stack['stacking'], stack['n_atoms']), ('MoSe2/WSe2', 'AB', 6))
        self.assertEqual(structure['pbc'], [True, True, False])
        self.assertEqual([site['element'] for site in structure['sites']], ['Mo', 'Se', 'Se', 'W', 'Se', 'Se'])
        atoms = to_atoms(structure)
        z = atoms.positions[:, 2]
        self.assertGreater(z[3:].min() - z[:3].max(), 2.9)                 # the layers do not interpenetrate
        self.assertAlmostEqual(stack['lattice']['a_A'], 3.31, places=3)    # the average lattice
        self.assertAlmostEqual(stack['layers'][0]['strain_percent']['a'], -0.301, places=2)
        self.assertAlmostEqual(stack['layers'][1]['strain_percent']['a'], 0.303, places=2)
        report = result['inspection']
        self.assertEqual((report['layer_count'], report['layer_formulas']), (2, ['MoSe2', 'WSe2']))
        self.assertIn('Slab of 2 stacked layers', report['interpretation'])
        self.assertGreater(stack['cell_c_A'], 2 * (stack['thickness_A'] + 5.29))   # room for the QE 2D relaxation
        saved = self.folder / result['structure_path']
        self.assertTrue(saved.is_file() and (self.folder / result['cif_path']).is_file())

    def test_orientation_comes_from_the_structures_not_from_how_the_files_were_written(self):
        """A layer supplied turned by 180 degrees still gives the requested registry."""
        turned = monolayer('WSe2', 3.30, mirror=True)
        for name in ('AB', "AA'"):
            with self.subTest(stacking=name):
                plain = self.build(stacking=name)['heterostructure']['interfaces'][0]
                other = self.build([self.mose2, turned], stacking=name)['heterostructure']['interfaces'][0]
                self.assertEqual(plain['atoms_directly_above'], other['atoms_directly_above'])
                self.assertEqual(other['same_structure_type'], True)

    def test_layers_are_taken_from_layered_bulk_crystals(self):
        result = self.build([bulk_2h('MoSe2', 3.32), bulk_2h('WSe2', 3.30)], stacking="AA'")
        stack = result['heterostructure']
        self.assertEqual((stack['n_atoms'], stack['layers'][0]['taken_from_layers']), (6, 2))
        self.assertEqual(stack['interfaces'][0]['atoms_directly_above'], ['Se above Mo', 'W above Se'])

    def test_explicit_gap_distance_anchor_and_lattice_choices(self):
        gap = self.build(interlayer_gap_A=3.4)['heterostructure']['interfaces'][0]
        self.assertAlmostEqual(gap['interlayer_gap_A'], 3.4, places=6)
        distance = self.build(interlayer_distance_A=6.5)['heterostructure']['interfaces'][0]
        self.assertAlmostEqual(distance['interlayer_distance_A'], 6.5, places=3)
        anchored = self.build(upper_atom='W', lower_atom='Mo')['heterostructure']
        self.assertEqual((anchored['stacking'], anchored['interfaces'][0]['anchor']), ('custom', 'W above Mo'))
        self.assertAlmostEqual(self.build(lattice='lower')['heterostructure']['lattice']['a_A'], 3.32, places=4)
        self.assertEqual(self.build(stacking='2H')['heterostructure']['stacking'], "AA'")

    def test_three_layers_and_a_graphene_bilayer(self):
        three = self.build([self.mose2, self.wse2, self.mose2])
        self.assertEqual((three['heterostructure']['label'], three['inspection']['layer_count']), ('MoSe2/WSe2/MoSe2', 3))
        sheet = graphene(a=2.46, vacuum=8.0)
        sheet.pbc = True
        carbon = to_structure(sheet, name='graphene')
        bernal = self.build([carbon, carbon])['heterostructure']['interfaces'][0]
        self.assertEqual(bernal['atoms_directly_above'], ['C above C'])              # one of the two carbons, not both
        positions = to_atoms(self.build([carbon, carbon])['structure']).positions
        overlapping = sum(np.linalg.norm(positions[2:, :2] - atom[:2], axis=1).min() < 0.1 for atom in positions[:2])
        self.assertEqual(overlapping, 1)
        self.assertTrue(3.2 < bernal['interlayer_gap_A'] < 3.5)
        both = self.build([carbon, carbon], stacking='AA')['heterostructure']['interfaces'][0]
        self.assertTrue(3.2 < both['interlayer_gap_A'] < 3.5)

    def test_mismatched_lattices_use_a_supercell_or_say_why_not(self):
        sheet = graphene(a=2.46, vacuum=8.0)
        sheet.pbc = True
        stack = self.build([to_structure(sheet, name='graphene'), monolayer('MoS2', 3.16, 3.13)], max_strain_percent=3)['heterostructure']
        self.assertEqual([layer['repeat'] for layer in stack['layers']], [[4, 4], [3, 3]])
        self.assertEqual(stack['n_atoms'], 4 * 4 * 2 + 3 * 3 * 3)
        self.assertEqual(stack['interfaces'][0]['same_structure_type'], False)
        with self.assertRaisesRegex(ValueError, '^HETERO_LATTICE'):
            self.build([to_structure(sheet, name='graphene'), monolayer('MoS2', 3.16, 3.13)], max_strain_percent=0.2)

    def test_wrong_inputs_name_their_reason(self):
        from structures import load_structure
        cases = [('^HETERO_LAYER', dict(layers=[load_structure('GaAs'), self.wse2])),
                 ('^HETERO_STACKING', dict(stacking='zigzag')), ('^HETERO_STACKING', dict(twist_deg=30)),
                 ('^HETERO_STACKING', dict(upper_atom='Te')), ('^HETERO_INPUT', dict(interlayer_gap_A=3.2, interlayer_distance_A=6.5)),
                 ('^HETERO_INPUT.*middle', dict(interlayer_distance_A=3.0)), ('^HETERO_INPUT', dict(vacuum_A=12)),
                 ('^HETERO_INPUT', dict(layers=[self.mose2])), ('^HETERO_INPUT', dict(colour='red'))]
        for pattern, params in cases:
            layers = params.pop('layers', None)
            with self.subTest(pattern=pattern, params=params), self.assertRaisesRegex(ValueError, pattern):
                self.build(layers, **params)

    def test_a_slab_gets_the_in_plane_band_path(self):
        structure = self.build()['structure']
        self.assertEqual(path_periodicity(structure), [True, True, False])
        self.assertEqual(path_periodicity(self.mose2), [True, True, False])       # vacuum, although flagged periodic
        for layer in (structure, self.mose2):
            q, labels, _, breaks = auto_path(layer, 60)
            self.assertEqual((sorted(labels), breaks), (['G', 'K', 'M'], []))
            self.assertEqual(float(np.abs(q[:, 2]).max()), 0.0)
        bulk = bulk_2h('MoSe2', 3.32)
        self.assertEqual(path_periodicity(bulk), [True, True, True])
        self.assertEqual(sorted(auto_path(bulk, 60)[1]), ['A', 'G', 'H', 'K', 'L', 'M'])
        self.assertEqual(inspect_structure(bulk)['interpretation'], 'Layered cell with multiple layers, not a monolayer.')


if __name__ == '__main__':
    unittest.main()
