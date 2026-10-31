"""The selected ML target must reach the immutable numeric encoder unchanged."""
from copy import deepcopy
import json,sys,unittest
from pathlib import Path
from unittest.mock import patch
import numpy as np
import torch
APP=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(APP/'python'))
import band_infer as bi
from band_input_v2 import ordered_structure,build_request
from structures import fingerprint


class TargetProtocol(unittest.TestCase):
    def setUp(self):
        self.request=json.loads((APP/'examples/band-v2/WSe2-request.json').read_text(encoding='utf-8'))
        self.structure=ordered_structure(self.request)
        self.schema=json.loads((bi.V2/'feature_schema.json').read_text())
        self.lookup=patch('electronic_prior.lookup',return_value=None);self.lookup.start()
    def tearDown(self):self.lookup.stop()
    def prepare(self,**kwargs):
        return bi.prepare_band_input(self.structure,kpath_frac=self.request['k_geometry']['kpoints_fractional'],**kwargs)

    def test_default_protocol_matches_training_physics_and_crystal_tensors(self):
        request,st,_,_,resolution=self.prepare()
        self.assertEqual(set(request),set(self.request))
        self.assertEqual(st,self.structure)
        original=bi.encode_supported_input(self.request,self.schema)
        actual=bi.encode_supported_input(request,self.schema)
        for field in ('physics','node_physics','crystal_system','z','pbc','edge_index','edge_dist'):
            self.assertTrue(torch.equal(original[field],actual[field]),field)
        self.assertEqual(request['physical_conditions']['electron_count'],24)
        self.assertTrue(request['physical_conditions']['known_mask']['electron_count'])
        self.assertFalse(resolution['electron_count']['verified'])
        self.assertTrue(resolution['electron_count']['encoded_as_target'])
        unknown=deepcopy(request)
        unknown['physical_conditions']['electron_count']=None
        unknown['physical_conditions']['known_mask']['electron_count']=False
        omitted=bi.encode_supported_input(unknown,self.schema)
        field=next(f for f in self.schema['global']['fields'] if f['name']=='electron_count')
        segment=slice(field['offset'],field['offset']+field['width'])
        self.assertFalse(torch.equal(actual['physics'][segment],omitted['physics'][segment]))
        self.assertEqual(resolution['target_protocol']['kind'],'training_default')

    def test_partial_spin_and_explicit_selectors_do_not_omit_other_target_fields(self):
        pc={'spin':{'representation':'scalar'},'known_mask':{'spin':{'representation':True}}}
        request,_,_,_,resolution=self.prepare(physical_conditions=pc,convention='vb',requested_band_indices=[list(range(7,19))])
        self.assertEqual(request['physical_conditions']['electron_count'],24)
        self.assertEqual(request['physical_conditions']['precision']['plane_wave_cutoff_ev'],520.)
        self.assertEqual(resolution['electron_count']['value'],24)
        self.assertEqual(pc,{'spin':{'representation':'scalar'},'known_mask':{'spin':{'representation':True}}})

    def test_unknown_partial_conditions_are_target_assumptions_and_not_measured(self):
        pc={'electron_count':None,'precision':None,'known_mask':{'electron_count':False,'precision':False}}
        request,_,_,_,resolution=self.prepare(physical_conditions=pc)
        self.assertEqual(request['physical_conditions']['electron_count'],24)
        meta=resolution['target_protocol']
        self.assertIn('electron_count',meta['resolved_unknown_fields'])
        self.assertNotIn('electron_count',meta['defaulted_fields'])
        self.assertFalse(any(x.startswith('precision.') for x in meta['defaulted_fields']))
        self.assertFalse(resolution['electron_count']['verified'])

    def test_complete_archive_unknown_masks_and_metadata_are_never_filled(self):
        request=deepcopy(self.request)
        request['physical_conditions']['electron_count']=None
        request['physical_conditions']['known_mask']['electron_count']=False
        request['structure']['crystal_system'].update(category=None,code=None,known_mask={'category':False,'code':False})
        result=bi.prepare_band_input(self.structure,model_input=request)[0]
        self.assertEqual(result,request)
        self.assertIsNot(result,request)
        bi.encode_supported_input(result,self.schema)

    def test_partial_explicit_values_override_the_protocol_without_geometry_change(self):
        pc={'electron_count':26.,'precision':{'plane_wave_cutoff_ev':600.},
            'known_mask':{'electron_count':True,'precision':{'plane_wave_cutoff_ev':True}}}
        request,st,_,_,res=self.prepare(physical_conditions=pc)
        self.assertEqual(request['physical_conditions']['electron_count'],26)
        self.assertEqual(request['physical_conditions']['precision']['plane_wave_cutoff_ev'],600)
        self.assertEqual(res['electron_count']['value'],26)
        self.assertEqual(st,self.structure)

    def test_overridden_training_template_is_separate_from_final_model_conditions(self):
        context={'source':'training_request_basis','verified':True,'structure_fingerprint':fingerprint(self.structure),
            'electron_count':24.,'spin_channels':1,'convention':'vb','occupied_bands':[12],
            'training_physical_conditions':deepcopy(self.request['physical_conditions'])}
        pc={'precision':{'plane_wave_cutoff_ev':600.},'known_mask':{'precision':{'plane_wave_cutoff_ev':True}}}
        request,_,_,_,resolution=self.prepare(physical_conditions=pc,selection_context=context)
        self.assertNotIn('source_training_conditions',resolution)
        self.assertIn('precision.plane_wave_cutoff_ev',resolution['source_condition_conflict']['field_paths'])
        self.assertEqual(resolution['model_target_conditions'],request['physical_conditions'])
        self.assertEqual(resolution['model_target_conditions']['precision']['plane_wave_cutoff_ev'],600.)
        self.assertEqual(context['training_physical_conditions']['precision']['plane_wave_cutoff_ev'],520.)

    def test_matching_partial_conditions_keep_the_source_template_and_selection(self):
        context={'source':'training_request_basis','verified':True,'structure_fingerprint':fingerprint(self.structure),
            'electron_count':24.,'spin_channels':1,'convention':'fermi','occupied_bands':[14],
            'anchor_kpoint_fractional':[0,0,0],'training_physical_conditions':deepcopy(self.request['physical_conditions'])}
        pc={'spin':{'representation':'scalar','spin_orbit':False},
            'known_mask':{'spin':{'representation':True,'spin_orbit':True}}}
        request,_,_,_,resolution=self.prepare(physical_conditions=pc,selection_context=context)
        self.assertEqual(request['band_request']['requested_band_indices'],[list(range(9,21))])
        self.assertEqual(request['band_request']['energy_reference'],'fermi_zero')
        self.assertEqual(resolution['rank_source'],'training_request_basis')
        self.assertEqual(resolution['target_protocol']['kind'],'training_template')
        self.assertFalse(resolution['pilot']['required'])
        self.assertNotIn('source_condition_conflict',resolution)

    def test_changed_width_or_hubbard_does_not_inherit_source_reference_or_ranks(self):
        context={'source':'training_request_basis','verified':True,'structure_fingerprint':fingerprint(self.structure),
            'electron_count':24.,'spin_channels':1,'convention':'fermi','occupied_bands':[14],
            'anchor_kpoint_fractional':[0,0,0],'training_physical_conditions':deepcopy(self.request['physical_conditions'])}
        for changed in ('width','hubbard'):
            source=deepcopy(context)
            if changed=='width':
                pc={'occupations':{'width_ev':.05},'known_mask':{'occupations':{'width_ev':True}}}
            else:
                source['training_physical_conditions']['hubbard']['enabled']=True
                pc={'hubbard':{'enabled':False},'known_mask':{'hubbard':{'enabled':True}}}
            with self.subTest(changed=changed):
                request,_,_,_,resolution=self.prepare(physical_conditions=pc,selection_context=source)
                self.assertEqual(request['band_request']['requested_band_indices'],[list(range(7,19))])
                self.assertEqual(request['band_request']['energy_reference'],'shared_vbm_zero')
                self.assertEqual(resolution['target_protocol']['kind'],'training_default')
                self.assertTrue(resolution['pilot']['required'])
                self.assertNotEqual(resolution['reference_source'],'training_request_basis')
                self.assertNotEqual(resolution['rank_source'],'training_request_basis')
                self.assertIn('source_condition_conflict',resolution)
                self.assertNotIn('source_training_conditions',resolution)

    def test_formula_only_reference_cannot_assert_partial_condition_compatibility(self):
        prior={'formula_prior':True,'source':'internal_electronic_prior','convention':'fermi',
            'evidence':{'match':'formula_reference_consensus_estimate'}}
        pc={'occupations':{'width_ev':.05},'known_mask':{'occupations':{'width_ev':True}}}
        with patch('electronic_prior.lookup',return_value=prior):
            ordinary=self.prepare()[4]
            changed=self.prepare(physical_conditions=pc)[4]
        self.assertEqual(ordinary['reference_source'],'internal_formula_consensus_estimate')
        self.assertEqual(changed['reference_source'],'constraint_reference_estimate')
        self.assertEqual(changed['source_condition_conflict']['source'],'internal_formula_consensus_estimate')

    def test_unsupported_or_inconsistent_partial_protocol_fails_before_model_load(self):
        cases=[{'spin':{'representation':'collinear'},'known_mask':{'spin':{'representation':True}}},
            {'hubbard':{'enabled':True},'known_mask':{'hubbard':{'enabled':True}}},
            {'precision':{'charge_density_cutoff_ev':7000.},'known_mask':{'precision':{'charge_density_cutoff_ev':True}}},
            {'pseudopotentials':{'by_site':[{'type':'uspp'}]*3},'known_mask':{'pseudopotentials':{'by_site':[{'type':True}]*3}}},
            {'spin':{'initial_moments_mu_b':[1.]},'known_mask':{'spin':{'initial_moments_mu_b':True}}}]
        for pc in cases:
            with self.subTest(pc=pc),patch.object(bi,'load_model',side_effect=AssertionError('weights reached')):
                with self.assertRaises(ValueError):
                    bi.predict_bands(self.structure,n_spin=1,physical_conditions=pc)

    def test_2d_geometry_keeps_its_pbc_and_uses_declared_training_supercell_convention(self):
        structure=deepcopy(self.structure);structure['pbc']=[True,True,False]
        request,actual,_,_,res=bi.prepare_band_input(structure,kpath_frac=[[0,0,0],[.5,0,0]])
        self.assertEqual(actual['pbc'],[True,True,False])
        self.assertEqual(request['physical_conditions']['physical_dimensionality'],3)
        self.assertEqual(res['target_protocol']['input_geometry_pbc'],[True,True,False])
        self.assertEqual(res['target_protocol']['model_condition_pbc'],[True]*3)
        self.assertEqual(request['structure']['crystal_system']['category'],'hexagonal')
        bi.encode_supported_input(request,self.schema)

    def test_direct_request_builder_uses_the_same_standard_protocol(self):
        request=build_request(self.structure,[[0,0,0]],[],{},convention='vb',
            requested_band_indices=[list(range(7,19))])
        self.assertEqual(request['physical_conditions']['electron_count'],24)
        self.assertEqual(request['structure']['crystal_system']['category'],'hexagonal')
        bi.encode_supported_input(request,self.schema)


if __name__=='__main__':unittest.main(verbosity=2)
