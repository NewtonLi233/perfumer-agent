"""Immutable delivered-data adapter for the fresh curated periodic 9M run."""
from __future__ import annotations
from collections import OrderedDict
import json
import os
from pathlib import Path
import torch
from curated_cache import EXP, read_json, sha256_file, unpack_sample

ROOT = EXP.parents[1]
AUDIT = EXP / 'audit'
DATA_FINGERPRINT_FILES = ('data_manifest.json', 'feature_schema.json', 'normalization.json', 'records.jsonl', 'cache_manifest.json')
REFERENCE_REQUESTS = {'fermi_zero': 0, 'shared_vbm_zero': 1}


def _verified_portable_binding(prepared_dir, manifest):
    """Explicit export-only policy; never fall back to the original machine.

    The immutable delivery manifest remains byte-for-byte unchanged. Its
    original source path is provenance, while the package contract pins every
    metadata file and shard. Raw-source availability is not an integrity test
    for a cache-only export.
    """
    contract_path = Path(__file__).resolve().parent / 'portable_data_contract.json'
    if not contract_path.is_file():
        raise RuntimeError('Missing portable_data_contract.json; source verification cannot be silently skipped')
    binding = read_json(contract_path)
    if binding.get('version') != 1 or binding.get('mode') != 'verified_prepared_only':
        raise RuntimeError('Unsupported or non-explicit portable data policy')
    if sha256_file(prepared_dir / 'manifest.json') != binding.get('manifest_sha256'):
        raise RuntimeError('Portable manifest differs from the pinned original manifest')
    if (manifest.get('fingerprint') != binding.get('cache_fingerprint')
            or manifest.get('contract_version') != binding.get('task')
            or manifest.get('split_counts') != binding.get('split_counts')
            or manifest.get('records') != binding.get('records')
            or manifest.get('shards') != binding.get('shards')):
        raise RuntimeError('Portable task, split or cache inventory changed')
    provenance = binding.get('original_source_provenance', {})
    for name in ('source_path', 'source_sha256', 'source_bytes', 'source_mtime_ns'):
        if manifest.get(name) != provenance.get(name):
            raise RuntimeError('Original source provenance changed: ' + name)
    metadata = binding.get('metadata_files', {})
    if 'manifest.json' not in metadata or not set(manifest['file_sha256']).issubset(metadata):
        raise RuntimeError('Incomplete portable metadata inventory')
    for name, expected in metadata.items():
        if not isinstance(name, str) or Path(name).name != name or '/' in name or '\\' in name:
            raise RuntimeError('Unsafe portable metadata path')
        path = prepared_dir / name
        if (not path.resolve().is_relative_to(prepared_dir)
                or path.stat().st_size != expected['size_bytes']
                or sha256_file(path) != expected['sha256']):
            raise RuntimeError('Portable metadata checksum/size mismatch: ' + name)
    for meta in binding['shards']:
        name = meta['file']
        if not isinstance(name, str) or Path(name).name != name or '/' in name or '\\' in name:
            raise RuntimeError('Unsafe portable cache path')
        path = prepared_dir / 'cache' / name
        if not path.resolve().is_relative_to(prepared_dir) or path.stat().st_size != meta['size_bytes']:
            raise RuntimeError('Missing or changed portable shard: ' + name)
    return dict(mode='verified_prepared_only', contract_sha256=sha256_file(contract_path),
                manifest_sha256=binding['manifest_sha256'], original_source_provenance=provenance)


