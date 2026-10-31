"""New-source-only graph cache with exact source/split bindings and v2 physics."""
from __future__ import annotations
from collections import Counter
from fractions import Fraction
from functools import reduce
import hashlib
import json
import math
import os
from pathlib import Path
import sys
import time
import numpy as np
import torch

EXP = Path(__file__).resolve().parent
if str(EXP / 'vendor') not in sys.path:
    sys.path.insert(0, str(EXP / 'vendor'))
from bandgnn.cache import _pack_samples, _unpack_sample
from bandgnn.data import double_parse, make_sample, material_group_hash
from schema_v2 import validate_input_types

CACHE_VERSION = 'curated_periodic_v1'
REFERENCE_REQUESTS = {'fermi_zero': 0, 'shared_vbm_zero': 1}
_WORKER = {}


def read_json(path):
    return json.loads(Path(path).read_text(encoding='utf-8'))


def sha256_file(path):
    digest = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(8 * 1024**2), b''):
            digest.update(block)
    return digest.hexdigest()


def atomic_json(path, data):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + f'.tmp.{os.getpid()}')
    with temporary.open('w', encoding='utf-8', newline='\n') as stream:
        json.dump(data, stream, ensure_ascii=False, separators=(',', ':'))
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, path)


def composition_key(structure):
    counts = {}
    for site in structure['sites']:
        for species in site['species']:
            symbol = species['element']
            counts[symbol] = counts.get(symbol, Fraction()) + Fraction(str(species['occu'])).limit_denominator(1000000)
    denominator = math.lcm(*(count.denominator for count in counts.values()))
    integers = {key: int(count * denominator) for key, count in counts.items()}
    divisor = reduce(math.gcd, integers.values())
    return '|'.join(f'{key}:{integers[key] // divisor}' for key in sorted(integers))


def pack_samples(samples, fingerprint):
    packed = _pack_samples(samples, fingerprint)
    packed['curated_cache_version'] = CACHE_VERSION
    tensors = packed['tensors']
    for name in ('frac', 'edge_shifts'):
        tensors[name] = torch.cat([sample[name] for sample in samples])
    for name in ('pbc', 'q_spin', 'reference_request'):
        tensors[name] = torch.stack([sample[name] for sample in samples])
    fixed = ['requested_band_indices' in sample for sample in samples]
    if any(fixed):
        if not all(fixed):
            raise ValueError('Cannot mix fixed-rank and legacy samples in one cache shard')
        tensors['requested_band_indices'] = torch.cat([sample['requested_band_indices'] for sample in samples])
        for row, sample in zip(packed['rows'], samples):
            row['spectral_contract'] = sample['spectral_contract']
            row['evaluation'] = sample.get('evaluation', {})
            row['is_metal'] = sample.get('is_metal')
    return packed


def unpack_sample(shard, index):
    if shard.get('curated_cache_version') != CACHE_VERSION:
        raise RuntimeError('Refusing incompatible or historical cache')
    sample = _unpack_sample(shard, index)
    row = shard['rows'][index]
    for name, axis in (('frac', 'node'), ('edge_shifts', 'edge')):
        start = row['offsets'][axis]
        sample[name] = shard['tensors'][name][start:start + row['counts'][axis]]
    for name in ('pbc', 'q_spin', 'reference_request'):
        sample[name] = shard['tensors'][name][index]
    nk, ns = row['counts']['k'], row['counts']['channel']
    sample['input_k_mask'] = torch.ones(nk, dtype=torch.bool)
    sample['input_channel_mask'] = torch.ones(ns, dtype=torch.bool)
    sample['input_valid_mask'] = torch.ones((ns, nk), dtype=torch.bool)
    sample['metadata'] = dict(sample['metadata'])
    if 'spectral_contract' in row:
        start = row['offsets']['channel']
        sample['requested_band_indices'] = shard['tensors']['requested_band_indices'][start:start+ns]
        sample['spectral_contract'] = dict(row['spectral_contract'])
        sample['evaluation'] = dict(row.get('evaluation', {}))
    return sample


def init_worker(source, cache_dir, schema, cutoff, fingerprint):
    torch.set_num_threads(1)
    torch.set_num_interop_threads(1)
    _WORKER.update(source=source, cache_dir=cache_dir, schema=schema, cutoff=cutoff, fingerprint=fingerprint)


