"""Executable acceptance checks on real records; writes no production weights."""
import argparse,copy,gc,json,sys,time
from pathlib import Path
import numpy as np
import torch

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT))
from perfumer_relative12.contract import parse_record,validate_input,FORBIDDEN_MODEL_KEYS
from perfumer_relative12.data import RelativeDataset,safe_model_input,move_sample,encode_input
from perfumer_relative12.model import PeriodicNQSBandModel
from perfumer_relative12.loss import RelativeSlotCompositeLoss
from perfumer_relative12.structure_aux import StructureObjectives
from perfumer_relative12.train import resolve_config,evaluate

def close(a,b,tol=1e-4):
    error=float((a-b).abs().max())
    assert error<=tol,(error,tol)
    return error

def read_source(dataset,row):
    with dataset.source.open('rb') as f:
        f.seek(row['offset']);return parse_record(f.read(row['bytes']))

def main():
    ap=argparse.ArgumentParser();ap.add_argument('--report',type=Path,required=True)
    ap.add_argument('--device',choices=['cpu','cuda'],default='cpu');args=ap.parse_args()
    started=time.monotonic();torch.set_num_threads(2);torch.manual_seed(20261102)
    torch.backends.cuda.matmul.allow_tf32=False;torch.backends.cudnn.allow_tf32=False
    config=resolve_config(ROOT/'configs/train_24m.json')
    data=RelativeDataset(config['prepared_dir'],'train');chosen={}
    for i,row in enumerate(data.rows):
        key=(row['target_kind'],row['channels'])
        if 100<=row['kpoints']<=800 and 2<=row['sites']<=12:
            chosen.setdefault(key,i)
        if len(chosen)==4:break
    assert len(chosen)==4,chosen
    samples=[data[i] for i in chosen.values()]
    rows=[data.rows[i] for i in chosen.values()]
    for row,sample in zip(rows,samples):
        inp,out=read_source(data,row)
        assert torch.equal(sample['y'],torch.tensor(out['eigenvalues_ev'],dtype=torch.float32))
        assert torch.equal(sample['label_mask'],torch.tensor(out['label_valid_mask']))
        assert torch.equal(sample['k_frac'],torch.tensor(inp['k_geometry']['kpoints_fractional'],dtype=torch.float32))
        assert sample['channel_ids']==out['channel_ids']
        features=encode_input(inp,data.schema)
        for key,value in safe_model_input(sample).items():
            assert torch.equal(value,features[key]) if torch.is_tensor(value) else value==features[key]
        poisoned=dict(sample,y=torch.full_like(sample['y'],12345),reference_energy_ev=999,
                      requested_band_indices=torch.ones(12))
        clean=safe_model_input(poisoned)
        assert not (set(clean)&FORBIDDEN_MODEL_KEYS) and 'y' not in clean and 'label_mask' not in clean
        bad=copy.deepcopy(inp);bad['band_request']['selection_parameters']['occupied_band_count_per_channel']=[99]
        try:validate_input(bad)
        except ValueError:pass
        else:raise AssertionError('Leaked occupied count accepted')
    cpu_samples=samples
    device=torch.device(args.device)
    samples=[move_sample(s,device) for s in samples];inputs=[safe_model_input(s) for s in samples]
    model=PeriodicNQSBandModel(**config['model']).to(device).eval()
    aux=StructureObjectives(model.hidden_dim,**config['structure_objectives']).to(device)
    counts=dict(model=model.parameter_count(),auxiliary=sum(p.numel() for p in aux.parameters()))
    assert counts==dict(model=24175991,auxiliary=131713),counts
    if device.type=='cuda':torch.cuda.reset_peak_memory_stats()
    errors={}
    with torch.no_grad():
        outputs=model.forward_batch(inputs)
        for p,s in zip(outputs,samples):
            assert p.shape==s['y'].shape and torch.isfinite(p).all()
            assert (p[...,1:]>=p[...,:-1]).all()
        s=inputs[0];expected=outputs[0]
        errors['batch_vs_single_ev']=close(model(s),expected)
        shifted=dict(s,k_frac=s['k_frac']+s['pbc'].float())
        errors['q_plus_integer_G_ev']=close(model(shifted),expected)
        shifted_anchor=dict(s,anchor_k_frac=s['anchor_k_frac']+s['pbc'].float())
        errors['anchor_plus_integer_G_ev']=close(model(shifted_anchor),expected)
        perm=torch.randperm(len(s['k_frac']),device=device)
        errors['query_permutation_ev']=close(model(dict(s,k_frac=s['k_frac'][perm])),expected[:,perm])
        pick=torch.arange(0,len(s['k_frac']),3,device=device)
        errors['query_subset_ev']=close(model(dict(s,k_frac=s['k_frac'][pick])),expected[:,pick])
        model.k_chunk_size=37;model.hermitian.k_chunk_size=37
        errors['chunk_size_ev']=close(model(s),expected)
        model.k_chunk_size=config['model']['k_chunk_size'];model.hermitian.k_chunk_size=config['model']['k_chunk_size']
        nodes,context=model.encode_crystals([s]);path=model._point_latents([s],context,nodes)[0]
        channels=model._channel_conditions([s]);matrix=model.hermitian.matrix(context[0][None]+channels,s['k_frac'],s['pbc'],path)
        errors['hermitian_symmetry']=close(matrix,matrix.mH,1e-6)
        errors['eigenvalue_decode_ev']=close(torch.linalg.eigvalsh(matrix)*model.energy_scale_ev,expected)
        if s['task_request']==0:
            changed=dict(s,anchor_k_frac=s['anchor_k_frac']+s['pbc'].float()*.173)
            errors['anchor_condition_effect_ev']=float((model(changed)-expected).abs().max())
            assert errors['anchor_condition_effect_ev']>1e-6
        try:model(dict(s,requested_band_indices=torch.arange(12,device=device)))
        except ValueError:pass
        else:raise AssertionError('Legacy index conditioning accepted')
        # Evaluation must use full auxiliary weights despite training warmup.
        ev=evaluate(model,RelativeSlotCompositeLoss(**config['composite_loss']),cpu_samples,
                    dict(config,device=args.device,data_workers=0,batch_size=4),device)
        assert ev['materials']==4 and np.isfinite(ev['loss_dimensionless'])
    model.train();criterion=RelativeSlotCompositeLoss(**config['composite_loss'])
    optimizer=torch.optim.AdamW(list(model.parameters())+list(aux.parameters()),lr=1e-5)
    before=model.task_request_encoder[0].weight.detach().clone()
    predictions=model.forward_batch(inputs)
    spectral,_=criterion.loss_only_tensors(predictions,samples,step=1000)
    structural,aux_metrics=aux(model,inputs[:2])
    loss=spectral+.02*structural;loss.backward()
    gradients={}
    for name,param in model.named_parameters():
        if param.grad is not None:
            assert torch.isfinite(param.grad).all(),name
            if any(x in name for x in ('task_request_encoder','query_projection','hermitian','blocks.0')):
                gradients[name]=float(param.grad.norm())
    for prefix in ('task_request_encoder','query_projection','hermitian','blocks.0'):
        assert any(k.startswith(prefix) and v>0 for k,v in gradients.items()),prefix
    for name,param in aux.named_parameters():
        if param.grad is not None:assert torch.isfinite(param.grad).all(),name
    grad_norm=float(torch.nn.utils.clip_grad_norm_(list(model.parameters())+list(aux.parameters()),1.,error_if_nonfinite=True))
    optimizer.step();assert not torch.equal(before,model.task_request_encoder[0].weight)
    report=dict(status='passed',device=args.device,torch=torch.__version__,records=rows,parameters=counts,
        total_parameters=sum(counts.values()),checks=['full_K_source_FP32_equal','channel_mask_order_preserved',
        'input_only_features','no_rank_or_numeric_reference_leak','malformed_contract_rejected',
        'finite_ordered_eigenvalues','periodic_queries_and_anchor','query_permutation_subset_chunk_invariance',
        'Hermitian_symmetry','full_weight_validation','finite_spectral_and_structure_gradients','AdamW_update'],
        errors=errors,validation=ev,loss=float(loss.detach()),gradient_norm=grad_norm,gradient_norms=gradients,
        aux_metrics=aux_metrics,elapsed_seconds=round(time.monotonic()-started,2),production_weights=False)
    if device.type=='cuda':
        report.update(gpu=torch.cuda.get_device_name(),peak_allocated_gib=torch.cuda.max_memory_allocated()/2**30,
                      peak_reserved_gib=torch.cuda.max_memory_reserved()/2**30)
    args.report.parent.mkdir(parents=True,exist_ok=True)
    args.report.write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    print(json.dumps({k:v for k,v in report.items() if k not in ('records','gradient_norms')},ensure_ascii=False))

if __name__=='__main__':main()