class PeriodicDataset:
    def __init__(self, split='train', split_policy='curated_material_components', cache_shards=4):
        if split_policy != 'curated_material_components':
            raise ValueError('New delivery uses its audited material-component split')
        if split not in ('all', 'train', 'val', 'test'):
            raise ValueError(f'Unsupported split {split}')
        self.split = split
        self.audit = read_json(AUDIT / 'data_manifest.json')
        self.manifest = read_json(AUDIT / 'cache_manifest.json')
        if self.audit['status'] != 'complete' or self.manifest['status'] != 'complete':
            raise RuntimeError('Full new-source graph build has not completed')
        if self.audit['cache_fingerprint'] != self.manifest['fingerprint']:
            raise RuntimeError('Manifest/cache fingerprint mismatch')
        if sha256_file(AUDIT / 'records.jsonl') != self.manifest['records_sha256']:
            raise RuntimeError('Record manifest checksum mismatch')
        if sha256_file(AUDIT / 'feature_schema.json') != self.audit['schema_sha256']:
            raise RuntimeError('Frozen feature schema checksum mismatch')
        source_stat = Path(self.audit['source_path']).stat()
        if (source_stat.st_size, source_stat.st_mtime_ns) != (self.audit['source_bytes'], self.audit['source_mtime_ns']):
            raise RuntimeError('Source changed since full SHA verification')
        self.schema = read_json(AUDIT / 'feature_schema.json')
        self.normalization = read_json(AUDIT / 'normalization.json')
        if self.normalization['source_sha256'] != self.audit['source_sha256']:
            raise RuntimeError('Normalization belongs to another dataset')
        self.feature_dims = (self.schema['global']['dimension'], self.schema['node']['dimension'])
        self.cache_fingerprint = self.manifest['fingerprint']
        self.cache_dir = Path(self.manifest['cache_dir'])
        self.cache_shards = max(0, int(cache_shards))
        self._cache = OrderedDict()
        self._pid = os.getpid()
        with (AUDIT / 'records.jsonl').open(encoding='utf-8') as stream:
            self.records = [row for line in stream if (row := json.loads(line))['split'] == split or split == 'all']
        expected = self.audit['records'] if split == 'all' else self.audit['split_counts'][split]
        if len(self.records) != expected:
            raise RuntimeError('Split record count mismatch')
        seen = set()
        self.pretraining_indices = []
        if split == 'train':
            for index, row in enumerate(self.records):
                if row['structure_hash'] not in seen:
                    seen.add(row['structure_hash'])
                    self.pretraining_indices.append(index)

    def __len__(self):
        return len(self.records)

    def __getstate__(self):
        state = dict(self.__dict__)
        state['_cache'] = OrderedDict()
        state['_pid'] = None
        return state

    def __getitem__(self, index):
        if self._pid != os.getpid():
            self._cache = OrderedDict()
            self._pid = os.getpid()
        row = self.records[index]
        shard_index = row['_cache_shard']
        shard = self._cache.pop(shard_index, None)
        if shard is None:
            meta = self.manifest['shards'][shard_index]
            if Path(meta['file']).name != meta['file']:
                raise RuntimeError('Unsafe shard path')
            path = self.cache_dir / meta['file']
            if path.stat().st_size != meta['size_bytes']:
                raise RuntimeError('Cache shard size changed')
            shard = torch.load(path, weights_only=True, mmap=True)
            if shard['fingerprint'] != self.cache_fingerprint:
                raise RuntimeError('Cache shard belongs to another dataset/schema')
        self._cache[shard_index] = shard
        if self.cache_shards:
            while len(self._cache) > self.cache_shards:
                self._cache.popitem(last=False)
        sample = unpack_sample(shard, row['_cache_local_index'])
        if sample['record_number'] != row['record_number']:
            raise RuntimeError('Packed sample/manifest record binding mismatch')
        return sample


def safe_model_input(sample):
    """Explicit forward allowlist: labels and DFT-derived metallicity never enter."""
    keys = ('z', 'node_physics', 'edge_index', 'edge_vec', 'edge_dist', 'edge_shifts', 'frac', 'pbc', 'physics', 'crystal_system',
        'lattice', 'reciprocal', 'k_frac', 'k_cart', 'k_edges', 'path_break_before', 'channels', 'q_spin',
        'input_k_mask', 'input_channel_mask', 'input_valid_mask', 'reference_request')
    keys += ('requested_band_indices', 'spectral_contract')
    result = {key: sample[key] for key in keys if key in sample}
    result['metadata'] = {key: sample.get('metadata', {})[key] for key in ('section_starts', 'section_ends', 'section_ids') if key in sample.get('metadata', {})}
    return result


