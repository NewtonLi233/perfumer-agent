"""Flat tensor mmap, bounded graph shards, or raw JSONL; full materials retained."""
from collections import OrderedDict
import hashlib,json,os
from pathlib import Path
import numpy as np
import torch
from .contract import validate_input,validate_record,parse_record,SPECTRAL_CONTRACT
from .physics import extract_physics,encode_features,CRYSTAL_CODES,require

MODEL_KEYS=('z','node_physics','physics','crystal_system','edge_index','edge_shifts','edge_vec','edge_dist',
    'channels','q_spin','lattice','reciprocal','frac','pbc','k_frac','k_cart','k_edges','path_break_before',
    'reference_request','task_request','anchor_k_frac','spectral_contract',
    'input_k_mask','input_channel_mask','input_valid_mask','reference_k_frac')

def safe_model_input(sample):
    """Adapt one complete declared material path to input-only model fields.

    The complete path becomes the explicit energy-reference set. To query a
    subset, adapt the complete material first, then replace k_frac while keeping
    reference_k_frac unchanged. No target value or label mask enters the model.
    """
    result = {key:sample[key] for key in MODEL_KEYS if key in sample}
    if 'reference_k_frac' not in result:
        result['reference_k_frac'] = sample['k_frac']
    return result

def move_sample(sample,device):
    return {k:v.to(device,non_blocking=True) if isinstance(v,torch.Tensor) else v for k,v in sample.items()}

def collate_materials(samples):return samples

def sha256_file(path):
    h=hashlib.sha256()
    with Path(path).open('rb') as f:
        while block:=f.read(8*1024**2):h.update(block)
    return h.hexdigest()

def encode_input(inp,schema,cutoff=5.,validated=None):
    from ase import Atoms
    from ase.data import atomic_numbers
    from ase.neighborlist import neighbor_list
    d=validated if validated is not None else validate_input(inp)
    sites=inp['structure']['sites'];ctx=d['context']
    z=np.zeros((len(sites),119),dtype=np.float32)
    for i,site in enumerate(sites):
        for species in site['species']:
            require(species['element'] in atomic_numbers,'Unknown element')
            require(type(species['occu']) in (int,float) and species['occu']>0,'Invalid site occupancy')
            z[i,atomic_numbers[species['element']]]+=species['occu']
    atoms=Atoms(numbers=z.argmax(-1),scaled_positions=d['frac'],cell=d['lattice'],pbc=d['pbc'])
    i,j,shifts,vectors,distances=neighbor_list('ijSDd',atoms,cutoff,self_interaction=False)
    glob,nodes=extract_physics(inp)
    crystal=inp['structure']['crystal_system']
    code=CRYSTAL_CODES.get(crystal.get('category'),0)
    if not code and crystal.get('code') is not None:code=crystal['code']+1
    task=0 if inp['target_kind']=='metal_fermi_window' else 1
    sample=dict(z=torch.from_numpy(z),node_physics=torch.from_numpy(np.stack([encode_features(n,schema['node']) for n in nodes])),
        physics=torch.from_numpy(encode_features(glob,schema['global'])),crystal_system=torch.tensor(code),
        edge_index=torch.from_numpy(np.stack((i,j))).long(),edge_shifts=torch.from_numpy(shifts).long(),
        edge_vec=torch.as_tensor(vectors,dtype=torch.float32),edge_dist=torch.as_tensor(distances,dtype=torch.float32),
        channels=torch.tensor(ctx['channels'],dtype=torch.long),q_spin=torch.tensor(ctx['q_spin'],dtype=torch.float32),
        reference_request=task,task_request=task,spectral_contract=dict(SPECTRAL_CONTRACT),
        pbc=torch.from_numpy(d['pbc']),path_break_before=torch.from_numpy(d['path_break_before']),
        k_edges=torch.from_numpy(d['k_edges']).long(),input_k_mask=torch.ones(len(d['k_frac']),dtype=torch.bool),
        input_channel_mask=torch.ones(len(ctx['channels']),dtype=torch.bool),
        input_valid_mask=torch.ones((len(ctx['channels']),len(d['k_frac'])),dtype=torch.bool))
    for key in ('lattice','reciprocal','frac','k_frac','k_cart','anchor_k_frac'):
        sample[key]=torch.as_tensor(d[key],dtype=torch.float32)
    return sample

