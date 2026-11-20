"""Request estimation regressions and optional real structure-only inference."""
from copy import deepcopy
import json
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch
import numpy as np
import torch

APP = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(APP / 'python'))
import band_infer as bi
# The fixtures below are small Si cells standing in for mocked predictions; the
# six-occupied-band check has its own test in test-band-analysis.py.
bi.require_six_occupied = lambda structure, conditions=None: (None, 6)
from band_input_v2 import ordered_structure
from band_autoselect import initial_request, chemical_electrons, boundary_separation, constraint_reference, assumed_electrons
from structures import fingerprint


def silicon():
    return {'lattice': [[0,2.715,2.715],[2.715,0,2.715],[2.715,2.715,0]],
        'pbc': [True]*3, 'sites': [{'element':'Si','frac':[0,0,0]}, {'element':'Si','frac':[.25,.25,.25]}]}


class AutomaticRequest(unittest.TestCase):
    def setUp(self):
        # This suite tests the fallback policy independently of the evolving
        # metadata index; the separate index suite covers its higher priority.
        self.prior = patch('electronic_prior.lookup', return_value=None)
        self.prior.start()

    def tearDown(self):
        self.prior.stop()

    def test_scalar_si_preflight_clips_low_window_without_fake_paw_count(self):
        with patch.object(bi, 'load_model', side_effect=AssertionError('weights reached')):
            out = bi.validate_band_input(silicon(), kpath_frac=[[0,0,0],[.5,0,0]])
        r = out['band_request_resolution']
        self.assertEqual(out['band_request']['requested_band_indices'], [list(range(1,13))])
        self.assertEqual(r['electron_count']['value'], 8)
        self.assertEqual(r['estimated_occupied_columns_per_channel'], [4])
        self.assertTrue(r['clipped_low_rank_window'])
        self.assertEqual(out['input_conditions']['electron_count'],8)
        self.assertTrue(out['input_conditions']['known_mask']['electron_count'])
        self.assertFalse(r['electron_count']['verified'])
        self.assertTrue(r['provisional'])
        self.assertFalse(out['model_loaded'])

    def test_electron_source_priority_and_unknown_mask(self):
        st = silicon()
        ctx = dict(source='training_request_basis', verified=True, structure_fingerprint=fingerprint(st),
            electron_count=12, spin_channels=1, convention='vb', occupied_bands=[6])
        args = dict(convention=None, requested_band_indices=None, selection_context=ctx)
        _, ranks, _, r = initial_request(st, [[0,0,0]], **args)
        self.assertEqual(r['rank_source'], 'training_request_basis')
        self.assertFalse(r['pilot']['required'])
        checked = bi.validate_band_input(st, kpath_frac=[[0,0,0]], selection_context=ctx)
        self.assertEqual(checked['input_conditions']['electron_count'], 12)
        self.assertTrue(checked['input_conditions']['known_mask']['electron_count'])
        self.assertEqual(checked['input_conditions']['pseudopotentials']['by_site'][0]['type'],'paw')
        pc = {'electron_count': 16, 'known_mask': {'electron_count': True}}
        _, ranks, _, r = initial_request(st, [[0,0,0]], physical_conditions=pc, **args)
        self.assertEqual(r['electron_count']['value'], 16)
        self.assertEqual(ranks[0][0], 3)
        pc['known_mask']['electron_count'] = False
        _, _, _, r = initial_request(st, [[0,0,0]], physical_conditions=pc, **args)
        self.assertEqual(r['electron_count']['value'], 12)

    def test_stale_context_and_wrong_anchor_are_not_trusted(self):
        st = silicon()
        ctx = dict(source='training_request_basis', verified=True, structure_fingerprint='stale',
            electron_count=8, spin_channels=1, convention='fermi', occupied_bands=[3], anchor_kpoint_fractional=[0,0,0])
        _, _, _, r = initial_request(st, [[0,0,0]], selection_context=ctx)
        self.assertEqual(r['electron_count']['source'], 'assumed_paw_valence_estimate')
        ctx['structure_fingerprint'] = fingerprint(st)
        _, _, _, r = initial_request(st, [[.5,0,0]], selection_context=ctx)
        self.assertNotEqual(r['rank_source'], 'training_request_basis')
        self.assertTrue(r['pilot']['required'])
        _, _, _, r = initial_request(st, [[1,0,0]], selection_context=ctx)
        self.assertEqual(r['boundary_per_channel'], [3])
        self.assertFalse(r['pilot']['required'])

    def test_unseen_qe_fields_stay_in_provenance_and_never_enter_model_features(self):
        st=silicon()
        actual={'electron_count':8., 'spin':{'representation':'scalar','spin_orbit':False,'noncollinear':False},
            'precision':{'charge_density_cutoff_ev':7619.187482358114},
            'known_mask':{'electron_count':True,'spin':{'representation':True,'spin_orbit':True,'noncollinear':True},
                          'precision':{'charge_density_cutoff_ev':True}}}
        qe=dict(source='qe_final_xml',verified=True,structure_fingerprint=fingerprint(st),
                 electron_count=16,spin_channels=1,convention='vb',occupied_bands=[8],physical_conditions=actual)
        ctx=dict(source='training_request_basis',verified=True,structure_fingerprint=fingerprint(st),
                 electron_count=8,spin_channels=1,convention='vb',occupied_bands=[4],qe_evidence=qe)
        request,_,_,_,resolution=bi.prepare_band_input(st,kpath_frac=[[0,0,0]],selection_context=ctx)
        self.assertEqual(request['physical_conditions']['precision']['plane_wave_cutoff_ev'],520.)
        self.assertNotIn('charge_density_cutoff_ev',request['physical_conditions']['precision'])
        self.assertEqual(resolution['qe_evidence']['physical_conditions'],actual)
        self.assertEqual(request['physical_conditions']['electron_count'],8)
        self.assertEqual(resolution['basis_comparison']['qe_electron_count'],16)
        self.assertTrue(resolution['basis_comparison']['electron_count_differs'])
        self.assertFalse(resolution['basis_comparison']['rank_offset_applied'])
        schema=json.loads((bi.V2/'feature_schema.json').read_text())
        sample=bi.encode_fixed_input(request,schema)
        for field in schema['global']['fields']:
            if field['count']==0:
                self.assertTrue(torch.equal(sample['physics'][field['offset']:field['offset']+field['width']],torch.zeros(field['width'])),field['name'])
        for field in schema['node']['fields']:
            if field['count']==0:
                values=sample['node_physics'][:,field['offset']:field['offset']+field['width']]
                self.assertTrue(torch.equal(values,torch.zeros_like(values)),field['name'])
        self.assertEqual(ctx['qe_evidence']['physical_conditions'],actual)

    def test_qe_only_electron_count_never_replaces_model_basis(self):
        st=silicon()
        qe=dict(source='qe_final_xml',verified=True,structure_fingerprint=fingerprint(st),
                electron_count=40,spin_channels=1,convention='fermi',occupied_bands=[20],anchor_kpoint_fractional=[0,0,0])
        checked=bi.validate_band_input(st,kpath_frac=[[0,0,0]],selection_context=qe)
        self.assertEqual(checked['band_request_resolution']['electron_count']['value'],8)
        self.assertEqual(checked['band_request']['requested_band_indices'],[list(range(1,13))])
        self.assertEqual(checked['input_conditions']['electron_count'],8)
        self.assertFalse(checked['band_request_resolution']['electron_count']['verified'])
        self.assertEqual(checked['band_request_resolution']['qe_evidence']['electron_count'],40)

    def test_explicit_unseen_fields_rejected_by_preflight_and_predict_before_weights(self):
        original=json.loads((APP/'examples/band-v2/WSe2-request.json').read_text(encoding='utf-8'))
        for field in ('global_cutoff','node_valence'):
            request=deepcopy(original)
            pc=request['physical_conditions']
            if field=='global_cutoff':
                pc['precision']['charge_density_cutoff_ev']=7619.187482358114
                pc['known_mask']['precision']['charge_density_cutoff_ev']=True
            else:
                pc['pseudopotentials']['by_site'][0]['valence_electrons']=12.
                pc['known_mask']['pseudopotentials']['by_site'][0]['valence_electrons']=True
            for function in (bi.validate_band_input,bi.predict_bands):
                with self.subTest(field=field,function=function.__name__), patch.object(bi,'load_model',side_effect=AssertionError('weights reached')):
                    with self.assertRaisesRegex(ValueError,'did not observe known values'):
                        function(ordered_structure(request),model_input=request)

    def test_partial_explicit_choices_and_balanced_spin_are_preserved(self):
        st = silicon()
        ref, ranks, spin, r = initial_request(st, [[0,0,0]], convention='vb', n_spin=2)
        self.assertEqual((ref,spin), ('vb',2))
        self.assertEqual(ranks, [list(range(1,13))]*2)
        self.assertFalse(r['pilot']['required'])
        self.assertTrue(any('Balanced' in x for x in r['assumptions']))
        explicit = [list(range(31,43))]
        _, ranks, _, r = initial_request(st, [[0,0,0]], requested_band_indices=explicit)
        self.assertEqual(ranks, explicit)
        self.assertFalse(r['pilot']['can_change_ranks'])

    def test_reference_heuristic_uses_actual_small_cell_boundary(self):
        _, ranks, _, r = initial_request(silicon(), [[0,0,0]])
        p = np.array([[[-4,-3,-2,-1,1,2,3,4,5,6,7,8]]], dtype=float)
        self.assertEqual(boundary_separation(p, ranks, r), 2.)
        self.assertEqual(constraint_reference(silicon(), 8)[0], 'vb')
        self.assertEqual(constraint_reference(silicon(), 7)[0], 'fermi')

    def test_assumed_valence_defaults_are_not_training_pseudo_claim(self):
        request = json.loads((APP / 'examples/band-v2/WSe2-request.json').read_text(encoding='utf-8'))
        total, table, source, details = assumed_electrons(ordered_structure(request))
        self.assertEqual(total, 24)
        self.assertEqual(table, {'W':12., 'Se':6.})
        self.assertEqual(source, 'assumed_paw_valence_estimate')
        self.assertEqual(details['version'], 'assumed-mp-paw-valence-v1')

    def test_malformed_conditions_fail_with_input_error_before_weights(self):
        for conditions in ([], {'spin':[]}, {'known_mask':True}, {'spin':{'spin_orbit':1}}):
            with self.subTest(conditions=conditions), patch.object(bi,'load_model',side_effect=AssertionError('weights reached')):
                with self.assertRaisesRegex(ValueError,'must be'):
                    bi.predict_bands(silicon(),physical_conditions=conditions)

    def test_bounded_pilot_keeps_explicit_request_single_pass(self):
        class FakeModel:
            hermitian = type('Head', (), {})()
            def __init__(self): self.calls = 0
            def forward_spectrum(self, sample):
                self.calls += 1
                # Reference always above this window: recentering must be capped.
                return torch.arange(-12.,0.).repeat(1,len(sample['k_frac']),1)
        model = FakeModel()
        schema = json.loads((bi.V2 / 'feature_schema.json').read_text())
        with patch.object(bi, 'load_model', return_value=(model,schema,{'provenance':{}})):
            out = bi.predict_bands(silicon(), convention='fermi', kpath_frac=[[0,0,0],[.5,0,0]])
            self.assertEqual(model.calls, 1)  # small-cell window stays at lowest 12
            self.assertEqual(out['requested_band_indices'], [list(range(1,13))])
            self.assertLessEqual(out['band_request_resolution']['inference_pass_count'], 4)
            self.assertFalse(out['analysis']['eligible_for_gap_target'])
            model.calls = 0
            exact = bi.predict_bands(silicon(), convention='vb', requested_band_indices=[list(range(1,13))], kpath_frac=[[0,0,0]])
            self.assertEqual(model.calls, 1)
            self.assertEqual(exact['band_request_resolution']['mode'], 'explicit')

    @unittest.skipUnless(os.environ.get('PERFUMER_BAND_CHECKPOINT'), 'actual checkpoint not configured')
    def test_real_si_al_wse2_structure_only_request(self):
        torch.set_num_threads(2)
        request = json.loads((APP / 'examples/band-v2/WSe2-request.json').read_text(encoding='utf-8'))
        al = {'lattice': [[0,2.025,2.025],[2.025,0,2.025],[2.025,2.025,0]],
              'pbc':[True]*3,'sites':[{'element':'Al','frac':[0,0,0]}]}
        # This file switches off the six-occupied-bands rule (top of the file) to reach the low-rank window policy.
        for st in (silicon(), al, ordered_structure(request)):
            with self.subTest(elements=[s['element'] for s in st['sites']]):
                out = bi.predict_bands(st, n_kpoints=24)
                p = np.asarray(out['eigenvalues_ev'])
                self.assertTrue(np.isfinite(p).all())
                self.assertTrue((np.diff(p, axis=-1) >= 0).all())
                self.assertEqual(p.shape[0], 1)
                self.assertEqual(p.shape[-1], 12)
                self.assertLessEqual(out['band_request_resolution']['inference_pass_count'], 4)
                self.assertFalse(out['band_request_resolution']['provisional'])
                self.assertEqual(out['convention'], 'fermi' if st is al else 'vb')
                if len(st['sites']) == 3:
                    # Monolayer WSe2: six occupied and six empty bands, no clipping.
                    self.assertLess(float(np.abs(p).max()), 100.)
                    self.assertEqual(out['requested_band_indices'], [list(range(7, 19))])
                    self.assertFalse(out['band_request_resolution']['clipped_low_rank_window'])
                    self.assertTrue(1.0 < out['analysis']['band_gap_ev'] < 2.2)
                    self.assertTrue(out['analysis']['eligible_for_gap_target'])
                else:
                    self.assertTrue(out['band_request_resolution']['clipped_low_rank_window'])
                    self.assertEqual(out['band_request_resolution']['resolution_status'],'estimated_uncertain')


if __name__ == '__main__':
    unittest.main(verbosity=2)
