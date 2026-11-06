"""Streaming source index, composition-group splits and TRAIN-only feature statistics."""
import argparse,collections,concurrent.futures,hashlib,json,math,time
from fractions import Fraction
from functools import reduce
from pathlib import Path
import numpy as np
import torch
from .contract import parse_record,validate_record
from .physics import extract_physics,require
from .data import sha256_file

def composition_key(structure):
    counts={}
    for site in structure['sites']:
        for item in site['species']:
            counts[item['element']]=counts.get(item['element'],Fraction())+Fraction(str(item['occu']))
    denominator=math.lcm(*(v.denominator for v in counts.values()))
    integers={k:int(v*denominator) for k,v in counts.items()}
    divisor=reduce(math.gcd,integers.values())
    require(divisor>0,'Empty composition')
    return '|'.join(f'{k}:{integers[k]//divisor}' for k in sorted(integers))

def group_split(key,seed):
    value=int(hashlib.sha256(f'{seed}:{key}'.encode()).hexdigest()[:16],16)/2**64
    return 'test' if value<.02 else 'val' if value<.04 else 'train'

class Stats:
    def __init__(self):self.fields={}
    def update(self,leaves,training):
        for key,(value,known) in leaves.items():
            f=self.fields.setdefault(key,dict(kind='unknown',count=0,mean=0.,m2=0.,values=set()))
            if not known:continue
            kind='categorical' if isinstance(value,str) else 'numeric'
            require(f['kind'] in ('unknown',kind),'Mixed physical feature type: '+key)
            f['kind']=kind  # catalog shape/type only, never held-out statistics/vocabulary
            if not training:continue
            f['count']+=1
            if kind=='categorical':f['values'].add(value)
            else:
                delta=float(value)-f['mean'];f['mean']+=delta/f['count'];f['m2']+=delta*(float(value)-f['mean'])
    def finalize(self):
        fields=[];offset=0
        for name,f in sorted(self.fields.items()):
            row=dict(name=name,kind=f['kind'],count=f['count'],offset=offset)
            if f['kind']=='categorical':row.update(vocabulary=sorted(f['values']),width=len(f['values'])+2)
            else:
                scale=math.sqrt(f['m2']/max(f['count'],1))
                row.update(mean=f['mean'],scale=scale if f['count']>=2 and scale>=1e-6 else 1.,width=2)
            fields.append(row);offset+=row['width']
        return dict(dimension=offset,fields=fields)

def init_worker():torch.set_num_threads(1)

def inspect_batch(items,seed):
    results=[]
    for line,offset,raw in items:
        try:
            inp,out=parse_record(raw);d=validate_record(inp,out)
            family=composition_key(inp['structure']);group=hashlib.sha256(family.encode()).hexdigest()
            split=group_split(family,seed)
            glob,nodes=extract_physics(inp)
            y=d['y'][d['label_mask']]
            row=dict(line=line,offset=offset,bytes=len(raw),sha256=hashlib.sha256(raw).hexdigest(),
                group=group,composition=family,split=split,target_kind=inp['target_kind'],
                channels=len(d['context']['channels']),kpoints=len(d['k_frac']),sites=len(inp['structure']['sites']))
            results.append((row,glob,nodes,float(np.dot(y,y)),int(y.size)))
        except Exception as exc:
            raise ValueError(f'Source line {line}: {exc}') from exc
    return results