def make_sample(inp,out,schema,cutoff=5.):
    d=validate_record(inp,out)
    sample=encode_input(inp,schema,cutoff,validated=d)
    sample.update(y=torch.tensor(d['y'],dtype=torch.float32),label_mask=torch.tensor(d['label_mask']),
                  channel_ids=list(out['channel_ids']),target_kind=inp['target_kind'])
    return sample

class RelativeDataset(torch.utils.data.Dataset):
    def __init__(self,prepared_dir,split='train',cache_shards=16):
        self.root=Path(prepared_dir).resolve()
        self.manifest=json.loads((self.root/'manifest.json').read_text('utf-8'))
        require(self.manifest.get('status')=='complete' and self.manifest.get('contract')=='relative-12slot-v1','Preparation incomplete/wrong contract')
        require(split in ('all','train','val','test'),'Unknown split')
        self.split=split
        self.schema=json.loads((self.root/'feature_schema.json').read_text('utf-8'))
        for name,expected in self.manifest['metadata_sha256'].items():
            require(Path(name).name==name and sha256_file(self.root/name)==expected,'Prepared metadata checksum mismatch')
        self.source=Path(self.manifest['source_path'])
        stat=self.source.stat()
        require((stat.st_size,stat.st_mtime_ns)==(self.manifest['source_bytes'],self.manifest['source_mtime_ns']),'Source changed since preparation')
        with (self.root/'records.jsonl').open(encoding='utf-8') as f:
            self.rows=[d for line in f if (d:=json.loads(line))['split']==split or split=='all']
        require(len(self.rows)==(self.manifest['records'] if split=='all' else self.manifest['split_counts'][split]),'Split count mismatch')
        self._cache=OrderedDict();self._verified=set();self._source_handle=None;self._pid=os.getpid()
        self.cache_shards=max(1,int(cache_shards));self.graph_cache=None
        if (self.root/'cache_manifest.json').exists():
            candidate=json.loads((self.root/'cache_manifest.json').read_text('utf-8'))
            require(candidate['status']=='complete' and candidate['fingerprint']==self.manifest['fingerprint'],'Stale graph cache')
            self.graph_cache=candidate
        self.flat_cache=None
        if (self.root/'flat_cache_manifest.json').exists():
            from .flat_cache import FlatTensorCache
            self.flat_cache=FlatTensorCache(self.root,self.manifest['fingerprint'],self.manifest['records'])

    def __len__(self):return len(self.rows)

    def __getstate__(self):
        state=dict(self.__dict__);state.update(_cache=OrderedDict(),_source_handle=None,_verified=set(),_pid=None)
        return state

    def __getitem__(self,index):
        if self._pid!=os.getpid():
            self._pid=os.getpid();self._cache=OrderedDict();self._source_handle=None;self._verified=set()
        row=self.rows[index]
        if self.flat_cache is not None:
            sample=self.flat_cache[row['line']-1]
            require(sample['source_line']==row['line'] and sample['group']==row['group'],'Flat cache source mismatch')
            return sample
        if self.graph_cache:
            shard_index=(row['line']-1)//self.graph_cache['shard_records']
            local=(row['line']-1)%self.graph_cache['shard_records']
            shard=self._cache.pop(shard_index,None)
            if shard is None:
                info=self.graph_cache['shards'][shard_index]
                require(Path(info['file']).name==info['file'],'Unsafe graph cache filename')
                path=self.root/'cache'/info['file']
                require(path.stat().st_size==info['bytes'],'Graph shard size changed')
                if shard_index not in self._verified:
                    require(sha256_file(path)==info['sha256'],'Graph shard checksum mismatch')
                    self._verified.add(shard_index)
                shard=torch.load(path,weights_only=True,mmap=True)
                require(shard['fingerprint']==self.manifest['fingerprint'],'Graph shard binding mismatch')
            self._cache[shard_index]=shard
            while len(self._cache)>self.cache_shards:self._cache.popitem(last=False)
            sample=shard['samples'][local]
            require(sample['source_line']==row['line'],'Graph source line mismatch')
            return sample
        if self._source_handle is None:self._source_handle=self.source.open('rb')
        self._source_handle.seek(row['offset']);raw=self._source_handle.read(row['bytes'])
        require(hashlib.sha256(raw).hexdigest()==row['sha256'],'Source row checksum mismatch')
        sample=make_sample(*parse_record(raw),self.schema,self.manifest['cutoff_angstrom'])
        sample['source_line']=row['line'];sample['group']=row['group']
        return sample
