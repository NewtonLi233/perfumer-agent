"""k paths: the standard path, a path written by the user in three notations, and explicit coordinates."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'python'))
import numpy as np
from ase.build import mx2
from kpath_request import auto_kpath_labelled, explicit_path, label_points, parse_kpath, resolve_kpath
from band_infer import auto_path
from structures import load_structure, to_structure

THIRD = 1 / 3


class UserPaths(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        layer = mx2(formula='WSe2', kind='2H', a=3.32, thickness=3.34, vacuum=9.0)
        layer.pbc = True
        cls.layer = to_structure(layer, name='WSe2')
        cls.gaas = load_structure('GaAs')

    def test_point_names_in_every_spelling_give_the_same_path(self):
        reference = resolve_kpath(self.layer, 'Γ-M-K-Γ')
        self.assertEqual((len(reference[0]), reference[2]), (60, []))
        self.assertEqual(reference[1], {'G': [0, 59], 'M': [22], 'K': [34]})
        self.assertEqual([vertex['label'] for vertex in reference[3]], ['Γ', 'M', 'K', 'Γ'])
        for text in ('GMKG', 'G M K G', 'Gamma → M → K → Gamma', 'gamma-m-k-gamma', 'Γ–M–K–Γ', 'G->M->K->G',
                     'Γ(0,0,0) - M(0.5,0,0) - K(1/3,1/3,0) - Γ(0,0,0)'):
            with self.subTest(text=text):
                q, labels, breaks, _ = resolve_kpath(self.layer, text)
                self.assertTrue(np.allclose(q, reference[0], atol=1e-12))
                self.assertEqual((labels, breaks), (reference[1], []))

    def test_the_path_follows_the_vertices_exactly(self):
        q, labels, _, _ = resolve_kpath(self.layer, 'Γ-M-K-Γ', 90)
        self.assertTrue(np.allclose(q[labels['M'][0]], [0.5, 0, 0]) and np.allclose(q[labels['K'][0]], [THIRD, THIRD, 0]))
        self.assertTrue(np.allclose(q[0], 0) and np.allclose(q[-1], 0))
        between = q[1:labels['M'][0]]
        self.assertTrue(np.allclose(between[:, 1:], 0) and np.all(np.diff(between[:, 0]) > 0))    # straight from Γ to M

    def test_primes_custom_points_and_breaks(self):
        q, labels, _, vertices = resolve_kpath(self.layer, "Γ-K-M-K'-Γ")
        self.assertTrue(np.allclose(q[labels["K'"][0]], [-THIRD, -THIRD, 0]))
        self.assertEqual(vertices[3]['frac'], [-0.333333, -0.333333, 0.0])
        _, labels, _, _ = resolve_kpath(self.layer, 'Γ-Q(0.25,0,0)-M')
        self.assertEqual(sorted(labels), ['G', 'M', 'Q'])
        _, labels, _, _ = resolve_kpath(self.layer, '(0,0,0)-(0.5,0,0)-(0.3333,0.3333,0)')
        self.assertEqual(sorted(labels), ['G', 'K', 'M'])                # unnamed coordinates get the standard names
        q, labels, breaks, vertices = resolve_kpath(self.gaas, 'L-Γ-X-U|K-Γ')
        self.assertEqual(breaks, [labels['K'][0]])
        self.assertIsNone(vertices[4])                                   # the break between U and K
        self.assertEqual(resolve_kpath(self.gaas, 'LGXU,KG')[2], breaks)
        self.assertEqual(parse_kpath('G-M | K-G'), [[('G', None, None), ('M', None, None)], [('K', None, None), ('G', None, None)]])

    def test_quantum_espresso_block_keeps_its_point_counts(self):
        block = 'K_POINTS crystal_b\n4\n0.0 0.0 0.0 30 ! Γ\n0.5 0.0 0.0 20 ! M\n0.333333 0.333333 0.0 40 ! K\n0.0 0.0 0.0 1 ! Γ\n'
        q, labels, breaks, _ = resolve_kpath(self.layer, block)
        self.assertEqual((len(q), labels, breaks), (91, {'G': [0, 90], 'M': [30], 'K': [50]}, []))
        q, labels, breaks, _ = resolve_kpath(self.layer, 'K_POINTS {crystal_b}\n3\n0 0 0 10\n0.5 0 0 0\n0.3333333 0.3333333 0 1')
        self.assertEqual((len(q), breaks), (12, [11]))                    # a zero count is a jump
        q, labels, _, _ = resolve_kpath(self.layer, 'K_POINTS crystal\n3\n0 0 0 1.0\n0.5 0 0 1.0\n0.3333333 0.3333333 0 1.0')
        self.assertEqual((len(q), labels), (3, {'G': [0], 'M': [1], 'K': [2]}))   # a plain list is used as listed
        q, _, _, _ = resolve_kpath(self.layer, '0 0 0 20\n0.5 0 0 20\n0.33333 0.33333 0 1')
        self.assertEqual(len(q), 41)

    def test_unusable_paths_say_what_to_write(self):
        with self.assertRaisesRegex(ValueError, r'^KPATH: A is not a named.*Γ \(0, 0, 0\), M \(0\.5, 0, 0\), K \(0\.3333, 0\.3333, 0\)'):
            resolve_kpath(self.layer, 'Γ-M-K-Γ-A')
        for text in ('', '   ', 'K_POINTS tpiba_b\n2\n0 0 0 10\n1 0 0 1', 'Γ-M(0.5,x,0)', 'K_POINTS crystal_b\n1\n0 0 0 1'):
            with self.subTest(text=text), self.assertRaisesRegex(ValueError, '^KPATH'):
                resolve_kpath(self.layer, text)
        slab = dict(self.layer, pbc=[True, True, False])
        with self.assertRaisesRegex(ValueError, '^KPATH.*third coordinate'):
            resolve_kpath(slab, 'Γ-M(0.5,0,0.5)')

    def test_explicit_coordinates(self):
        vertices = [[0, 0, 0], [0.5, 0, 0], [THIRD, THIRD, 0], [0, 0, 0]]
        q, labels, breaks = explicit_path(self.layer, vertices, 60)
        self.assertEqual((len(q), labels, breaks), (60, {'G': [0, 59], 'M': [22], 'K': [34]}, []))
        # A list as long as the sampling is used as given, with the standard names and the path's own breaks.
        dense = auto_kpath_labelled(self.gaas['lattice'], 80, [True] * 3)
        q, labels, breaks = explicit_path(self.gaas, dense[0].tolist(), 60)
        self.assertEqual((len(q), labels, breaks), (80, dense[1], dense[3]))
        self.assertEqual(explicit_path(self.layer, [[0, 0, 0]], 60)[1], {'G': [0]})
        self.assertEqual(label_points(self.layer, [[-0.5, 0.5, 0], [THIRD, -2 * THIRD, 0], [0.1, 0.2, 0]]), {'M': [0], 'K': [1]})

    def test_standard_path_never_has_too_few_points_for_its_vertices(self):
        for count in (10, 12, 20, 60):
            q, labels, _, breaks = auto_path(self.gaas, count)
            with self.subTest(count=count):
                self.assertGreaterEqual(len(q), 10)
                self.assertEqual(len(breaks), 1)                          # fcc: one jump, U | K
                self.assertEqual(sorted(labels), ['G', 'K', 'L', 'U', 'W', 'X'])


if __name__ == '__main__':
    unittest.main()
