"""Fast numerical regressions for canonical input and tied periodic neighbors."""
from pathlib import Path
import sys
import unittest
import numpy as np

ROOT = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(ROOT / 'band_package'), str(ROOT / 'band8-prediction')]
from periodic_geometry import canonical_periodic_geometry
from exp.band2.features import periodic_graph


class PeriodicGeometryTests(unittest.TestCase):
    def test_origins_wrapping_permutation_and_hubbard_site_values(self):
        rng = np.random.default_rng(932)
        species = ['Si', 'O', 'Si', 'Ge', 'O']
        frac = rng.random((5, 3))
        hubbard = np.array([0., 1., 2., 3., 4.])
        expected = canonical_periodic_geometry(species, frac, hubbard)
        for _ in range(100):
            order = rng.permutation(5)
            changed = (frac + rng.uniform(-2, 2, 3)) % 1 + rng.integers(-5, 6, (5, 3))
            actual = canonical_periodic_geometry([species[i] for i in order], changed[order], hubbard[order])
            self.assertEqual(actual[0], expected[0])
            np.testing.assert_array_equal(actual[1], expected[1])
            np.testing.assert_array_equal(actual[2], expected[2])

    def test_complete_candidate_comparison_breaks_symmetric_anchor_tie(self):
        species = ['Si', 'Si']
        a = canonical_periodic_geometry(species, [[0, 0, 0], [.25, .25, .25]])
        b = canonical_periodic_geometry(species, [[.15, .15, .15], [.9, .9, .9]])
        np.testing.assert_array_equal(a[1], b[1])

    def test_neighbor_shell_is_stable_before_canonicalization(self):
        lattice = np.array([[0, 2.71545, 2.71545], [2.71545, 0, 2.71545], [2.71545, 2.71545, 0]])
        frac = np.array([[0., 0., 0.], [.25, .25, .25]])
        src, dst, shifts, vectors = periodic_graph(lattice, frac)
        translated = frac + .9
        wraps = np.floor(translated)
        s, d, t, v = periodic_graph(lattice, translated % 1)
        np.testing.assert_array_equal(s, src)
        np.testing.assert_array_equal(d, dst)
        np.testing.assert_array_equal(t - wraps[d] + wraps[s], shifts)
        np.testing.assert_allclose(v, vectors, atol=1e-12, rtol=0)
        self.assertEqual(len(src), 64)

    def test_non_equivalent_site_values_and_positions_remain_distinguishable(self):
        a = canonical_periodic_geometry(['Si', 'Ge'], [[0, 0, 0], [.2, .3, .4]], [0, 4])
        b = canonical_periodic_geometry(['Si', 'Ge'], [[0, 0, 0], [.2, .31, .4]], [0, 4])
        self.assertFalse(np.array_equal(a[1], b[1]))
        c = canonical_periodic_geometry(['Si', 'Ge'], [[0, 0, 0], [.2, .3, .4]], [4, 0])
        self.assertFalse(np.array_equal(a[2], c[2]))

    def test_invalid_coordinates_rejected(self):
        for frac in ([], [[float('nan'), 0, 0]], [[0, 0]]):
            with self.assertRaises(ValueError):
                canonical_periodic_geometry(['Si'], frac)


if __name__ == '__main__':
    unittest.main()
