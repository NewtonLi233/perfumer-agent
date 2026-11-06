"""Build complete graph/label mmap shards before training, without changing source labels."""
import argparse,collections,concurrent.futures,hashlib,json,os,time
from pathlib import Path
import torch
from .contract import parse_record
from .data import make_sample,sha256_file
from .physics import require
from .prepare import write_json

STATE={}
def init(schema,manifest,destination):
    torch.set_num_threads(1)
    STATE.update(schema=schema,manifest=manifest,destination=destination)

def build_one(number,rows):
    source=Path(STATE['manifest']['source_path']);samples=[]
    with source.open('rb') as f:
        for row in rows:
            f.seek(row['offset']);raw=f.read(row['bytes'])
            require(hashlib.sha256(raw).hexdigest()==row['sha256'],'Source row changed')
            sample=make_sample(*parse_record(raw),STATE['schema'],STATE['manifest']['cutoff_angstrom'])
            sample.update(source_line=row['line'],group=row['group']);samples.append(sample)
    path=Path(STATE['destination'])/f'shard_{number:05d}.pt';partial=path.with_suffix('.pt.partial')
    torch.save(dict(fingerprint=STATE['manifest']['fingerprint'],samples=samples),partial)
    os.replace(partial,path)
    return dict(file=path.name,bytes=path.stat().st_size,sha256=sha256_file(path),records=len(rows),
                max_edges=max(s['edge_index'].shape[1] for s in samples),
                max_queries=max(len(s['channels'])*len(s['k_frac']) for s in samples))

def main(argv=None):
    ap=argparse.ArgumentParser();ap.add_argument('--prepared',type=Path,required=True)
    ap.add_argument('--workers',type=int,default=6);ap.add_argument('--shard-records',type=int,default=128)
    args=ap.parse_args(argv);root=args.prepared.resolve()
    manifest=json.loads((root/'manifest.json').read_text('utf-8'));schema=json.loads((root/'feature_schema.json').read_text('utf-8'))
    require(manifest['status']=='complete','Preparation incomplete')
    for name,h in manifest['metadata_sha256'].items():require(sha256_file(root/name)==h,'Metadata changed')
    if (root/'cache_manifest.json').exists():raise FileExistsError('Cache already completed')
    cache=root/'cache';cache.mkdir(exist_ok=True)
    require(not any(cache.iterdir()),'Cache directory must be empty; keep failed attempts separate')
    def batches():
        batch=[];number=0
        with (root/'records.jsonl').open(encoding='utf-8') as f:
            for line in f:
                batch.append(json.loads(line))
                if len(batch)==args.shard_records:yield number,batch;number+=1;batch=[]
            if batch:yield number,batch
    pending=collections.deque();iterator=iter(batches());ended=False;shards=[];n=0;start=time.monotonic();last=0
    with concurrent.futures.ProcessPoolExecutor(max_workers=args.workers,initializer=init,initargs=(schema,manifest,str(cache))) as pool:
        while pending or not ended:
            while len(pending)<2*args.workers and not ended:
                try:number,rows=next(iterator)
                except StopIteration:ended=True;break
                pending.append(pool.submit(build_one,number,rows))
            if not pending:continue
            entry=pending.popleft().result();shards.append(entry);n+=entry['records']
            if time.monotonic()-last>20:
                p=dict(phase='building_graph_cache',records=n,total=manifest['records'],elapsed_seconds=round(time.monotonic()-start,1))
                write_json(root/'cache_progress.json',p);print(json.dumps(p),flush=True);last=time.monotonic()
    require(n==manifest['records'],'Graph cache count mismatch')
    result=dict(status='complete',fingerprint=manifest['fingerprint'],shard_records=args.shard_records,records=n,shards=shards,
                elapsed_seconds=round(time.monotonic()-start,1),source_labels='FP32 tensors; all source values/order kept without reselection or shifts')
    write_json(root/'cache_manifest.json',result);print(json.dumps(dict(status='complete',records=n,shards=len(shards))),flush=True)

if __name__=='__main__':main()
