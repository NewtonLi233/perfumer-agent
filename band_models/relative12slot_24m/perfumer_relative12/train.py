"""Fresh training, full-material accumulation, validation and resumable checkpoints."""
import argparse,contextlib,hashlib,json,math,os,random,time
from pathlib import Path
import numpy as np
import torch
from torch.utils.data import DataLoader
from .data import RelativeDataset,collate_materials,move_sample,safe_model_input
from .model import PeriodicNQSBandModel
from .loss import RelativeSlotCompositeLoss
from .structure_aux import StructureObjectives

def atomic_json(path,value):
    tmp=path.with_suffix(path.suffix+'.tmp')
    tmp.write_text(json.dumps(value,ensure_ascii=False,indent=2)+'\n',encoding='utf-8');os.replace(tmp,path)

def append_json(path,value):
    with path.open('a',encoding='utf-8') as f:f.write(json.dumps(value,ensure_ascii=False)+'\n')

def atomic_checkpoint(path,value):
    tmp=path.with_suffix(path.suffix+'.tmp');torch.save(value,tmp);os.replace(tmp,path)

def resolve_config(path):
    path=Path(path).resolve();config=json.loads(path.read_text('utf-8'))
    base=path.parent.parent if path.parent.name=='configs' else path.parent
    for key in ('prepared_dir','run_dir'):
        p=Path(config[key]);config[key]=str((base/p).resolve() if not p.is_absolute() else p.resolve())
    root=Path(config['prepared_dir'])
    schema=json.loads((root/'feature_schema.json').read_text('utf-8'))
    norm=json.loads((root/'normalization.json').read_text('utf-8'))
    config['model'].update(global_dim=schema['global']['dimension'],node_dim=schema['node']['dimension'],
        energy_scale_ev=norm['energy_scale_ev'],nosoc_axis_value_offsets=schema['nosoc_axis_value_offsets'])
    return config

def microbatches(samples,config):
    current=[];edges=queries=0
    for sample in samples:
        ne=sample['edge_index'].shape[1];nq=len(sample['channels'])*len(sample['k_frac'])
        if current and (len(current)>=config['microbatch_materials'] or edges+ne>config['max_batch_edges'] or queries+nq>config['max_batch_queries']):
            yield current;current=[];edges=queries=0
        current.append(sample);edges+=ne;queries+=nq
    if current:yield current  # Oversize materials stay intact, never truncated.

def loader(dataset,config,indices=None):
    workers=config.get('data_workers',4)
    options=dict(batch_size=config['batch_size'],collate_fn=collate_materials,num_workers=workers,
                 pin_memory=config['device'].startswith('cuda'),sampler=indices,
                 generator=torch.Generator().manual_seed(config['seed']))
    if workers:options.update(prefetch_factor=2,persistent_workers=False)
    return DataLoader(dataset,**options)

@torch.no_grad()
def evaluate(model,criterion,dataset,config,device):
    was_training=model.training;model.eval();total_loss=total_mae=0.;n=0
    try:
        for batch in loader(dataset,config):
            for chunk in microbatches(batch,config):
                samples=[move_sample(s,device) for s in chunk]
                preds=model.forward_batch([safe_model_input(s) for s in samples])
                loss,metrics=criterion.evaluation_forward_tensors(preds,samples)
                total_loss+=float(loss)*len(samples)
                total_mae+=metrics['relative_slot_mae_ev']*len(samples);n+=len(samples)
    finally:model.train(was_training)
    if not n:raise ValueError('Empty validation split')
    return dict(materials=n,loss_dimensionless=total_loss/n,mae_ev=total_mae/n)

@contextlib.contextmanager
def run_lock(root):
    """OS file lock is released even after process death; no stale PID lockouts."""
    path=root/'run.lock';handle=path.open('a+b');handle.seek(0)
    if path.stat().st_size==0:handle.write(b'0');handle.flush()
    handle.seek(0)
    if os.name=='nt':
        import msvcrt
        msvcrt.locking(handle.fileno(),msvcrt.LK_NBLCK,1)
    else:
        import fcntl
        fcntl.flock(handle.fileno(),fcntl.LOCK_EX|fcntl.LOCK_NB)
    try:yield
    finally:
        handle.seek(0)
        if os.name=='nt':msvcrt.locking(handle.fileno(),msvcrt.LK_UNLCK,1)
        else:fcntl.flock(handle.fileno(),fcntl.LOCK_UN)
        handle.close()

def train(config,resume=False,max_updates=None):
    run=Path(config['run_dir']);run.mkdir(parents=True,exist_ok=True)
    with run_lock(run):return _train(config,resume,max_updates)

