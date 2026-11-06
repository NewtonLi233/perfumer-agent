"""Fresh training, full-material accumulation, validation and resumable checkpoints."""
import argparse,contextlib,hashlib,json,math,os,random,signal,threading,time
from pathlib import Path
import numpy as np
import torch
from torch.utils.data import DataLoader
from .data import RelativeDataset,collate_materials,move_sample,safe_model_input
from .model import PeriodicNQSBandModel
from .loss import RelativeSlotCompositeLoss
from .structure_aux import StructureObjectives

def replace_atomic(source,destination,timeout=10.):
    """Windows readers/antivirus may briefly hold the destination during rename."""
    deadline=time.monotonic()+timeout
    while True:
        try:
            os.replace(source,destination)
            return
        except OSError as exc:
            if os.name!='nt' or getattr(exc,'winerror',None) not in (5,32,33) or time.monotonic()>=deadline:
                raise
            time.sleep(.02)


def atomic_json(path,value):
    tmp=path.with_suffix(path.suffix+'.tmp')
    tmp.write_text(json.dumps(value,ensure_ascii=False,indent=2)+'\n',encoding='utf-8');replace_atomic(tmp,path)

def append_json(path,value):
    with path.open('a',encoding='utf-8') as f:f.write(json.dumps(value,ensure_ascii=False)+'\n')

def atomic_checkpoint(path,value):
    tmp=path.with_suffix(path.suffix+'.tmp');torch.save(value,tmp);replace_atomic(tmp,path)


def numpy_rng_state():
    """Only built-in values, so checkpoints remain weights_only-loadable."""
    algorithm,keys,position,has_gauss,cached_gaussian=np.random.get_state()
    return dict(algorithm=algorithm,keys=keys.tolist(),position=int(position),
                has_gauss=int(has_gauss),cached_gaussian=float(cached_gaussian))


def restore_numpy_rng_state(state):
    np.random.set_state((state['algorithm'],np.asarray(state['keys'],dtype=np.uint32),
                         state['position'],state['has_gauss'],state['cached_gaussian']))


@contextlib.contextmanager
def deferred_interrupt():
    """Ctrl+C requests a stop; never interrupt a partially applied optimizer step."""
    request=dict(requested=False,signal=None)
    previous={}
    def handler(number,frame):
        request.update(requested=True,signal=signal.Signals(number).name)
    if threading.current_thread() is threading.main_thread():
        for number in (signal.SIGINT,getattr(signal,'SIGBREAK',None)):
            if number is not None:
                previous[number]=signal.getsignal(number);signal.signal(number,handler)
    try:yield request
    finally:
        for number,handler in previous.items():signal.signal(number,handler)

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

def criterion_from_config(config):
    backend=config.get('loss_backend','reference')
    if backend=='batched':
        from .batched_loss import BatchedRelativeSlotCompositeLoss
        return BatchedRelativeSlotCompositeLoss(**config['composite_loss'])
    if backend!='reference':raise ValueError('loss_backend must be reference or batched')
    return RelativeSlotCompositeLoss(**config['composite_loss'])


def transfer_batch(samples,device,config):
    if config.get('packed_transfer',False):
        from .transfer import move_material_batch
        return move_material_batch(samples,device)
    return [move_sample(s,device) for s in samples]


def loader(dataset,config,indices=None):
    workers=config.get('data_workers',4)
    options=dict(batch_size=config['batch_size'],collate_fn=collate_materials,num_workers=workers,
                 pin_memory=config['device'].startswith('cuda') and not config.get('packed_transfer',False),sampler=indices,
                 generator=torch.Generator().manual_seed(config['seed']))
    if workers:options.update(prefetch_factor=config.get('prefetch_factor',2),persistent_workers=False)
    return DataLoader(dataset,**options)

