"""Check InSb exports and candidate target eligibility use the same raw semantics."""
import argparse
import copy
import csv
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
from unittest.mock import patch
import numpy as np

ROOT=Path(__file__).resolve().parents[3]
sys.path.insert(0,str(ROOT/'agent/perfumer/python'))
from band_analysis import analyse_bands
from material_candidates import generate_material_candidates
from result_exports import export_result

parser=argparse.ArgumentParser();parser.add_argument('--insb',required=True);parser.add_argument('--out',required=True);args=parser.parse_args()
raw=json.loads(Path(args.insb).read_text());st=raw['input_structure'];invalid=analyse_bands(raw['eigenvalues_ev'],'vb')
with tempfile.TemporaryDirectory(prefix='result-contract-',dir=Path(args.out).parent) as temp:
    result=export_result('predict_band_structure',copy.deepcopy(raw),temp,'insb')
    exported=json.loads((Path(temp)/'exports/insb/ml_bands.json').read_text())
    assert exported['analysis']==invalid and exported['eigenvalues_ev']==raw['eigenvalues_ev']
    with (Path(temp)/'exports/insb/ml_bands.csv').open(newline='') as stream:
        rows=list(csv.DictReader(stream))
    recovered=np.asarray([[float(row[f'band_{b}_eV']) for b in range(12)] for row in rows])
    assert np.array_equal(recovered,np.asarray(raw['eigenvalues_ev'])[0])
    calls=[]
    def predict(*a,**kw):
        calls.append(len(calls))
        analysis=invalid if len(calls)%2 else analyse_bands(np.tile(np.arange(12,dtype=float),(1,10,1)),'vb')
        return dict(analysis=analysis,model_provenance={})
    fake=SimpleNamespace(auto_kpath_labelled=lambda *a:(np.zeros((10,3)),{},None,None),predict_bands=predict)
    with patch.dict(sys.modules,band_infer=fake):
        candidates=generate_material_candidates(st,temp,dict(max_candidates=2,n_kpoints=10,isotropic_strains=[0,.01],target_band_gap_ev=1.))
        assert candidates['screening'][0]['candidate_id']=='candidate-02'
        assert candidates['screening'][0]['target_gap_error_ev']==0
        assert not candidates['screening'][1]['target_eligible']
        assert candidates['screening'][1]['band_gap_ev'] is None and candidates['screening'][1]['target_gap_error_ev'] is None
        metallic=generate_material_candidates(st,temp,dict(max_candidates=2,n_kpoints=10,isotropic_strains=[0,.01],target_metallic=True))
        assert all(not item['target_eligible'] and item['target_metallicity_match'] is None for item in metallic['screening'])
    evidence=dict(passed=True,export_analysis=exported['analysis'],samples_unchanged=True,
        gap_target_screening=candidates['screening'],metallicity_target_screening=metallic['screening'],
        note='Actual export/candidate functions; only candidate predictor is mocked to isolate ranking contract.')
Path(args.out).write_text(json.dumps(evidence,indent=2),encoding='utf-8');print(json.dumps(dict(passed=True,evidence=args.out)))
