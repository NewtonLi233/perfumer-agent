"""Real worker bridge with mocked scientific selection/inference; no QE runs."""
from copy import deepcopy
import json
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'python'))
import worker
from structures import fingerprint
from relaxation_lineage import save_initial_structure,strict_geometry_sha256


class WorkerTrainingLineage(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(prefix='perfumer-worker-basis-')
        self.addCleanup(self.tmp.cleanup)
        self.ws=Path(self.tmp.name)
        self.original=dict(lattice=[[4.,0.,0.],[0.,4.,0.],[0.,0.,4.]],pbc=[True]*3,
            sites=[dict(element='Zn',frac=[0.,0.,0.]),dict(element='Se',frac=[.25,.25,.25])])
        self.final=deepcopy(self.original);self.final['sites'][1]['frac'][0]=.2501
        self.state=dict(schema_version=3,converged=True,engine='Quantum ESPRESSO pw.x',
            refinement_run=True,qe_ionic_converged=True,qe_job_done=True,qe_returncode=0,
            qe_runner_returncode=0,qe_cancelled=False,qe_timed_out=False,
            fmax_target_ev_per_A=.05,fmax_final_ev_per_A=.01,
            input_hash=fingerprint(self.original),output_hash=fingerprint(self.final),
            **save_initial_structure(self.ws,self.original),
            output_geometry_sha256=strict_geometry_sha256(self.final))
        self.qe=dict(source='qe_final_xml',verified=True,electron_count=26.,spin_channels=1,
            structure_fingerprint=fingerprint(self.final),pseudopotential_provenance={'scheme':'QE UPF'})
        self.calls=[]

    def invoke(self,spec=None,expected_original=True,params=None):
        (self.ws/'relaxation-state.json').write_text(json.dumps(self.state),encoding='utf-8')
        (self.ws/'relaxed_structure.json').write_text(json.dumps(self.final),encoding='utf-8')
        arguments=dict(structure_spec=spec or self.original,use_relaxed=True)
        arguments.update(params or {})
        job=dict(workspace=str(self.ws),resultPath=str(self.ws/'result.json'),
            tool='predict_band_structure',params=arguments)
        jobpath=self.ws/'job.json';jobpath.write_text(json.dumps(job),encoding='utf-8')
        def select(original,final,state,qe_context,*,lineage=None):
            self.calls.append(('select',deepcopy(original),deepcopy(lineage)))
            self.assertEqual(final,self.final)
            self.assertEqual(qe_context,self.qe)
            self.assertEqual(lineage['verified'],expected_original)
            if expected_original:
                self.assertEqual(original,self.original)
                return dict(source='training_request_basis',verified=True,electron_count=18.,
                    structure_fingerprint=fingerprint(final),qe_evidence=deepcopy(qe_context))
            self.assertIsNone(original)
            return dict(source='qe_final_xml',verified=True,qe_evidence_only=True)
        def predict(structure,**kwargs):
            self.calls.append(('predict',deepcopy(kwargs)))
            self.assertEqual(structure,self.final)
            context=kwargs['selection_context']
            if expected_original:
                self.assertEqual(context['source'],'training_request_basis')
                self.assertEqual(context['electron_count'],18.)
            else:
                self.assertTrue(context['qe_evidence_only'])
            return dict(input_structure=deepcopy(structure),eigenvalues_ev=[[[float(i) for i in range(12)]]],
                kpoints_frac=[[0.,0.,0.]],kpath_x=[0.],band_ids=list(range(12)))
        with patch.dict(sys.modules,{'training_band_context':types.SimpleNamespace(build_training_selection_context=select),
                                     'band_infer':types.SimpleNamespace(predict_bands=predict)}), \
            patch('qe_band_context.load_qe_band_context',return_value=self.qe), \
            patch('material_library.lookup_structure',return_value={'status':'none'}), \
            patch.object(sys,'argv',['worker',str(jobpath)]):
            worker.main()
        return json.loads((self.ws/'result.json').read_text(encoding='utf-8'))

    def test_original_to_final_training_basis_and_qe_evidence_stay_separate(self):
        result=self.invoke()
        self.assertEqual(result['geometry_source'],'QE-relaxed')
        self.assertEqual(result['qe_electronic_evidence']['electron_count'],26.)
        self.assertTrue(result['relaxation_lineage']['verified'])
        self.assertEqual(result['relaxation_lineage']['input_geometry_sha256'],strict_geometry_sha256(self.original))
        self.assertEqual(self.calls[1][1]['selection_context']['electron_count'],18.)

    def test_final_geometry_request_recovers_original_for_selection(self):
        self.invoke(spec=self.final)
        self.assertEqual(self.calls[0][1],self.original)

    def test_old_state_without_full_saved_original_gets_no_inheritance(self):
        self.state={k:v for k,v in self.state.items() if k not in
            ('initial_structure_path','initial_structure_sha256','input_geometry_sha256','input_geometry_verified','output_geometry_sha256')}
        self.state['schema_version']=2
        result=self.invoke(expected_original=False)
        self.assertFalse(result['relaxation_lineage']['verified'])
        self.assertEqual(result['qe_electronic_evidence']['electron_count'],26.)

    def test_tampered_saved_original_stops_before_scientific_selection(self):
        p=self.ws/'relaxation-input.json';p.write_text(p.read_text()+' ',encoding='utf-8')
        with self.assertRaisesRegex(ValueError,'checksum'):
            self.invoke()
        self.assertEqual(self.calls,[])
        self.assertFalse((self.ws/'result.json').exists())

    def test_explicit_conditions_remain_explicit(self):
        conditions={'electron_count':20.,'known_mask':{'electron_count':True}}
        self.invoke(params={'physical_conditions':conditions})
        self.assertEqual(self.calls[1][1]['physical_conditions'],conditions)


if __name__=='__main__':
    unittest.main(verbosity=2)
