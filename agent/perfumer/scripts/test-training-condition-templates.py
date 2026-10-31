from copy import deepcopy
import hashlib
import json
from pathlib import Path
import sys
import unittest
import zlib
import numpy as np

APP = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(APP / 'python'))
import training_condition_templates as templates


class TrainingConditions(unittest.TestCase):
    def setUp(self):
        self.request = json.loads((APP / 'examples/band-v2/WSe2-request.json').read_text(encoding='utf-8'))
        self.pc = deepcopy(self.request['physical_conditions'])
        self.n = len(self.request['structure']['sites'])

    def test_complete_trained_features_survive_projection_and_compression(self):
        projected, audit = templates.project_training_conditions(self.pc, self.n)
        schema, vendor = templates._frozen()
        before = vendor.extract_physics(self.request)
        changed = {**self.request, 'physical_conditions': projected}
        after = vendor.extract_physics(changed)
        for group, old, new in [('global', [before[0]], [after[0]]), ('node', before[1], after[1])]:
            for a, b in zip(old, new):
                np.testing.assert_array_equal(vendor.encode_features(a, schema[group]), vendor.encode_features(b, schema[group]))
        blob, digest, metadata = templates.pack_training_conditions(self.pc, self.n)
        self.assertEqual(templates.decode_training_conditions(blob, digest), projected)
        self.assertTrue(audit['trained_known_feature_values_preserved'])
        self.assertEqual(metadata['projection_version'], templates.PROJECTION_VERSION)

    def test_untrained_known_fields_and_free_text_are_not_packaged(self):
        self.pc['precision']['charge_density_cutoff_ev'] = 98765.0
        self.pc['known_mask']['precision']['charge_density_cutoff_ev'] = True
        self.pc['source_file'] = 'PRIVATE_PATH_SENTINEL'
        self.pc['known_mask']['source_file'] = True
        projected, audit = templates.project_training_conditions(self.pc, self.n)
        self.assertIsNone(projected['precision']['charge_density_cutoff_ev'])
        self.assertFalse(projected['known_mask']['precision']['charge_density_cutoff_ev'])
        self.assertIn('precision.charge_density_cutoff_ev', audit['removed_known_fields'])
        self.assertNotIn(b'PRIVATE_PATH_SENTINEL', templates.canonical_bytes(projected))
        self.assertNotIn('source_file', projected)

    def test_node_moments_are_preserved_despite_unknown_global_field(self):
        values = [float(i) for i in range(self.n)]
        self.pc['spin']['initial_moments_mu_b'] = values
        self.pc['known_mask']['spin']['initial_moments_mu_b'] = [True] * self.n
        projected, _ = templates.project_training_conditions(self.pc, self.n)
        self.assertEqual(projected['spin']['initial_moments_mu_b'], values)
        self.assertEqual(projected['known_mask']['spin']['initial_moments_mu_b'], [True] * self.n)

    def test_site_mismatch_and_unreviewed_multi_term_shapes_reject_template(self):
        self.pc['pseudopotentials']['by_site'] = []
        self.pc['known_mask']['pseudopotentials']['by_site'] = []
        with self.assertRaisesRegex(ValueError, 'site-aligned'):
            templates.project_training_conditions(self.pc, self.n)
        pc = deepcopy(self.request['physical_conditions'])
        term = {'site_indices': [0], 'element': 'W', 'orbital': 'd', 'u_ev': 1.}
        mask = {'site_indices': [True], 'element': True, 'orbital': True, 'u_ev': True}
        pc['hubbard']['terms'] = [deepcopy(term), deepcopy(term)]
        pc['known_mask']['hubbard']['terms'] = [deepcopy(mask), deepcopy(mask)]
        with self.assertRaisesRegex(ValueError, 'multi-term'):
            templates.project_training_conditions(pc, self.n)

    def test_corruption_trailing_data_and_decompression_bombs_are_rejected(self):
        blob, digest, _ = templates.pack_training_conditions(self.pc, self.n)
        with self.assertRaisesRegex(ValueError, 'digest'):
            templates.decode_training_conditions(blob, bytes(32))
        with self.assertRaisesRegex(ValueError, 'stream'):
            templates.decode_training_conditions(blob + b'extra', digest)
        oversized = b' ' * (templates.MAX_PAYLOAD_BYTES + 1)
        with self.assertRaisesRegex(ValueError, 'oversized'):
            templates.decode_training_conditions(zlib.compress(oversized), hashlib.sha256(oversized).digest())


if __name__ == '__main__':
    unittest.main(verbosity=2)
