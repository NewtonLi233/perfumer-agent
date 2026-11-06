"""Disposable CUDA extreme-TRAIN updates and complete VAL execution, no TEST."""
import gc
import json
import math
import sys
import time
import types
from pathlib import Path
import torch

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT))
from perfumer_relative12.data import RelativeDataset,safe_model_input
from perfumer_relative12.model import PeriodicNQSBandModel
from perfumer_relative12.structure_aux import StructureObjectives
from perfumer_relative12.train import resolve_config,criterion_from_config,microbatches,transfer_batch,evaluate

def main():
    started=time.monotonic()
    config=resolve_config(ROOT/'configs/train_center16m.json')
    torch.set_num_threads(config['torch_threads']);torch.manual_seed(config['seed'])
    torch.backends.cuda.matmul.allow_tf32=False;torch.backends.cudnn.allow_tf32=False
    train=RelativeDataset(config['prepared_dir'],'train')
    by_sites=max(range(len(train)),key=lambda i:train.rows[i]['sites'])
    by_queries=max(range(len(train)),key=lambda i:train.rows[i]['channels']*train.rows[i]['kpoints'])
    high_sites,high_queries=train[by_sites],train[by_queries]
    batches=[('largest_train_structure',[high_sites]),('largest_train_query_spectrum',[high_queries]),
        ('padded_train_stress_32',[high_queries]*12+[high_sites]*20)]
    model=PeriodicNQSBandModel(**config['model']).cuda().train()
    aux=StructureObjectives(model.hidden_dim,**config['structure_objectives']).cuda()
    params=list(model.parameters())+list(aux.parameters())
    criterion=criterion_from_config(config)
    optimizer=torch.optim.AdamW(params,lr=config['peak_learning_rate'])
    stress=[]
    for name,batch in batches:
        optimizer.zero_grad(set_to_none=True);gc.collect();torch.cuda.empty_cache();torch.cuda.reset_peak_memory_stats()
        begin=time.monotonic();chunk_losses=[];metal_count=0
        for chunk in microbatches(batch,config):
            samples=transfer_batch(chunk,'cuda',config)
            pred,parts=model.forward_batch_with_reference([safe_model_input(s) for s in samples])
            for p,s in zip(pred,samples):
                assert p.shape==s['y'].shape and bool(torch.isfinite(p).all())
                assert bool((p[...,1:]>=p[...,:-1]).all())
            loss,diag=criterion.loss_only_tensors(pred,samples,step=1000,reference_components=parts)
            assert bool(torch.isfinite(loss))
            (loss*len(chunk)/len(batch)).backward()
            chunk_losses.append(float(loss.detach()))
            metal_count+=int(diag['metal_material_count_tensor'])
        unique=[];seen=set()
        for s in batch:
            if s['group'] not in seen:unique.append(safe_model_input(s));seen.add(s['group'])
            if len(unique)==config['auxiliary_materials']:break
        extra,_=aux(model,transfer_batch(unique,'cuda',config))
        (config['auxiliary_weight']*extra).backward()
        norm=float(torch.nn.utils.clip_grad_norm_(params,config['gradient_clip_norm'],error_if_nonfinite=True))
        optimizer.step();torch.cuda.synchronize()
        stress.append({'case':name,'materials':len(batch),'metal_materials':metal_count,'gradient_norm':norm,
            'source_lines':sorted({s['source_line'] for s in batch}),'sites':max(len(s['z']) for s in batch),
            'max_query_rows':max(len(s['channels'])*len(s['k_frac']) for s in batch),
            'max_edges':max(s['edge_index'].shape[1] for s in batch),'chunk_losses':chunk_losses,
            'peak_allocated_gib':torch.cuda.max_memory_allocated()/2**30,
            'peak_reserved_gib':torch.cuda.max_memory_reserved()/2**30,'seconds':time.monotonic()-begin})
        print(json.dumps(stress[-1]),flush=True)
    optimizer.zero_grad(set_to_none=True)
    del optimizer,aux,params,pred,parts,loss,extra
    gc.collect();torch.cuda.empty_cache()
    val=RelativeDataset(config['prepared_dir'],'val')
    counts={'metal':0,'nonmetal':0,'max_abs_nonmetal_vbm_ev':0.0}
    original=model.forward_batch_with_reference
    def checked(self,samples):
        predictions,components=original(samples)
        for s,p,c in zip(samples,predictions,components):
            assert not p.requires_grad and bool(torch.isfinite(p).all())
            assert bool((p[...,1:]>=p[...,:-1]).all())
            torch.testing.assert_close(p,c['relative_spectrum_ev']+c['center_ev'],atol=0,rtol=0)
            if c['is_metal']:
                counts['metal']+=1
            else:
                counts['nonmetal']+=1
                vbm=abs(float(p[...,5].max()));assert vbm==0
                counts['max_abs_nonmetal_vbm_ev']=max(counts['max_abs_nonmetal_vbm_ev'],vbm)
        return predictions,components
    model.forward_batch_with_reference=types.MethodType(checked,model)
    torch.cuda.reset_peak_memory_stats()
    metrics=evaluate(model,criterion,val,config,'cuda')
    assert metrics['materials']==len(val)==2644 and metrics['metal_materials']==counts['metal']==1855
    assert counts['nonmetal']==789
    assert metrics['original_reference_mae_ev']==metrics['mae_ev']
    assert all(math.isfinite(v) for v in metrics.values())
    assert model.training and all(p.grad is None for p in model.parameters())
    result={'status':'passed','production_weights_loaded_or_saved':False,'test_used':False,
        'fully_weighted_new_losses_in_stress':True,'stress_updates':stress,'complete_validation':metrics,
        'validation_reference_checks':counts,'validation_backward':False,
        'validation_peak_allocated_gib':torch.cuda.max_memory_allocated()/2**30,
        'seconds':time.monotonic()-started,
        'note':'Execution acceptance using disposable random weights plus three stress updates; not an accuracy estimate.'}
    (ROOT/'reports/center_execution_preflight.json').write_text(json.dumps(result,indent=2)+'\n',encoding='utf-8')
    print(json.dumps(result),flush=True)

if __name__=='__main__':main()
