"""Internal metadata index guards; fixture spectra are never exposed by lookup."""
from copy import deepcopy
from contextlib import closing
import hashlib
import importlib.util
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

APP = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(APP/'python'))
import electronic_prior as ep
from band_input_v2 import ordered_structure
from band_autoselect import initial_request
from structures import fingerprint
spec=importlib.util.spec_from_file_location('prior_builder',APP/'scripts/build-electronic-prior.py')
builder=importlib.util.module_from_spec(spec);spec.loader.exec_module(builder)


class InternalPrior(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(prefix='perfumer-electronic-prior-')
        self.root=Path(self.tmp.name)
        self.request=json.loads((APP/'examples/band-v2/WSe2-request.json').read_text(encoding='utf-8'))
        self.structure=ordered_structure(self.request)

    def tearDown(self):
        self.tmp.cleanup()

    def record(self, request=None):
        x=deepcopy(request or self.request)
        x['schema_version']='perfumer-band-v4-model-input-v2'
        x['band_request']['band_axis_semantics']='energy_rank_at_each_k'
        x['band_request'].pop('requested_band_indices',None)
        n={'scalar':1,'collinear':2}[x['physical_conditions']['spin']['representation']]
        indices=[[list(range(6,18)) for _ in x['k_geometry']['kpoints_fractional']] for _ in range(n)]
        masks=[[[True]*12 for _ in x['k_geometry']['kpoints_fractional']] for _ in range(n)]
        return {'instruction':'not retained','input':json.dumps(x),'output':json.dumps({
            'energy_reference':x['band_request']['energy_reference'],
            'original_band_index_basis':'zero_based_column_in_energies_ev',
            'original_band_indices_per_k':indices,'label_valid_mask':masks,
            'eigenvalues_ev':'SPECTRUM_SENTINEL_DO_NOT_STORE','reference_energy_ev':123456.789})}

    def build(self, records):
        source,index=self.root/'source.jsonl',self.root/'records.jsonl'
        lines=[(json.dumps(r)+'\n').encode('utf-8') for r in records]
        source.write_bytes(b''.join(lines));offset=0;entries=[]
        for i,line in enumerate(lines,1):
            entries.append({'record_number':i,'byte_offset':offset,'byte_length':len(line)})
            offset+=len(line)
        index.write_text(''.join(json.dumps(r)+'\n' for r in entries),encoding='utf-8')
        out=self.root/'index'
        builder.build(source,index,out,hashlib.sha256(source.read_bytes()).hexdigest(),hashlib.sha256(index.read_bytes()).hexdigest())
        return out

    def test_exact_prior_and_model_request_without_spectra_or_raw_geometry(self):
        out=self.build([self.record()])
        result=ep.lookup(self.structure,directory=out)
        self.assertEqual(result['electron_count'],24)
        self.assertEqual(result['occupied_bands'],[12])
        self.assertEqual(result['rank_evidence'],'legacy_native_columns_as_rank_estimate')
        self.assertNotIn('eigenvalues_ev',result)
        with closing(sqlite3.connect(out/'decisions.sqlite3')) as con:
            columns=[r[1] for r in con.execute('PRAGMA table_info(samples)')]
        self.assertNotIn('structure',columns)
        self.assertNotIn('eigenvalues_ev',columns)
        self.assertNotIn(b'SPECTRUM_SENTINEL', (out/'decisions.sqlite3').read_bytes())
        with patch.object(ep,'DEFAULT_DIRECTORY',out):
            ref,ranks,spin,res=initial_request(self.structure,[[0,0,0]])
        self.assertEqual((ref,ranks,spin),('vb',[list(range(7,19))],1))
        self.assertEqual(res['rank_source'],'internal_electronic_prior')
        self.assertTrue(res['estimated'])
        self.assertFalse(res['reference_verified'])

    def test_exact_ambiguous_conditions_fall_back_and_explicit_conditions_filter(self):
        other=deepcopy(self.request)
        other['physical_conditions']['electron_count']=26
        other['band_request']['energy_reference']='fermi_zero'
        out=self.build([self.record(),self.record(other)])
        self.assertIsNone(ep.lookup(self.structure,directory=out))
        chosen=ep.lookup(self.structure,physical_conditions=other['physical_conditions'],directory=out)
        self.assertEqual(chosen['electron_count'],26)
        self.assertEqual(chosen['convention'],'fermi')
        self.assertIsNone(ep.lookup(self.structure,n_spin=2,directory=out))

    def test_formula_consensus_only_transfers_reference_and_preserves_geometry_separation(self):
        requests=[]
        for shift in (0,.001,.002):
            x=deepcopy(self.request);x['structure']['sites'][0]['abc'][0]+=shift
            requests.append(self.record(x))
        out=self.build(requests)
        query=deepcopy(self.structure);query['sites'][0]['frac'][0]+=.000000000001
        prior=ep.lookup(query,estimated_electrons=24,directory=out)
        self.assertTrue(prior['formula_prior'])
        self.assertEqual(prior['evidence']['records'],3)
        self.assertNotIn('electron_count',prior)
        self.assertNotIn('occupied_bands',prior)
        self.assertIsNone(ep.lookup(query,estimated_electrons=18,directory=out))

    def test_conflicting_formula_references_are_not_a_consensus(self):
        records=[]
        for i in range(3):
            x=deepcopy(self.request);x['structure']['sites'][0]['abc'][0]+=.01*i
            if i==2:x['band_request']['energy_reference']='fermi_zero'
            records.append(self.record(x))
        out=self.build(records)
        query=deepcopy(self.structure);query['sites'][0]['frac'][0]+=.035
        self.assertIsNone(ep.lookup(query,estimated_electrons=24,directory=out))

    def test_corrupt_database_is_not_used(self):
        out=self.build([self.record()])
        with (out/'decisions.sqlite3').open('ab') as stream:stream.write(b'corrupt')
        self.assertIsNone(ep.lookup(self.structure,directory=out))

    def test_missing_pseudopotential_details_do_not_discard_exact_metadata(self):
        request=deepcopy(self.request)
        request['physical_conditions']['pseudopotentials']['by_site']=None
        request['physical_conditions']['known_mask']['pseudopotentials']['by_site']=False
        destination=self.build([self.record(request)])
        prior=ep.lookup(self.structure,directory=destination)
        self.assertEqual(prior['electron_count'],24)
        self.assertFalse(prior.get('formula_prior',False))

    def test_fixed_index_metadata_is_stronger_than_native_column_estimate(self):
        record=self.record();inp=json.loads(record['input']);out=json.loads(record['output'])
        inp['schema_version']='perfumer-band-model-input-fixed-index-v1'
        br=inp['band_request'];br['band_axis_semantics']='fixed_full_path_energy_rank_index'
        br['selection_rule']='occupied_empty_boundary_6_plus_6_fixed_full_path_indices'
        br['selection_parameters']={'reanchor_at_path_breaks':False,'occupied_band_count_per_channel':[12],
            'occupation_boundary_verified_at_all_kpoints':True,'occupation_evidence_method':'source occupation audit'}
        out.update(schema_version='perfumer-band-model-output-fixed-index-v1',band_axis_semantics=br['band_axis_semantics'],
            selection_rule=br['selection_rule'],fixed_energy_rank_index_basis='zero_based_full_spectrum_energy_rank',
            fixed_band_index_basis='zero_based_full_spectrum_energy_rank',fixed_energy_rank_indices_per_channel=[list(range(6,18))],
            fixed_band_indices_per_channel=[list(range(6,18))],fixed_band_numbers_one_based_per_channel=[list(range(7,19))],
            full_spectrum_band_counts_per_channel=[32],full_sorting_permutation_source='authenticated_raw.sorting_permutation_original_index',
            selected_sorting_permutation_original_index=out['original_band_indices_per_k'])
        record={'input':inp,'output':out}
        destination=self.build([record])
        prior=ep.lookup(self.structure,directory=destination)
        self.assertEqual(prior['rank_evidence'],'audited_fixed_global_rank_metadata')
        self.assertFalse(prior['evidence']['rank_is_estimated'])
        out['fixed_band_numbers_one_based_per_channel'][0][0]=99
        with self.assertRaisesRegex(ValueError,'invalid_fixed_rank_window'):
            builder.extract_record(record)

    def test_no_offset_index_build_and_duplicate_geometries_do_not_inflate_consensus(self):
        source=self.root/'no-index.jsonl'
        record=self.record()
        source.write_text(''.join(json.dumps(record)+'\n' for _ in range(3)),encoding='utf-8')
        destination=self.root/'index'
        manifest=builder.build(source,None,destination,expected_records=3)
        self.assertIsNone(manifest['source_index'])
        query=deepcopy(self.structure);query['sites'][0]['frac'][0]+=.1
        self.assertIsNone(ep.lookup(query,estimated_electrons=24,directory=destination))

    def test_qe_context_does_not_override_exact_model_basis(self):
        x=deepcopy(self.request);x['physical_conditions']['spin']['representation']='collinear'
        out=self.build([self.record(x)])
        with patch.object(ep,'DEFAULT_DIRECTORY',out):
            self.assertEqual(initial_request(self.structure,[[0,0,0]])[2],2)
            ctx=dict(source='qe_final_xml',verified=True,structure_fingerprint=fingerprint(self.structure),
                electron_count=18,spin_channels=1,convention='vb',occupied_bands=[9])
            ref,ranks,spin,res=initial_request(self.structure,[[0,0,0]],selection_context=ctx)
        self.assertEqual((spin,ranks),(2,[list(range(7,19))]*2))
        self.assertEqual(res['rank_source'],'internal_electronic_prior')
        self.assertEqual(res['electron_count']['value'],24)
        self.assertEqual(res['qe_evidence']['electron_count'],18)

    def test_partial_prior_keeps_unanimous_electrons_reference_not_conflicting_rank(self):
        a=self.record();b=deepcopy(a)
        out=json.loads(b['output'])
        out['original_band_indices_per_k']=[[list(range(9,21)) for _ in self.request['k_geometry']['kpoints_fractional']]]
        b['output']=json.dumps(out)
        destination=self.build([a,b])
        self.assertIsNone(ep.lookup(self.structure,directory=destination))
        partial=ep.lookup(self.structure,directory=destination,allow_partial=True)
        self.assertEqual(partial['electron_count'],24)
        self.assertEqual(partial['convention'],'vb')
        self.assertIsNone(partial['occupied_bands'])
        self.assertEqual(partial['rank_evidence'],'conflicting_fixed_ranks_not_transferred')

    def test_conflicting_training_templates_are_not_arbitrarily_selected(self):
        different=deepcopy(self.request)
        different['physical_conditions']['precision']['plane_wave_cutoff_ev']=600.
        destination=self.build([self.record(),self.record(different)])
        result=ep.lookup(self.structure,directory=destination,allow_partial=True)
        self.assertEqual(result['electron_count'],24)
        self.assertNotIn('training_physical_conditions',result)
        self.assertEqual(result['evidence']['training_conditions']['status'],'conflicting_training_conditions')


if __name__=='__main__':unittest.main(verbosity=2)
