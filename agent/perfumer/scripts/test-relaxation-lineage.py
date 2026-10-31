"""Exact geometry lineage tests, synthetic fixtures only; no models or QE."""
from copy import deepcopy
import json
from pathlib import Path
import sys
import tempfile
import unittest
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'python'))
from structures import fingerprint
from relaxation_lineage import (load_original_relaxation_structure,save_initial_structure,
                                 strict_geometry_sha256)


class LineageTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(prefix='perfumer-lineage-')
        self.addCleanup(self.tmp.cleanup)
        self.ws=Path(self.tmp.name)
        self.original=dict(lattice=[[4.,0.,0.],[0.,4.,0.],[0.,0.,4.]],pbc=[True]*3,
            sites=[dict(element='Zn',frac=[0.,0.,0.]),dict(element='Se',frac=[.25,.25,.25])])
        self.final=deepcopy(self.original)
        self.final['sites'][1]['frac'][0]=.2501
        self.state=dict(schema_version=2,input_hash=fingerprint(self.original),output_hash=fingerprint(self.final),
            qe_artifacts={'input':'qe/x/qe.in','output':'qe/x/qe.out'})

    def strict_state(self,**kwargs):
        self.state.update(schema_version=3,**save_initial_structure(self.ws,self.original,**kwargs),
            output_geometry_sha256=strict_geometry_sha256(self.final))
        return self.state

    def load(self,requested=None,final=None):
        return load_original_relaxation_structure(self.ws,self.state,requested or self.original,final or self.final)

    def legacy_export(self):
        value=dict(input_structure=deepcopy(self.original),relaxed_structure=deepcopy(self.final),
            input_hash=self.state['input_hash'],structure_fingerprint=self.state['output_hash'],
            converged=True,refinement_run=True,qe=dict(converged=True,ionic_converged=True,job_done=True,
                returncode=0,runner=dict(returncode=0,cancelled=False,timed_out=False),artifacts=self.state['qe_artifacts']))
        path=self.ws/'exports/relax/relaxation_result.json'
        path.parent.mkdir(parents=True,exist_ok=True)
        path.write_text(json.dumps(value),encoding='utf-8')
        return path,value

    def test_strict_original_survives_final_geometry_invocation(self):
        self.strict_state()
        original,proof=self.load(requested=self.final)
        self.assertEqual(original,self.original)
        self.assertTrue(proof['verified'])
        self.assertEqual(proof['source'],'saved_initial_structure')
        self.assertEqual(proof['input_geometry_sha256'],strict_geometry_sha256(self.original))
        self.assertFalse(proof['geometry_verification_establishes_pseudopotential_equivalence'])

    def test_exact_hash_distinguishes_sub_fingerprint_change(self):
        self.strict_state()
        changed=deepcopy(self.final);changed['sites'][1]['frac'][1]+=1e-10
        self.assertEqual(fingerprint(changed),fingerprint(self.final))
        with self.assertRaisesRegex(ValueError,'full precision'):
            self.load(final=changed)

    def test_saved_file_bytes_tamper_is_rejected(self):
        self.strict_state()
        path=self.ws/'relaxation-input.json';path.write_text(path.read_text()+' ',encoding='utf-8')
        with self.assertRaisesRegex(ValueError,'checksum'):
            self.load()

    def test_saved_geometry_tamper_is_rejected_even_when_rounded_equal(self):
        self.strict_state()
        changed=deepcopy(self.original);changed['sites'][1]['frac'][1]+=1e-10
        (self.ws/'relaxation-input.json').write_text(json.dumps(changed),encoding='utf-8')
        self.assertEqual(fingerprint(changed),self.state['input_hash'])
        with self.assertRaisesRegex(ValueError,'checksum'):
            self.load()

    def test_requested_near_match_is_not_exact_lineage(self):
        self.strict_state()
        changed=deepcopy(self.original);changed['sites'][1]['frac'][1]+=1e-10
        with self.assertRaisesRegex(ValueError,'rounded fingerprint'):
            self.load(requested=changed)

    def test_workspace_escape_is_rejected(self):
        self.strict_state();self.state['initial_structure_path']='../outside.json'
        with self.assertRaisesRegex(ValueError,'escapes'):
            self.load()

    def test_absolute_initial_path_is_rejected(self):
        self.strict_state();self.state['initial_structure_path']=str(self.ws/'relaxation-input.json')
        with self.assertRaisesRegex(ValueError,'workspace-relative'):
            self.load()

    def test_incomplete_new_state_is_rejected(self):
        self.strict_state();del self.state['initial_structure_sha256']
        with self.assertRaisesRegex(ValueError,'missing'):
            self.load()

    def test_resumed_legacy_input_is_not_promoted_to_verified(self):
        self.strict_state(verified=False)
        original,proof=self.load()
        self.assertIsNone(original);self.assertFalse(proof['verified'])

    def test_cell_change_does_not_inherit_request(self):
        self.final['lattice'][0][0]=4.1
        self.state['output_hash']=fingerprint(self.final)
        self.strict_state()
        original,proof=self.load()
        self.assertIsNone(original);self.assertFalse(proof['fixed_cell_verified'])

    def test_cell_write_precision_noise_is_accepted(self):
        self.final['lattice'][0][0]+=7.3e-7
        self.state['output_hash']=fingerprint(self.final)
        self.strict_state()
        self.assertTrue(self.load()[1]['verified'])

    def test_atom_order_change_does_not_inherit(self):
        self.final['sites'].reverse();self.state['output_hash']=fingerprint(self.final)
        self.strict_state()
        self.assertFalse(self.load()[1]['verified'])

    def test_periodicity_change_does_not_inherit(self):
        self.final['pbc'][2]=False;self.state['output_hash']=fingerprint(self.final)
        self.strict_state()
        self.assertFalse(self.load()[1]['verified'])

    def test_explicit_changed_charge_is_not_silently_inherited(self):
        self.original['physical_conditions']={'total_charge_e':0,'known_mask':{'total_charge_e':True}}
        self.strict_state();requested=deepcopy(self.original)
        requested['physical_conditions']['total_charge_e']=1
        original,proof=self.load(requested=requested)
        self.assertIsNone(original);self.assertEqual(proof['reason'],'explicit_charge_or_spin_protocol_changed')

    def test_explicit_changed_spin_is_not_silently_inherited(self):
        self.original['physical_conditions']={'spin':{'representation':'scalar'},'known_mask':{'spin':{'representation':True}}}
        self.strict_state();requested=deepcopy(self.original)
        requested['physical_conditions']['spin']['representation']='collinear'
        self.assertFalse(self.load(requested=requested)[1]['verified'])

    def test_legacy_rounded_state_alone_is_not_evidence(self):
        original,proof=self.load()
        self.assertIsNone(original);self.assertFalse(proof['verified'])

    def test_legacy_complete_export_restores_original(self):
        self.legacy_export()
        original,proof=self.load(requested=self.final)
        self.assertEqual(original,self.original)
        self.assertTrue(proof['verified']);self.assertEqual(proof['source'],'legacy_export')
        self.assertIn('legacy_export_sha256',proof)

    def test_legacy_near_match_request_is_not_inherited(self):
        self.legacy_export();changed=deepcopy(self.original);changed['sites'][1]['frac'][0]+=1e-10
        self.assertFalse(self.load(requested=changed)[1]['verified'])

    def test_legacy_export_final_must_match_at_full_precision(self):
        path,value=self.legacy_export();value['relaxed_structure']['sites'][1]['frac'][1]+=1e-10
        path.write_text(json.dumps(value),encoding='utf-8')
        self.assertFalse(self.load()[1]['verified'])

    def test_legacy_failed_cancelled_wrong_job_not_inherited(self):
        for field in ['cancelled','timed_out','returncode','memory_limit_exceeded','artifacts']:
            with self.subTest(field=field):
                path,value=self.legacy_export()
                if field=='artifacts':value['qe'][field]={'output':'qe/another/qe.out'}
                else:value['qe']['runner'][field]=1
                path.write_text(json.dumps(value),encoding='utf-8')
                self.assertFalse(self.load()[1]['verified'])

if __name__=='__main__':
    unittest.main(verbosity=2)