class FixedBandDataset:
    """Only audited new fixed-rank data; old curated manifests cannot be loaded."""
    def __init__(self, prepared_dir, split='train', cache_shards=4):
        from fixed_band_contract import CONTRACT_VERSION, FIXED_BAND_CONTRACT
        self.prepared_dir = Path(prepared_dir).resolve()
        self.manifest = read_json(self.prepared_dir / 'manifest.json')
        if self.manifest.get('status') != 'complete' or self.manifest.get('contract_version') != CONTRACT_VERSION:
            raise RuntimeError('Fixed-band preparation is incomplete or belongs to a different task')
        if split not in ('all', 'train', 'val', 'test'):
            raise ValueError('Unknown split')
        self.split = split
        self.schema = read_json(self.prepared_dir / 'feature_schema.json')
        self.normalization = read_json(self.prepared_dir / 'normalization.json')
        for name, expected in self.manifest['file_sha256'].items():
            if Path(name).name != name or sha256_file(self.prepared_dir / name) != expected:
                raise RuntimeError('Prepared metadata checksum mismatch')
        self.feature_dims = (self.schema['global']['dimension'], self.schema['node']['dimension'])
        self.cache_fingerprint = self.manifest['fingerprint']
        self.audit = self.manifest
        self.portable_data_binding = _verified_portable_binding(self.prepared_dir, self.manifest)
        with (self.prepared_dir / 'records.jsonl').open(encoding='utf-8') as handle:
            self.records = [r for line in handle if (r := json.loads(line))['split'] == split or split == 'all']
        expected = self.manifest['records'] if split == 'all' else self.manifest['split_counts'].get(split, 0)
        if len(self.records) != expected:
            raise RuntimeError('Prepared split record count mismatch')
        self.cache_shards, self._cache, self._verified = max(1, int(cache_shards)), OrderedDict(), set()
        self._pid = os.getpid()
        self.pretraining_indices = []
        seen = set()
        if split == 'train':
            for index, row in enumerate(self.records):
                if row['structure_hash'] not in seen:
                    self.pretraining_indices.append(index)
                    seen.add(row['structure_hash'])
        self._contract = FIXED_BAND_CONTRACT

    def __len__(self):
        return len(self.records)

    def __getitem__(self, index):
        if self._pid != os.getpid():
            self._pid, self._cache, self._verified = os.getpid(), OrderedDict(), set()
        row = self.records[index]
        shard_id = row['_cache_shard']
        shard = self._cache.pop(shard_id, None)
        if shard is None:
            meta = self.manifest['shards'][shard_id]
            if Path(meta['file']).name != meta['file']:
                raise RuntimeError('Unsafe cache path')
            path = self.prepared_dir / 'cache' / meta['file']
            if path.stat().st_size != meta['size_bytes']:
                raise RuntimeError('Fixed-band cache size changed')
            if shard_id not in self._verified:
                if sha256_file(path) != meta['sha256']:
                    raise RuntimeError('Fixed-band cache checksum mismatch')
                self._verified.add(shard_id)
            shard = torch.load(path, map_location='cpu', weights_only=True, mmap=True)
            if shard['fingerprint'] != self.cache_fingerprint:
                raise RuntimeError('Cache belongs to a different fixed-band dataset')
        self._cache[shard_id] = shard
        while len(self._cache) > self.cache_shards:
            self._cache.popitem(last=False)
        sample = unpack_sample(shard, row['_cache_local_index'])
        if sample['record_number'] != row['record_number'] or sample.get('spectral_contract') != self._contract:
            raise RuntimeError('Fixed-band cache row/contract mismatch')
        return sample
