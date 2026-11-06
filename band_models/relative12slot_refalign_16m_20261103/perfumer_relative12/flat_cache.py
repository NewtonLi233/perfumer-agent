"""Lossless flat tensor cache: one mmap, fixed-width index, small per-record metadata.

The graph shards remain the authoritative cache. Conversion validates their hashes
and writes a separate completed manifest only after every record has been copied.
"""
import argparse, heapq, json, os, time
from pathlib import Path
import numpy as np
import torch
from .data import sha256_file
from .physics import require
from .prepare import write_json

FORMAT = 'relative12-flat-tensors-v1'
VERIFIED_FILES = {}


def verify_file(path, info):
    stat = path.stat()
    require(stat.st_size == info['bytes'], 'Flat cache file size changed')
    identity = (str(path), stat.st_size, stat.st_mtime_ns, info['sha256'])
    if identity not in VERIFIED_FILES:
        require(sha256_file(path) == info['sha256'], 'Flat cache checksum mismatch')
        VERIFIED_FILES[identity] = True
    return (stat.st_size, stat.st_mtime_ns)


class FlatTensorCache:
    """Read-only on disk; copy-on-write views allow normal PyTorch tensor wrapping."""
    def __init__(self, prepared, expected_fingerprint, expected_records):
        self.root = Path(prepared) / 'flat_cache'
        self.manifest = json.loads((Path(prepared) / 'flat_cache_manifest.json').read_text('utf-8'))
        m = self.manifest
        require(m['status'] == 'complete' and m['format'] == FORMAT, 'Incomplete/wrong flat cache')
        require(m['fingerprint'] == expected_fingerprint and m['records'] == expected_records,
                'Flat cache data binding mismatch')
        require(sha256_file(Path(prepared)/'cache_manifest.json') == m['graph_manifest_sha256'],
                'Flat cache graph-manifest binding mismatch')
        self.validated_stats = {}
        for name, info in m['files'].items():
            require(Path(name).name == name, 'Unsafe flat cache filename')
            self.validated_stats[name] = verify_file(self.root / name, info)
        self._pid = None
        self._data = self._index = self._meta = None

    def __getstate__(self):
        result = dict(self.__dict__)
        result.update(_pid=None, _data=None, _index=None, _meta=None)
        return result

    def _open(self):
        if self._pid == os.getpid():
            return
        for name, identity in self.validated_stats.items():
            stat = (self.root / name).stat()
            require((stat.st_size, stat.st_mtime_ns) == identity, 'Flat cache changed after validation')
        self._data = np.memmap(self.root / 'tensors.bin', dtype=np.uint8, mode='c')
        self._meta = np.memmap(self.root / 'metadata.bin', dtype=np.uint8, mode='r')
        self._index = np.load(self.root / 'index.npy', mmap_mode='r', allow_pickle=False)
        self._pid = os.getpid()

    def __getitem__(self, line_index):
        self._open()
        entry = self._index[line_index]
        meta_offset, meta_size = map(int, entry[-1, :2])
        sample = json.loads(self._meta[meta_offset:meta_offset + meta_size].tobytes())
        for i, spec in enumerate(self.manifest['tensors']):
            shape = tuple(int(x) for x in entry[i, 1:1 + spec['ndim']])
            array = np.ndarray(shape, dtype=np.dtype(spec['dtype']), buffer=self._data,
                               offset=int(entry[i, 0]), order='C')
            sample[spec['key']] = torch.from_numpy(array)
        return sample


