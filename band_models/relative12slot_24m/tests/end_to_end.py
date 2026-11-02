"""Disposable real-data preparation/cache/training/resume/prediction integration test."""
import argparse,copy,json,subprocess,sys,time
from pathlib import Path
import torch
ROOT=Path(__file__).resolve().parents[1];sys.path.insert(0,str(ROOT))
from perfumer_relative12.data import RelativeDataset
from perfumer_relative12.contract import parse_record,validate_record

def run(*args):
    result=subprocess.run([sys.executable,*map(str,args)],cwd=ROOT,capture_output=True,text=True,encoding='utf-8')
    if result.returncode:raise RuntimeError(result.stdout+'\n'+result.stderr)
    print(result.stdout.strip(),flush=True)

def main():
    ap=argparse.ArgumentParser();ap.add_argument('--work-dir',type=Path,required=True)
    ap.add_argument('--report',type=Path,required=True);args=ap.parse_args()
    started=time.monotonic();work=args.work_dir.resolve();work.mkdir(parents=True,exist_ok=False)
    full=RelativeDataset(ROOT/'prepared','all');counts={'train':8,'val':2,'test':2};selected=[];groups=set()
    for row in full.rows:
        if counts[row['split']]>0 and row['group'] not in groups and row['sites']<=12 and row['kpoints']<=800:
            selected.append(row);groups.add(row['group']);counts[row['split']]-=1
        if not any(counts.values()):break
    assert not any(counts.values()),counts
    with full.source.open('rb') as source,(work/'fixture.jsonl').open('wb') as target:
        for row in selected:source.seek(row['offset']);target.write(source.read(row['bytes']))
    run(ROOT/'prepare.py','--source',work/'fixture.jsonl','--output',work/'prepared','--workers','2')
    raw=RelativeDataset(work/'prepared','all');expected=[raw[i] for i in range(len(raw))]
    run(ROOT/'build_cache.py','--prepared',work/'prepared','--workers','2','--shard-records','4')
    cached=RelativeDataset(work/'prepared','all',cache_shards=1)
    for i in reversed(range(len(cached))):
        actual=cached[i]
        for key,value in expected[i].items():
            assert torch.equal(value,actual[key]) if torch.is_tensor(value) else value==actual[key],(i,key)
    config=json.loads((ROOT/'configs/train_24m.json').read_text('utf-8'))
    config.update(prepared_dir=str(work/'prepared'),run_dir=str(work/'uninterrupted'),device='cpu',
        batch_size=2,microbatch_materials=2,data_workers=2,max_epochs=1,log_every=1,
        checkpoint_every=2,auxiliary_every_updates=1,warmup_updates=2)
    # Small model isolates orchestration correctness; acceptance.py checks the full 24M model.
    config['model'].update(hidden_dim=64,message_layers=2)
    (work/'config.json').write_text(json.dumps(config,indent=2),encoding='utf-8')
    run(ROOT/'train.py','--config',work/'config.json','--max-updates','8')
    run(ROOT/'train.py','--config',work/'config.json','--run-dir',work/'resumed','--max-updates','2')
    middle=torch.load(work/'resumed/latest.pt',map_location='cpu',weights_only=True)
    assert middle['training_state']['successful_updates']==2 and middle['training_state']['offset']==4
    run(ROOT/'train.py','--config',work/'config.json','--run-dir',work/'resumed','--resume','--max-updates','8')
    a=torch.load(work/'uninterrupted/latest.pt',map_location='cpu',weights_only=True)
    b=torch.load(work/'resumed/latest.pt',map_location='cpu',weights_only=True)
    maximum_parameter_difference=0.
    for section in ('model','auxiliary'):
        for name,value in a[section].items():
            difference=float((value-b[section][name]).abs().max())
            maximum_parameter_difference=max(maximum_parameter_difference,difference)
            assert difference<=2e-6,(section,name,difference)
    assert torch.equal(a['torch_rng'],b['torch_rng']) and a['python_rng']==b['python_rng']
    assert b['training_state']['successful_updates']==4 and b['training_state']['samples_exposed']==8
    assert b['training_state']['epoch']==1 and b['training_state']['offset']==0
    status=json.loads((work/'resumed/status.json').read_text('utf-8'));assert status['status']=='complete'
    validation=json.loads((work/'resumed/validation.jsonl').read_text('utf-8'))
    assert validation['materials']==2 and (work/'resumed/best.pt').exists()
    with (work/'fixture.jsonl').open('rb') as f:inp,_=parse_record(f.readline())
    (work/'input_only.json').write_text(json.dumps(inp),encoding='utf-8')
    run(ROOT/'predict.py','--checkpoint',work/'resumed/best.pt','--input',work/'input_only.json',
        '--output',work/'prediction.json','--device','cpu')
    prediction=json.loads((work/'prediction.json').read_text('utf-8'));validate_record(inp,prediction)
    report=dict(status='passed',checks=['streaming_preparation','composition_split_no_overlap','parallel_graph_cache',
        'mmap_raw_equality_with_LRU_eviction','Windows_DataLoader_spawn_2_workers','four_optimizer_updates',
        'resume_offset_no_repeat_or_skip','CPU_resumed_weights_match_uninterrupted_within_2e-6','RNG_states_equal',
        'full_fixture_VAL_and_best_checkpoint','input_only_predict_CLI'],
        fixture_counts={'train':8,'val':2,'test':2},smoke_model_hidden=64,smoke_model_layers=2,
        validation=validation,successful_updates=4,samples_exposed=8,
        maximum_resumed_parameter_difference=maximum_parameter_difference,
        prediction_shape=list(torch.tensor(prediction['eigenvalues_ev']).shape),
        work_dir=str(work),elapsed_seconds=round(time.monotonic()-started,2),production_weights=False)
    args.report.parent.mkdir(parents=True,exist_ok=True)
    args.report.write_text(json.dumps(report,indent=2)+'\n',encoding='utf-8');print(json.dumps(report))

if __name__=='__main__':main()