def write_json(path,obj):path.write_text(json.dumps(obj,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')

def main(argv=None):
    ap=argparse.ArgumentParser();ap.add_argument('--source',type=Path,required=True)
    ap.add_argument('--output',type=Path,required=True);ap.add_argument('--expected-sha256')
    ap.add_argument('--workers',type=int,default=6);ap.add_argument('--seed',type=int,default=20261102)
    ap.add_argument('--cutoff',type=float,default=5.);ap.add_argument('--limit',type=int)
    args=ap.parse_args(argv);root=args.output.resolve()
    if root.exists() and any(root.iterdir()):raise FileExistsError('Preparation needs a new/empty directory')
    root.mkdir(parents=True,exist_ok=True)
    source=args.source.resolve();before=source.stat();h=hashlib.sha256()
    counts=collections.Counter();kinds=collections.Counter();groups={};energy2=0.;energy_n=0
    globstats,nodestats=Stats(),Stats();started=time.monotonic();last=0
    def batches():
        offset=0;batch=[];size=0
        with source.open('rb',buffering=8*1024**2) as f:
            for line,raw in enumerate(f,1):
                if args.limit and line>args.limit:break
                h.update(raw);batch.append((line,offset,raw));size+=len(raw);offset+=len(raw)
                if size>=8*1024**2:yield batch;batch=[];size=0
            if batch:yield batch
    pending=collections.deque();iterator=iter(batches());ended=False;n=0
    with concurrent.futures.ProcessPoolExecutor(max_workers=args.workers,initializer=init_worker) as pool, \
            (root/'records.jsonl').open('w',encoding='utf-8',newline='\n') as index:
        while pending or not ended:
            while len(pending)<2*args.workers and not ended:
                try:batch=next(iterator)
                except StopIteration:ended=True;break
                pending.append(pool.submit(inspect_batch,batch,args.seed))
            if not pending:continue
            for row,glob,nodes,square,total in pending.popleft().result():
                train=row['split']=='train';globstats.update(glob,train)
                for node in nodes:nodestats.update(node,train)
                if train:energy2+=square;energy_n+=total
                if row['group'] in groups:require(groups[row['group']]==row['split'],'Composition group leakage')
                groups[row['group']]=row['split'];counts[row['split']]+=1;kinds[row['target_kind']]+=1;n+=1
                index.write(json.dumps(row,separators=(',',':'))+'\n')
            now=time.monotonic()
            if now-last>20:
                progress=dict(phase='preparing',records=n,splits=dict(counts),elapsed_seconds=round(now-started,1))
                write_json(root/'progress.json',progress);print(json.dumps(progress),flush=True);last=now
    after=source.stat();require((before.st_size,before.st_mtime_ns)==(after.st_size,after.st_mtime_ns),'Source modified')
    if args.expected_sha256 and not args.limit:require(h.hexdigest()==args.expected_sha256,'Source SHA256 mismatch')
    require(energy_n>0,'No TRAIN labels')
    schema=dict(version=3,statistics_fit='TRAIN only',field_catalog='input schema shapes/types only; all splits; no held-out values/vocabulary',
                **{'global':globstats.finalize(),'node':nodestats.finalize()})
    offsets=[f['offset'] for f in schema['global']['fields'] if f['name'] in
             ('spin.quantization_axis[0]','spin.quantization_axis[1]','spin.quantization_axis[2]')]
    schema['nosoc_axis_value_offsets']=offsets
    normalization=dict(energy_scale_ev=max(math.sqrt(energy2/energy_n),.1),fit='TRAIN valid labels only; RMS scale, no energy shift',
                       valid_training_energy_values=energy_n)
    write_json(root/'feature_schema.json',schema);write_json(root/'normalization.json',normalization)
    metadata={name:sha256_file(root/name) for name in ('records.jsonl','feature_schema.json','normalization.json')}
    fingerprint=hashlib.sha256(json.dumps(dict(source=h.hexdigest(),seed=args.seed,cutoff=args.cutoff,metadata=metadata),sort_keys=True).encode()).hexdigest()
    manifest=dict(status='complete',contract='relative-12slot-v1',source_path=str(source),source_sha256=h.hexdigest(),
        source_bytes=before.st_size,source_mtime_ns=before.st_mtime_ns,records=n,split_counts=dict(counts),target_counts=dict(kinds),
        seed=args.seed,cutoff_angstrom=args.cutoff,fingerprint=fingerprint,metadata_sha256=metadata,
        feature_dims=[schema['global']['dimension'],schema['node']['dimension']],group_count=len(groups),
        split_policy='Reduced-composition families, deterministic 96/2/2 hash intervals; no group crosses splits',
        conflicts='All distinct label versions retained; no source-conflict quarantine, averaging, or label repair',
        source_subset_limit=args.limit,excluded_records=0,elapsed_seconds=round(time.monotonic()-started,1))
    write_json(root/'manifest.json',manifest);write_json(root/'progress.json',dict(phase='complete',records=n))
    print(json.dumps({k:v for k,v in manifest.items() if k!='metadata_sha256'}),flush=True)

if __name__=='__main__':main()