@torch.no_grad()
def evaluate(model,criterion,dataset,config,device):
    was_training=model.training;model.eval();total_loss=total_mae=0.;n=0
    total_bias=total_relative_centers=0.
    total_reference_center=total_relative_spectrum=0.;metal_materials=0
    try:
        for batch in loader(dataset,config):
            for chunk in microbatches(batch,config):
                samples=transfer_batch(chunk,device,config)
                preds,reference_components=model.forward_batch_with_reference([safe_model_input(s) for s in samples])
                loss,metrics=criterion.evaluation_forward_tensors(preds,samples,
                    reference_components=reference_components)
                total_loss+=float(loss)*len(samples)
                total_mae+=metrics['relative_slot_mae_ev']*len(samples)
                total_bias+=metrics['components']['material_bias']['raw_mean']*len(samples)
                total_relative_centers+=metrics['components']['relative_slot_center']['raw_mean']*len(samples)
                center_metrics=metrics['components']['reference_center']
                spectrum_metrics=metrics['components']['relative_spectrum']
                eligible=center_metrics['eligible_material_count']
                assert eligible==spectrum_metrics['eligible_material_count']
                if eligible:
                    total_reference_center+=center_metrics['raw_mean_over_eligible_materials']*eligible
                    total_relative_spectrum+=spectrum_metrics['raw_mean_over_eligible_materials']*eligible
                metal_materials+=eligible
                n+=len(samples)
    finally:model.train(was_training)
    if not n:raise ValueError('Empty validation split')
    return dict(materials=n,loss_dimensionless=total_loss/n,mae_ev=total_mae/n,
        original_reference_mae_ev=total_mae/n,mean_abs_material_bias_ev=total_bias/n,
        relative_slot_center_mae_ev=total_relative_centers/n,metal_materials=metal_materials,
        reference_center_mae_ev=total_reference_center/metal_materials if metal_materials else None,
        relative_spectrum_mae_ev=total_relative_spectrum/metal_materials if metal_materials else None)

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
    with run_lock(run),deferred_interrupt() as interrupt:
        return _train(config,resume,max_updates,interrupt)

