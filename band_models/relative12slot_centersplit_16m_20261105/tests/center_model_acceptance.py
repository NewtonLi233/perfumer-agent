"""Production-width branch semantics and parameter-free refactor, TRAIN only."""
import json
import sys
import time
from pathlib import Path
import torch

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT))
from perfumer_relative12.model import PeriodicNQSBandModel
from perfumer_relative12.data import RelativeDataset,safe_model_input
from perfumer_relative12.structure_aux import StructureObjectives
from perfumer_relative12.train import resolve_config

def main():
    start=time.monotonic();torch.set_num_threads(2)
    config=resolve_config(ROOT/'configs/train_center16m.json')
    data=RelativeDataset(config['prepared_dir'],'train')
    chosen={}
    for i,row in enumerate(data.rows):
        key=(row['target_kind'],row['channels'])
        if key not in chosen and row['channels'] in (1,2) and row['sites']<=8 and 12<=row['kpoints']<=160:
            chosen[key]=(i,row)
        if len(chosen)==4:break
    assert len(chosen)==4
    samples=[data[i] for i,_ in chosen.values()]
    inputs=[safe_model_input(s) for s in samples]
    torch.manual_seed(config['seed'])
    model=PeriodicNQSBandModel(**config['model']).cpu().eval()
    aux=StructureObjectives(model.hidden_dim,**config['structure_objectives'])
    counts={'model_parameters':model.parameter_count(),'auxiliary_parameters':sum(p.numel() for p in aux.parameters())}
    counts['total_trainable_parameters']=sum(counts.values())
    assert counts=={'model_parameters':15573336,'auxiliary_parameters':107137,'total_trainable_parameters':15680473}
    (ROOT/'reports/parameter_count.json').write_text(json.dumps(counts,indent=2)+'\n',encoding='utf-8')
    predictions,parts=model.forward_batch_with_reference(inputs)
    reference_params=list(model.metal_reference_head.parameters())
    decoder_params=list(model.hermitian.parameters())
    checks=[]
    for sample,p,part in zip(samples,predictions,parts):
        z,c=part['relative_spectrum_ev'],part['center_ev']
        assert c.ndim==0 and z.shape==p.shape==sample['y'].shape
        assert part['is_metal']==(sample['task_request']==0)
        torch.testing.assert_close(p,z+c,rtol=0,atol=0)
        if part['is_metal']:
            torch.testing.assert_close(z[:,0].mean(),c.new_zeros(()),atol=2e-5,rtol=0)
            center_grads=torch.autograd.grad(c,reference_params+decoder_params,retain_graph=True,allow_unused=True)
            assert any(g is not None and float(g.abs().max())>0 for g in center_grads[:len(reference_params)])
            assert all(g is None for g in center_grads[len(reference_params):])
            spectrum_grads=torch.autograd.grad(z.square().mean(),reference_params+decoder_params,retain_graph=True,allow_unused=True)
            assert all(g is None for g in spectrum_grads[:len(reference_params)])
            assert any(g is not None and float(g.abs().max())>0 for g in spectrum_grads[len(reference_params):])
        else:
            assert c.item()==0 and p[...,5].max().item()==0
        checks.append({'source_line':sample['source_line'],'metal':part['is_metal'],'channels':len(sample['channels']),
            'reconstruction_exact':True,'gradient_branches_separate':True})
    with torch.no_grad():
        regular=model.forward_batch(inputs)
        # Inference/no-grad attention kernels can differ from autograd kernels
        # by a few FP32 ulps; this does not change the decomposition identity.
        for p,q in zip(predictions,regular):torch.testing.assert_close(p,q,rtol=2e-5,atol=2e-5)
        subset=[dict(s,k_frac=s['k_frac'][1::3]) for s in inputs]
        subpred,subparts=model.forward_batch_with_reference(subset)
        for p,q,part,subpart in zip(predictions,subpred,parts,subparts):
            torch.testing.assert_close(q,p[:,1::3],atol=2e-5,rtol=2e-5)
            torch.testing.assert_close(part['center_ev'],subpart['center_ev'],atol=2e-5,rtol=2e-5)
            torch.testing.assert_close(subpart['relative_spectrum_ev'],part['relative_spectrum_ev'][:,1::3],atol=2e-5,rtol=2e-5)
        # Ground-truth tensors never enter either inference API.
        changed=[dict(s,y=torch.full_like(s['y'],99.0),label_mask=torch.zeros_like(s['label_mask'])) for s in samples]
        changedpred,changedparts=model.forward_batch_with_reference([safe_model_input(s) for s in changed])
        for p,q in zip(regular,changedpred):torch.testing.assert_close(p,q,rtol=0,atol=0)
    report={'status':'passed','counts':counts,'train_samples':checks,'query_subset_anchor_invariant':True,
        'label_independent':True,'old_inference_api_preserved':True,'no_production_weights':True,
        'elapsed_seconds':time.monotonic()-start}
    (ROOT/'reports/center_model_acceptance.json').write_text(json.dumps(report,indent=2)+'\n',encoding='utf-8')
    print(json.dumps(report))

if __name__=='__main__':main()