def _train(config,resume,max_updates):
    run=Path(config['run_dir']);device=torch.device(config['device'])
    if device.type=='cuda' and not torch.cuda.is_available():raise RuntimeError('CUDA unavailable')
    torch.set_num_threads(config.get('torch_threads',2));torch.backends.cuda.matmul.allow_tf32=False;torch.backends.cudnn.allow_tf32=False
    random.seed(config['seed']);np.random.seed(config['seed']);torch.manual_seed(config['seed'])
    if torch.cuda.is_available():torch.cuda.manual_seed_all(config['seed'])
    train_data=RelativeDataset(config['prepared_dir'],'train',config.get('cache_shards',16))
    val_data=RelativeDataset(config['prepared_dir'],'val',config.get('cache_shards',16))
    if config['model']['cutoff']!=train_data.manifest['cutoff_angstrom']:
        raise ValueError('Graph preparation and model cutoff must agree')
    if train_data.manifest.get('source_subset_limit') and not max_updates:
        raise ValueError('Subset preparation is for disposable smoke checks only')
    model=PeriodicNQSBandModel(**config['model']).to(device)
    aux=StructureObjectives(model.hidden_dim,**config['structure_objectives']).to(device)
    criterion=RelativeSlotCompositeLoss(**config['composite_loss'])
    params=list(model.parameters())+list(aux.parameters())
    optimizer=torch.optim.AdamW(params,lr=config['peak_learning_rate'],weight_decay=config['weight_decay'])
    scheduler=torch.optim.lr_scheduler.ReduceLROnPlateau(optimizer,mode='min',factor=.5,patience=8,min_lr=config['minimum_learning_rate'])
    state=dict(epoch=0,offset=0,successful_updates=0,samples_exposed=0,best_validation=float('inf'),elapsed_seconds=0.)
    if resume:
        saved=torch.load(run/'latest.pt',map_location='cpu',weights_only=True)
        if saved['contract']!='relative-12slot-v1' or saved['data_fingerprint']!=train_data.manifest['fingerprint']:
            raise ValueError('Checkpoint belongs to different data/task')
        if saved['config']['model']!=config['model'] or saved['config']['composite_loss']!=config['composite_loss']:
            raise ValueError('Model/loss changed; use a new run')
        resume_keys=('seed','batch_size','structure_objectives','auxiliary_every_updates','auxiliary_materials',
                     'auxiliary_weight','peak_learning_rate','minimum_learning_rate','warmup_updates',
                     'weight_decay','gradient_clip_norm')
        if any(saved['config'][key]!=config[key] for key in resume_keys):
            raise ValueError('Training semantics changed; use a new run')
        model.load_state_dict(saved['model']);aux.load_state_dict(saved['auxiliary']);optimizer.load_state_dict(saved['optimizer'])
        scheduler.load_state_dict(saved['scheduler']);state.update(saved['training_state'])
        random.setstate(saved['python_rng']);torch.set_rng_state(saved['torch_rng'])
        if device.type=='cuda' and saved['cuda_rng']:torch.cuda.set_rng_state_all(saved['cuda_rng'])
    elif (run/'latest.pt').exists() or (run/'training.jsonl').exists():
        raise FileExistsError('Existing run: use --resume or a new run directory')
    previous_elapsed=state['elapsed_seconds'];start=time.monotonic();window_start=start;window_materials=0;window_sum=0.;window_batches=0
    atomic_json(run/'config.json',config)
    counts=dict(model_parameters=model.parameter_count(),auxiliary_parameters=sum(p.numel() for p in aux.parameters()))
    counts['total_trainable_parameters']=sum(p.numel() for p in params)
    atomic_json(run/'model_summary.json',counts)
    def status(phase,**extra):
        payload=dict(status=phase,pid=os.getpid(),updated_unix_time=time.time(),device=str(device),
                     max_epochs=config['max_epochs'],learning_rate=optimizer.param_groups[0]['lr'],
                     elapsed_seconds=previous_elapsed+time.monotonic()-start,**{k:v for k,v in state.items() if k not in ('elapsed_seconds','best_validation')},**counts,**extra)
        if device.type=='cuda':payload.update(gpu_allocated_gib=torch.cuda.memory_allocated()/2**30,gpu_reserved_gib=torch.cuda.memory_reserved()/2**30)
        atomic_json(run/'status.json',payload)
    def save(name='latest.pt'):
        state['elapsed_seconds']=previous_elapsed+time.monotonic()-start
        atomic_checkpoint(run/name,dict(contract='relative-12slot-v1',model=model.state_dict(),auxiliary=aux.state_dict(),
            optimizer=optimizer.state_dict(),scheduler=scheduler.state_dict(),training_state=dict(state),config=config,
            data_fingerprint=train_data.manifest['fingerprint'],feature_schema=train_data.schema,
            python_rng=random.getstate(),torch_rng=torch.get_rng_state(),cuda_rng=torch.cuda.get_rng_state_all() if device.type=='cuda' else []))
    status('training');model.train()
    try:
        while state['epoch']<config['max_epochs']:
            order=torch.randperm(len(train_data),generator=torch.Generator().manual_seed(config['seed']+state['epoch'])).tolist()
            iterator=loader(train_data,config,order[state['offset']:])
            for batch in iterator:
                if (run/'PAUSE').exists():save();status('paused');return
                if max_updates is not None and state['successful_updates']>=max_updates:save();status('stopped_at_update_limit');return
                optimizer.zero_grad(set_to_none=True);batch_loss=0.
                if state['successful_updates']<config['warmup_updates']:
                    lr=config['peak_learning_rate']*(state['successful_updates']+1)/max(config['warmup_updates'],1)
                    for group in optimizer.param_groups:group['lr']=lr
                for chunk in microbatches(batch,config):
                    samples=[move_sample(s,device) for s in chunk]
                    predictions=model.forward_batch([safe_model_input(s) for s in samples])
                    loss,_=criterion.loss_only_tensors(predictions,samples,step=state['successful_updates'])
                    weighted=loss*(len(chunk)/len(batch));weighted.backward();batch_loss+=float(weighted.detach())
                auxiliary_metrics={}
                if config['structure_objectives']['enabled'] and state['successful_updates']%config['auxiliary_every_updates']==0:
                    chosen=[];seen=set()
                    for s in batch:
                        if s['group'] not in seen:chosen.append(move_sample(safe_model_input(s),device));seen.add(s['group'])
                        if len(chosen)>=config['auxiliary_materials']:break
                    aux_loss,auxiliary_metrics=aux(model,chosen)
                    (config['auxiliary_weight']*aux_loss).backward()
                norm=torch.nn.utils.clip_grad_norm_(params,config['gradient_clip_norm'],error_if_nonfinite=True)
                optimizer.step();state['successful_updates']+=1;state['offset']+=len(batch);state['samples_exposed']+=len(batch)
                window_materials+=len(batch);window_sum+=batch_loss*len(batch);window_batches+=1
                if state['successful_updates']%config['log_every']==0 or state['successful_updates']==1:
                    seconds=time.monotonic()-window_start
                    item=dict(epoch=state['epoch'],successful_updates=state['successful_updates'],samples_exposed=state['samples_exposed'],
                        loss_dimensionless=window_sum/max(window_materials,1),materials_per_second=window_materials/max(seconds,1e-9),
                        learning_rate=optimizer.param_groups[0]['lr'],gradient_norm=float(norm),window_materials=window_materials,**auxiliary_metrics)
                    append_json(run/'training.jsonl',item);status('training',last_window=item);print(json.dumps(item),flush=True)
                    window_start=time.monotonic();window_materials=0;window_sum=0.;window_batches=0
                if state['successful_updates']%config['checkpoint_every']==0:save()
                if max_updates is not None and state['successful_updates']>=max_updates:save();status('stopped_at_update_limit');return
            status('validating');metrics=evaluate(model,criterion,val_data,config,device)
            metrics.update(epoch=state['epoch'],successful_updates=state['successful_updates']);append_json(run/'validation.jsonl',metrics)
            if state['successful_updates']>=config['warmup_updates']:scheduler.step(metrics['loss_dimensionless'])
            improved=metrics['loss_dimensionless']<state['best_validation']
            if improved:state['best_validation']=metrics['loss_dimensionless']
            state['epoch']+=1;state['offset']=0;save()
            if improved:save('best.pt')
            status('training',last_validation=metrics)
        save();status('complete')
    except KeyboardInterrupt:
        save();status('paused_by_interrupt');raise
    except Exception as exc:
        status('failed',error=f'{type(exc).__name__}: {exc}');raise

def main(argv=None):
    ap=argparse.ArgumentParser();ap.add_argument('--config',type=Path,required=True);ap.add_argument('--resume',action='store_true')
    ap.add_argument('--max-updates',type=int);ap.add_argument('--device');ap.add_argument('--run-dir',type=Path)
    args=ap.parse_args(argv);config=resolve_config(args.config)
    if args.device:config['device']=args.device
    if args.run_dir:config['run_dir']=str(args.run_dir.resolve())
    train(config,args.resume,args.max_updates)

if __name__=='__main__':main()