def _train(config,resume,max_updates,interrupt=None):
    interrupt=interrupt if interrupt is not None else dict(requested=False,signal=None)
    run=Path(config['run_dir']);device=torch.device(config['device'])
    if device.type=='cuda' and not torch.cuda.is_available():raise RuntimeError('CUDA unavailable')
    torch.set_num_threads(config.get('torch_threads',2));torch.backends.cuda.matmul.allow_tf32=False;torch.backends.cudnn.allow_tf32=False
    random.seed(config['seed']);np.random.seed(config['seed']);torch.manual_seed(config['seed'])
    if torch.cuda.is_available():torch.cuda.manual_seed_all(config['seed'])
    train_data=RelativeDataset(config['prepared_dir'],'train',config.get('cache_shards',16))
    val_data=RelativeDataset(config['prepared_dir'],'val',config.get('cache_shards',16))
    cache_backend=config.get('cache_backend','auto')
    if cache_backend not in ('auto','shards','flat'):
        raise ValueError('cache_backend must be auto, shards, or flat')
    if cache_backend=='shards':
        train_data.flat_cache=val_data.flat_cache=None
    elif cache_backend=='flat' and (train_data.flat_cache is None or val_data.flat_cache is None):
        raise ValueError('cache_backend=flat requires a completed bound flat cache')
    if config['model']['cutoff']!=train_data.manifest['cutoff_angstrom']:
        raise ValueError('Graph preparation and model cutoff must agree')
    if train_data.manifest.get('source_subset_limit') and not max_updates:
        raise ValueError('Subset preparation is for disposable smoke checks only')
    model=PeriodicNQSBandModel(**config['model']).to(device)
    aux=StructureObjectives(model.hidden_dim,**config['structure_objectives']).to(device)
    criterion=criterion_from_config(config)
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
        if 'numpy_rng' in saved:restore_numpy_rng_state(saved['numpy_rng'])
        if device.type=='cuda' and saved['cuda_rng']:torch.cuda.set_rng_state_all(saved['cuda_rng'])
    elif any((run/name).exists() for name in ('latest.pt','initial.pt','training.jsonl')):
        raise FileExistsError('Existing run: use --resume or a new run directory')
    previous_elapsed=state['elapsed_seconds'];start=time.monotonic();window_start=start
    window_materials=window_queries=0;window_data_seconds=0.;window_sum=torch.zeros((),device=device);window_mae=torch.zeros((),device=device)
    window_reference_center=torch.zeros((),device=device)
    window_relative_spectrum=torch.zeros((),device=device)
    window_metal_materials=torch.zeros((),device=device)
    last_window={};last_validation={}
    atomic_json(run/'config.json',config)
    counts=dict(model_parameters=model.parameter_count(),auxiliary_parameters=sum(p.numel() for p in aux.parameters()))
    counts['total_trainable_parameters']=sum(p.numel() for p in params)
    if config.get('expected_total_trainable_parameters') is not None:
        if counts['total_trainable_parameters']!=config['expected_total_trainable_parameters']:
            raise ValueError('Parameter count differs from the declared fixed-capacity experiment')
    atomic_json(run/'model_summary.json',counts)
    def status(phase,**extra):
        payload=dict(status=phase,pid=os.getpid(),updated_unix_time=time.time(),device=str(device),
                     max_epochs=config['max_epochs'],learning_rate=optimizer.param_groups[0]['lr'],
                     elapsed_seconds=previous_elapsed+time.monotonic()-start,**{k:v for k,v in state.items() if k not in ('elapsed_seconds','best_validation')},**counts,
                     split_counts=train_data.manifest['split_counts'],last_window=last_window,last_validation=last_validation)
        payload.update(extra)
        if device.type=='cuda':payload.update(gpu_allocated_gib=torch.cuda.memory_allocated()/2**30,gpu_reserved_gib=torch.cuda.memory_reserved()/2**30,
                     gpu_peak_allocated_gib=torch.cuda.max_memory_allocated()/2**30,gpu_peak_reserved_gib=torch.cuda.max_memory_reserved()/2**30)
        atomic_json(run/'status.json',payload)
    def save(name='latest.pt'):
        state['elapsed_seconds']=previous_elapsed+time.monotonic()-start
        atomic_checkpoint(run/name,dict(contract='relative-12slot-v1',model=model.state_dict(),auxiliary=aux.state_dict(),
            optimizer=optimizer.state_dict(),scheduler=scheduler.state_dict(),training_state=dict(state),config=config,
            data_fingerprint=train_data.manifest['fingerprint'],feature_schema=train_data.schema,
            python_rng=random.getstate(),numpy_rng=numpy_rng_state(),torch_rng=torch.get_rng_state(),
            cuda_rng=torch.cuda.get_rng_state_all() if device.type=='cuda' else []))
    def pause_at_boundary():
        if interrupt['requested']:
            save();status('paused_by_interrupt',interrupt_signal=interrupt['signal']);return True
        if (run/'PAUSE').exists():
            save();status('paused');return True
        return False
    if not resume and config.get('save_initial_checkpoint',False):
        save('initial.pt')
        save()  # A zero-step recovery point exists before the first update.
    status('training');model.train()
    try:
        while state['epoch']<config['max_epochs']:
            if pause_at_boundary():return
            order=torch.randperm(len(train_data),generator=torch.Generator().manual_seed(config['seed']+state['epoch'])).tolist()
            iterator=loader(train_data,config,order[state['offset']:])
            previous_batch_end=time.monotonic()
            for batch in iterator:
                window_data_seconds+=time.monotonic()-previous_batch_end
                if pause_at_boundary():return
                if max_updates is not None and state['successful_updates']>=max_updates:save();status('stopped_at_update_limit');return
                optimizer.zero_grad(set_to_none=True)
                if state['successful_updates']<config['warmup_updates']:
                    lr=config['peak_learning_rate']*(state['successful_updates']+1)/max(config['warmup_updates'],1)
                    for group in optimizer.param_groups:group['lr']=lr
                for chunk in microbatches(batch,config):
                    samples=transfer_batch(chunk,device,config)
                    predictions,reference_components=model.forward_batch_with_reference([safe_model_input(s) for s in samples])
                    loss,diagnostics=criterion.loss_only_tensors(predictions,samples,step=state['successful_updates'],
                        reference_components=reference_components)
                    weighted=loss*(len(chunk)/len(batch));weighted.backward()
                    window_sum.add_(loss.detach()*len(chunk));window_mae.add_(diagnostics['mae_ev_tensor']*len(chunk))
                    window_reference_center.add_(diagnostics['reference_center_raw_sum_ev_tensor'])
                    window_relative_spectrum.add_(diagnostics['relative_spectrum_raw_sum_ev_tensor'])
                    window_metal_materials.add_(diagnostics['metal_material_count_tensor'])
                auxiliary_metrics={}
                if config['structure_objectives']['enabled'] and state['successful_updates']%config['auxiliary_every_updates']==0:
                    chosen=[];seen=set()
                    for s in batch:
                        if s['group'] not in seen:chosen.append(safe_model_input(s));seen.add(s['group'])
                        if len(chosen)>=config['auxiliary_materials']:break
                    aux_loss,auxiliary_metrics=aux(model,transfer_batch(chosen,device,config))
                    (config['auxiliary_weight']*aux_loss).backward()
                norm=torch.nn.utils.clip_grad_norm_(params,config['gradient_clip_norm'],error_if_nonfinite=True)
                optimizer.step();state['successful_updates']+=1;state['offset']+=len(batch);state['samples_exposed']+=len(batch)
                window_materials+=len(batch)
                window_queries+=sum(len(s['channels'])*len(s['k_frac']) for s in batch)
                if state['successful_updates']%config['log_every']==0 or state['successful_updates']==1:
                    loss_value,mae_value,norm_value,center_value,spectrum_value,metal_count=torch.stack((
                        window_sum,window_mae,norm,window_reference_center,window_relative_spectrum,window_metal_materials)).tolist()
                    seconds=time.monotonic()-window_start
                    item=dict(unix_time=time.time(),epoch=state['epoch'],successful_updates=state['successful_updates'],samples_exposed=state['samples_exposed'],
                        loss_dimensionless=loss_value/max(window_materials,1),mae_ev=mae_value/max(window_materials,1),
                        materials_per_second=window_materials/max(seconds,1e-9),query_rows_per_second=window_queries/max(seconds,1e-9),
                        learning_rate=optimizer.param_groups[0]['lr'],gradient_norm=norm_value,window_materials=window_materials,
                        reference_center_mae_ev=center_value/metal_count if metal_count else None,
                        relative_spectrum_mae_ev=spectrum_value/metal_count if metal_count else None,
                        window_metal_materials=int(metal_count),
                        window_query_rows=window_queries,window_seconds=seconds,data_wait_seconds=window_data_seconds,**auxiliary_metrics)
                    last_window=item
                    append_json(run/'training.jsonl',item);status('training',last_window=item);print(json.dumps(item),flush=True)
                    window_start=time.monotonic();window_materials=window_queries=0;window_data_seconds=0.;window_sum.zero_();window_mae.zero_()
                    window_reference_center.zero_();window_relative_spectrum.zero_();window_metal_materials.zero_()
                if pause_at_boundary():return
                if state['successful_updates']%config['checkpoint_every']==0 or state['successful_updates']==config.get('first_checkpoint_update',50):save()
                if max_updates is not None and state['successful_updates']>=max_updates:save();status('stopped_at_update_limit');return
                previous_batch_end=time.monotonic()
            status('validating');metrics=evaluate(model,criterion,val_data,config,device)
            if pause_at_boundary():return
            last_validation=metrics
            metrics.update(epoch=state['epoch'],successful_updates=state['successful_updates']);append_json(run/'validation.jsonl',metrics)
            if state['successful_updates']>=config['warmup_updates']:scheduler.step(metrics['loss_dimensionless'])
            improved=metrics['loss_dimensionless']<state['best_validation']
            if improved:state['best_validation']=metrics['loss_dimensionless']
            state['epoch']+=1;state['offset']=0;save()
            if improved:save('best.pt')
            status('training',last_validation=metrics)
            window_start=time.monotonic();window_materials=window_queries=0;window_data_seconds=0.;window_sum.zero_();window_mae.zero_()
            window_reference_center.zero_();window_relative_spectrum.zero_();window_metal_materials.zero_()
        save();status('complete')
    except KeyboardInterrupt:
        # SIGINT/SIGBREAK use the deferred path above. An explicitly raised
        # KeyboardInterrupt (or one from a non-main-thread caller) may happen
        # during optimizer.step, so it must never overwrite a safe checkpoint.
        status('interrupted_without_checkpoint',error='Unexpected KeyboardInterrupt; latest checkpoint preserved');raise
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