def build_shard(job):
    shard_index, bindings = job
    settings = _WORKER
    started = time.time()
    samples, rows = [], []
    energy_sum_squares, energy_count = 0., 0
    counters = {key: Counter() for key in ('split', 'reference', 'spin_soc', 'structure_pbc', 'physical_dimensionality', 'initial_configuration')}
    maxima = dict(atoms=0, edges=0, queries=0, reciprocal_identity_error=0., cartesian_k_error=0.)
    with Path(settings['source']).open('rb') as stream:
        for binding in bindings:
            stream.seek(binding['byte_offset'])
            raw = stream.read(binding['byte_length'])
            if hashlib.sha256(raw).hexdigest() != binding['raw_sha256']:
                raise RuntimeError(f'Worker source changed at exported line {binding["exported_line"]}')
            outer, inp, out = double_parse(raw)
            global_leaves, _ = validate_input_types(inp, settings['schema'])
            sample = make_sample(inp, out, settings['schema'], settings['cutoff'])
            record_number = binding['exported_line']
            sample['record_number'] = record_number
            structure = inp['structure']
            sample['frac'] = torch.tensor([site['abc'] for site in structure['sites']], dtype=torch.float32)
            sample['pbc'] = torch.tensor(structure['lattice']['pbc'], dtype=torch.bool)
            i, j = sample['edge_index']
            frac, lattice = sample['frac'].double(), sample['lattice'].double()
            shifts = (sample['edge_vec'].double() @ torch.linalg.inv(lattice) - (frac[j] - frac[i])).round().long()
            reconstructed = (frac[j] - frac[i] + shifts) @ lattice
            if not torch.allclose(reconstructed, sample['edge_vec'].double(), atol=2e-4, rtol=2e-5):
                raise RuntimeError(f'Periodic displacement mismatch at record {record_number}')
            if (shifts[:, ~sample['pbc']] != 0).any():
                raise RuntimeError(f'Image shift on nonperiodic axis at record {record_number}')
            sample['edge_shifts'] = shifts
            reference = inp['band_request']['energy_reference']
            sample['reference_request'] = torch.tensor(REFERENCE_REQUESTS[reference], dtype=torch.long)
            structure_hash = material_group_hash(structure)
            composition = composition_key(structure)
            split = binding['split'].lower()
            sample['metadata'].update(split=split, material_group=binding['group'], structure_hash=structure_hash,
                strict_composition=composition, reference_request=reference, basis_transform=[[1,0,0],[0,1,0],[0,0,1]])
            metadata = sample['metadata']
            row = dict(binding)
            row.update(record_number=record_number, split=split, material_group=binding['group'], structure_hash=structure_hash,
                strict_composition=composition, source_input_sha256=hashlib.sha256(outer['input'].encode()).hexdigest(),
                reference_request=reference, spin_mode=metadata['spin_mode'], soc_value=metadata['soc_value'], soc_known=metadata['soc_known'],
                pbc=structure['lattice']['pbc'], atom_count=len(structure['sites']), kpoint_count=sample['k_frac'].shape[0],
                channel_count=sample['channels'].numel(), edge_count=sample['edge_dist'].numel(),
                _cache_shard=shard_index, _cache_local_index=len(samples))
            if split == 'train':
                energy = sample['y'][sample['label_mask']].double()
                energy_sum_squares += energy.square().sum().item()
                energy_count += energy.numel()
            counters['split'][split] += 1
            counters['reference'][reference] += 1
            counters['spin_soc'][f'{metadata["spin_mode"]}|soc={metadata["soc_value"]}'] += 1
            counters['structure_pbc'][','.join(str(int(value)) for value in structure['lattice']['pbc'])] += 1
            for key in ('physical_dimensionality', 'initial_configuration'):
                field = key if key == 'physical_dimensionality' else 'spin.initial_configuration'
                value, known = global_leaves.get(field, (None, False))
                counters[key][str(value) if known else 'unknown'] += 1
            maxima['atoms'] = max(maxima['atoms'], row['atom_count'])
            maxima['edges'] = max(maxima['edges'], row['edge_count'])
            maxima['queries'] = max(maxima['queries'], row['kpoint_count'])
            # Raw double-precision geometry is already strictly validated by make_sample.
            maxima['reciprocal_identity_error'] = max(maxima['reciprocal_identity_error'],
                float((sample['lattice'].double() @ sample['reciprocal'].double().T - torch.eye(3) * (2 * math.pi)).abs().max()))
            maxima['cartesian_k_error'] = max(maxima['cartesian_k_error'],
                float((sample['k_frac'].double() @ sample['reciprocal'].double() - sample['k_cart'].double()).abs().max()))
            rows.append(row)
            samples.append(sample)
    path = Path(settings['cache_dir']) / f'shard_{shard_index:05d}.pt'
    temporary = path.with_suffix(f'.tmp.{os.getpid()}')
    with temporary.open('wb') as stream:
        torch.save(pack_samples(samples, settings['fingerprint']), stream)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, path)
    rows_path = path.with_suffix('.records.jsonl')
    with rows_path.open('w', encoding='utf-8', newline='\n') as stream:
        for row in rows:
            stream.write(json.dumps(row, ensure_ascii=False, separators=(',', ':')) + '\n')
    meta = dict(shard_index=shard_index, file=path.name, records_file=rows_path.name, fingerprint=settings['fingerprint'],
        records=len(rows), first_record_number=rows[0]['record_number'], last_record_number=rows[-1]['record_number'],
        size_bytes=path.stat().st_size, sha256=sha256_file(path), records_sha256=sha256_file(rows_path),
        train_energy_sum_squares=energy_sum_squares, train_energy_count=energy_count,
        counters={key: dict(value) for key, value in counters.items()}, maxima=maxima, elapsed_seconds=time.time()-started)
    atomic_json(path.with_suffix('.meta.json'), meta)
    return meta