def build_flat_cache(prepared, progress_every=20):
    root = Path(prepared).resolve()
    binding = json.loads((root / 'manifest.json').read_text('utf-8'))
    graph_path = root / 'cache_manifest.json'
    graph = json.loads(graph_path.read_text('utf-8'))
    require(binding['status'] == graph['status'] == 'complete', 'Graph cache incomplete')
    require(binding['fingerprint'] == graph['fingerprint'], 'Graph cache fingerprint mismatch')
    require(binding['records'] == graph['records'], 'Graph cache record count mismatch')
    if (root / 'flat_cache_manifest.json').exists():
        raise FileExistsError('Flat cache already complete')
    destination = root / 'flat_cache'
    destination.mkdir(exist_ok=False)
    started = last_progress = time.monotonic()
    tensors = index = None
    count = data_offset = meta_offset = 0
    maximum = dict(edges=dict(value=-1), sites=dict(value=-1), queries=dict(value=-1))
    train_maximum = dict(edges=dict(value=-1), sites=dict(value=-1), queries=dict(value=-1))
    top_train_edges = []
    with (destination / 'tensors.bin').open('wb', buffering=8*1024**2) as data_file, \
         (destination / 'metadata.bin').open('wb', buffering=1024**2) as meta_file, \
         (root/'records.jsonl').open(encoding='utf-8') as records_file:
        for shard_number, info in enumerate(graph['shards']):
            path = root / 'cache' / info['file']
            require(Path(info['file']).name == info['file'], 'Unsafe shard filename')
            require(path.stat().st_size == info['bytes'] and sha256_file(path) == info['sha256'],
                    'Graph shard checksum mismatch')
            shard = torch.load(path, weights_only=True, mmap=True)
            require(shard['fingerprint'] == binding['fingerprint'], 'Graph shard binding mismatch')
            for sample in shard['samples']:
                require(sample['source_line'] == count+1, 'Graph source line order mismatch')
                row=json.loads(next(records_file))
                require(row['line']==sample['source_line'] and row['group']==sample['group'],
                        'Graph record metadata binding mismatch')
                actual = [dict(key=k, dtype=v.numpy().dtype.str, ndim=v.ndim)
                          for k, v in sample.items() if torch.is_tensor(v)]
                if tensors is None:
                    tensors = actual
                    width = max(2, 1 + max(t['ndim'] for t in tensors))
                    index = np.lib.format.open_memmap(destination / 'index.npy', mode='w+',
                        dtype=np.int64, shape=(binding['records'], len(tensors)+1, width))
                    index[:] = 0
                require(actual == tensors, 'Inconsistent tensor keys/dtypes/ranks')
                for i, spec in enumerate(tensors):
                    array = sample[spec['key']].contiguous().numpy()
                    padding = (-data_offset) % 64
                    if padding:
                        data_file.write(b'\0' * padding); data_offset += padding
                    index[count, i, 0] = data_offset
                    index[count, i, 1:1+array.ndim] = array.shape
                    payload = array.tobytes(order='C')
                    data_file.write(payload); data_offset += len(payload)
                metadata = {k:v for k,v in sample.items() if not torch.is_tensor(v)}
                payload = json.dumps(metadata, separators=(',', ':'), ensure_ascii=False).encode('utf-8')
                meta_file.write(payload)
                index[count, -1, :2] = (meta_offset, len(payload)); meta_offset += len(payload)
                record_stats=dict(source_line=sample['source_line'], split=row['split'],
                    edges=sample['edge_index'].shape[1], sites=len(sample['z']),
                    queries=len(sample['channels'])*len(sample['k_frac']),
                    channels=len(sample['channels']), kpoints=len(sample['k_frac']),
                    target_kind=sample['target_kind'])
                for key in ('edges','sites','queries'):
                    value=record_stats[key]
                    if value > maximum[key]['value']:
                        maximum[key] = dict(value=value, **record_stats)
                    if row['split']=='train' and value > train_maximum[key]['value']:
                        train_maximum[key] = dict(value=value, **record_stats)
                if row['split']=='train':
                    heapq.heappush(top_train_edges,(record_stats['edges'],sample['source_line'],record_stats))
                    if len(top_train_edges)>8:heapq.heappop(top_train_edges)
                count += 1
            if time.monotonic() - last_progress >= progress_every:
                progress = dict(phase='flattening_graph_cache', records=count, total=binding['records'],
                                shards=shard_number+1, elapsed_seconds=round(time.monotonic()-started,1))
                write_json(root / 'flat_cache_progress.json', progress)
                print(json.dumps(progress), flush=True); last_progress = time.monotonic()
        require(count == binding['records'], 'Flat cache record count mismatch')
    index.flush(); del index
    files = {name:dict(bytes=(destination/name).stat().st_size, sha256=sha256_file(destination/name))
             for name in ('tensors.bin', 'metadata.bin', 'index.npy')}
    result = dict(status='complete', format=FORMAT, fingerprint=binding['fingerprint'], records=count,
                  graph_manifest_sha256=sha256_file(graph_path), tensors=tensors, files=files,
                  maximum=maximum, train_maximum=train_maximum,
                  top_train_edges=[item[2] for item in sorted(top_train_edges,reverse=True)],
                  elapsed_seconds=round(time.monotonic()-started,1),
                  representation='Exact contiguous tensor bytes; all fields and source order retained')
    write_json(root / 'flat_cache_manifest.json', result)
    print(json.dumps({k:v for k,v in result.items() if k not in ('tensors','files')}), flush=True)
    return result


def main():
    ap=argparse.ArgumentParser();ap.add_argument('--prepared', type=Path, required=True)
    args=ap.parse_args();build_flat_cache(args.prepared)


if __name__ == '__main__':main()
