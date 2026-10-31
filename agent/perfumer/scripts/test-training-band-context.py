"""Training target protocol inheritance, independently of QE's core partition."""
from copy import deepcopy
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

APP=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(APP/'python'))
import training_band_context as tc
import band_infer as bi
from band_autoselect import initial_request
from electronic_prior import geometry_key
from structures import fingerprint


class TrainingBasis(unittest.TestCase):
    def setUp(self):
        self.original={'lattice':[[5.7,0,0],[0,5.7,0],[0,0,5.7]],'pbc':[True]*3,
                       'sites':[{'element':'Zn','frac':[0,0,0]},{'element':'Se','frac':[.25,.25,.25]}]}
        self.final=deepcopy(self.original);self.final['sites'][1]['frac'][0]+=.000001
        self.pc={'electron_count':18.,'spin':{'representation':'scalar','spin_orbit':False,'noncollinear':False},
            'occupations':{'mode':'smearing','smearing':'gaussian','width_ev':.001},
            'precision':{'plane_wave_cutoff_ev':520.},
            'pseudopotentials':{'by_site':[{'type':'paw','xc_functional':'PBE'}]*2},
            'known_mask':{'electron_count':True,'spin':{'representation':True,'spin_orbit':True,'noncollinear':True},
                'occupations':{'mode':True,'smearing':True,'width_ev':True},'precision':{'plane_wave_cutoff_ev':True},
                'pseudopotentials':{'by_site':[{'type':True,'xc_functional':True}]*2}}}
        self.prior={'source':'internal_electronic_prior','verified':True,'structure_fingerprint':fingerprint(self.original),
            'electron_count':18.,'spin_channels':1,'convention':'vb','occupied_bands':[9],
            'anchor_kpoint_fractional':None,'rank_evidence':'audited_fixed_global_rank_metadata',
            'training_physical_conditions':self.pc,'evidence':{'record_ids':[3149],'source_sha256':'1'*64}}
        self.qe={'source':'qe_final_xml','verified':True,'structure_fingerprint':fingerprint(self.final),
            'electron_count':26.,'spin_channels':1,'convention':'fermi','occupied_bands':[13],
            'physical_conditions':{'electron_count':26.,'total_charge_e':0.,'precision':{'charge_density_cutoff_ev':7619.},
                'known_mask':{'electron_count':True,'total_charge_e':True,'precision':{'charge_density_cutoff_ev':True}}}}
        self.state={'converged':True,'refinement_run':True,'input_hash':fingerprint(self.original),'output_hash':fingerprint(self.final)}
        self.lineage={'verified':True,'source':'saved_initial_structure','input_geometry_sha256':geometry_key(self.original).hex(),
                      'output_geometry_sha256':geometry_key(self.final).hex()}

    def context(self):
        with patch.object(tc,'lookup',return_value=deepcopy(self.prior)):
            return tc.build_training_selection_context(self.original,self.final,self.state,self.qe,lineage=self.lineage)

    def test_zinc_semicore_basis_does_not_shift_model_window_or_replace_conditions(self):
        context=self.context()
        result=bi.validate_band_input(self.final,kpath_frac=[[0,0,0],[.5,0,0]],selection_context=context)
        self.assertEqual(result['band_request']['requested_band_indices'],[list(range(4,16))])
        self.assertEqual(result['band_request']['energy_reference'],'shared_vbm_zero')
        self.assertEqual(result['input_conditions'],self.pc)
        r=result['band_request_resolution']
        self.assertEqual(r['electron_count']['value'],18)
        self.assertEqual(r['qe_evidence']['electron_count'],26)
        self.assertTrue(r['model_basis']['inheritance_verified'])
        self.assertFalse(r['model_basis']['final_geometry_exact_training_match_claimed'])
        self.assertFalse(r['basis_comparison']['rank_offset_applied'])
        self.assertEqual(r['model_condition_policy'],'supported_training_condition_template_v1')

    def test_stale_or_absent_chain_never_inherits_source_protocol(self):
        for field in ('no_lineage','wrong_input','wrong_output','not_converged'):
            with self.subTest(field=field):
                original=deepcopy(self.original);state=deepcopy(self.state);lineage=deepcopy(self.lineage)
                if field=='no_lineage':lineage=None
                elif field=='wrong_input':lineage['input_geometry_sha256']='0'*64
                elif field=='wrong_output':state['output_hash']='0'*64
                else:state['converged']=False
                with patch.object(tc,'lookup',side_effect=AssertionError('metadata lookup reached')):
                    context=tc.build_training_selection_context(original,self.final,state,self.qe,lineage=lineage)
                self.assertEqual(context['source'],'qe_evidence_only')
                self.assertNotIn('electron_count',context)

    def test_composition_atom_count_cell_and_pbc_changes_invalidate_inheritance(self):
        for change in ('species','count','order','pbc','cell'):
            final=deepcopy(self.final)
            if change=='species':final['sites'][0]['element']='Mg'
            elif change=='count':final['sites'].append({'element':'Se','frac':[.5,.5,.5]})
            elif change=='order':final['sites'].reverse()
            elif change=='pbc':final['pbc'][2]=False
            else:final['lattice'][0][0]+=.01
            state={**self.state,'output_hash':fingerprint(final)}
            lineage={**self.lineage,'output_geometry_sha256':geometry_key(final).hex()}
            with self.subTest(change=change),patch.object(tc,'lookup',side_effect=AssertionError('lookup reached')):
                ctx=tc.build_training_selection_context(self.original,final,state,self.qe,lineage=lineage)
                self.assertEqual(ctx['source'],'qe_evidence_only')

    def test_spin_or_charge_change_does_not_inherit(self):
        for field in ('spin','charge'):
            qe=deepcopy(self.qe)
            if field=='spin':qe['spin_channels']=2
            else:qe['physical_conditions']['total_charge_e']=1.
            with self.subTest(field=field),patch.object(tc,'lookup',return_value=self.prior):
                result=tc.build_training_selection_context(self.original,self.final,self.state,qe,lineage=self.lineage)
                self.assertEqual(result['source'],'qe_evidence_only')
        self.prior['training_physical_conditions']['total_charge_e']=1.
        self.prior['training_physical_conditions']['known_mask']['total_charge_e']=True
        qe=deepcopy(self.qe);qe['physical_conditions']['known_mask']['total_charge_e']=False
        with patch.object(tc,'lookup',return_value=self.prior):
            result=tc.build_training_selection_context(self.original,self.final,self.state,qe,lineage=self.lineage)
            self.assertEqual(result['source'],'qe_evidence_only')

    def test_ambiguous_ranks_are_not_transferred_but_consensus_electrons_are(self):
        self.prior['occupied_bands']=None
        self.prior['convention']='fermi'
        self.prior['rank_evidence']='conflicting_fixed_ranks_not_transferred'
        self.prior.pop('training_physical_conditions')
        context=self.context()
        result=bi.validate_band_input(self.final,kpath_frac=[[0,0,0]],selection_context=context)
        self.assertEqual(result['input_conditions']['electron_count'],18)
        self.assertEqual(result['band_request']['energy_reference'],'fermi_zero')
        self.assertTrue(result['band_request_resolution']['pilot']['required'])
        self.assertEqual(result['input_conditions']['precision']['plane_wave_cutoff_ev'],520.)

    def test_explicit_model_conditions_win_over_inherited_template(self):
        custom={'electron_count':20.,'spin':{'representation':'scalar','spin_orbit':False,'noncollinear':False},
                'known_mask':{'electron_count':True,'spin':{'representation':True,'spin_orbit':True,'noncollinear':True}}}
        result=bi.validate_band_input(self.final,kpath_frac=[[0,0,0]],physical_conditions=custom,
            requested_band_indices=[list(range(5,17))],convention='vb',selection_context=self.context())
        self.assertEqual(result['input_conditions']['electron_count'],custom['electron_count'])
        self.assertEqual(result['input_conditions']['spin']['representation'],'scalar')
        self.assertEqual(result['input_conditions']['precision']['plane_wave_cutoff_ev'],520.)
        self.assertEqual(result['band_request']['requested_band_indices'],[list(range(5,17))])

    def test_changed_requested_charge_resolves_a_new_model_basis(self):
        custom={'total_charge_e':1.,'known_mask':{'total_charge_e':True}}
        reference,ranks,spin,result=initial_request(self.final,[[0,0,0]],
            physical_conditions=custom,selection_context=self.context())
        self.assertEqual(result['electron_count']['value'],17)
        self.assertEqual(result['electron_count']['requested_charge_applied'],1)
        self.assertFalse(result['electron_count']['verified'])
        self.assertEqual(reference,'fermi')
        self.assertEqual(ranks,[list(range(3,15))])
        self.assertNotIn('model_target_conditions',result)
        self.assertNotEqual(result['rank_source'],'training_request_basis')


if __name__=='__main__':unittest.main(verbosity=2)
