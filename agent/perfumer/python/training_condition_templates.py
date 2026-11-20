"""Input-only target conditions compatible with the immutable training encoder.

These describe the ML request, never the settings or electrons of a QE run.
No structures, paths, output spectra, free-text metadata or file names survive.
"""
from functools import lru_cache
import hashlib
import importlib.util
import json
import math
from pathlib import Path
import zlib

PROJECTION_VERSION = 'frozen-training-conditions-v1'
MAX_PAYLOAD_BYTES = 4 * 1024 * 1024
ROOT = Path(__file__).resolve().parents[3]
SCHEMA_SHA256 = '055b8872b04fbfccb43801919486324e7f530f35592556de5ca40c17d1876b77'
DATA_SHA256 = '6cb2f346233b3e82b614d7102c216e86606ee504b0af35781febd1f4b3eae28e'


def canonical_bytes(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False, allow_nan=False).encode('utf-8')


@lru_cache(maxsize=1)
def _frozen():
    schema_path = ROOT / 'band_package/v2/feature_schema.json'
    data_path = ROOT / 'band_package/v2/vendor/bandgnn/data.py'
    assert hashlib.sha256(schema_path.read_bytes()).hexdigest() == SCHEMA_SHA256
    assert hashlib.sha256(data_path.read_bytes()).hexdigest() == DATA_SHA256
    schema = json.loads(schema_path.read_text(encoding='utf-8'))
    spec = importlib.util.spec_from_file_location('_perfumer_frozen_training_physics', data_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return schema, module


def project_training_conditions(physical_conditions, n_sites):
    """Return a schema allowlisted PC and an audit of explicitly removed fields.

    Site alignment and all observed feature leaves must survive byte-for-value.
    Incompatible multi-term Hubbard shapes reject the template, not the record.
    """
    if not isinstance(physical_conditions, dict) or type(n_sites) is not int or not 0 < n_sites <= 20000:
        raise ValueError('Invalid training-condition template shape.')
    schema, vendor = _frozen()
    vendor.validate_known(physical_conditions, physical_conditions.get('known_mask'))
    fields = {group: {f['name']: f for f in schema[group]['fields']} for group in ('global', 'node')}
    removed, kept = [], []
    source_mask = physical_conditions['known_mask']
    projected, masks = {}, {}
    mc = vendor._mask_child

    def supported(group, name, value):
        field = fields[group].get(name)
        if field is None or field['kind'] == 'unknown' or field['count'] <= 0:
            return False
        semantic = field.get('semantic_type')
        typed = {'boolean': type(value) is bool, 'integer': type(value) is int,
                 'number': type(value) in (int, float) and math.isfinite(value),
                 'string': isinstance(value, str)}
        return (typed.get(semantic, False)
                and (field['kind'] != 'categorical' or value in field['vocabulary']))

    def leaf(value, mask, group, name):
        if isinstance(value, list):
            pairs = [leaf(v, mc(mask, i), group, f'{name}[{i}]') for i, v in enumerate(value)]
            return [v for v, _ in pairs], [m for _, m in pairs]
        if isinstance(value, dict):
            raise ValueError('Unreviewed nested training-condition value: ' + name)
        known = mask is True and value is not None
        if known and supported(group, name, value):
            kept.append(name)
            return value, True
        if known:
            removed.append(name)
        return None, False

    for key, children in vendor.PHYSICS_ALLOWLIST.items():
        if key not in physical_conditions:
            continue
        value, mask = physical_conditions[key], mc(source_mask, key)
        if children is None:
            projected[key], masks[key] = leaf(value, mask, 'global', key)
            continue
        if value is None:
            projected[key], masks[key] = None, False
            continue
        if not isinstance(value, dict):
            raise ValueError('Invalid training-condition group: ' + key)
        projected[key], masks[key] = {}, {}
        for child in children:
            if child not in value:
                continue
            v, m, name = value[child], mc(mask, child), key + '.' + child
            if key == 'pseudopotentials' and v is not None:
                if not isinstance(v, list) or len(v) != n_sites:
                    raise ValueError('Training pseudopotentials are not site-aligned.')
                vals, kms = [], []
                for i, entry in enumerate(v):
                    if not isinstance(entry, dict):
                        raise ValueError('Invalid training pseudopotential entry.')
                    a, b = {}, {}
                    for field in sorted(vendor.PSEUDO_FIELDS):
                        if field in entry:
                            a[field], b[field] = leaf(entry[field], mc(mc(m, i), field), 'node', name + '.' + field)
                    vals.append(a); kms.append(b)
                projected[key][child], masks[key][child] = vals, kms
            elif key == 'spin' and child in vendor.SITE_SPIN_FIELDS and isinstance(v, list):
                if len(v) != n_sites:
                    raise ValueError('Training spin values are not site-aligned.')
                pairs = [leaf(x, mc(m, i), 'node', name) for i, x in enumerate(v)]
                projected[key][child], masks[key][child] = [x for x, _ in pairs], [k for _, k in pairs]
            elif key == 'hubbard' and child == 'terms' and v is not None:
                if not isinstance(v, list):
                    raise ValueError('Invalid training Hubbard terms.')
                vals, kms, seen = [], [], set()
                for i, term in enumerate(v):
                    if not isinstance(term, dict) or not isinstance(term.get('site_indices'), list):
                        raise ValueError('Missing Hubbard site assignments.')
                    indices, tm = term['site_indices'], mc(m, i)
                    if (any(type(n) is not int or not 0 <= n < n_sites for n in indices)
                            or any(mc(mc(tm, 'site_indices'), j) is not True for j in range(len(indices)))
                            or seen.intersection(indices) or len(set(indices)) != len(indices)):
                        raise ValueError('Unsupported or ambiguous multi-term Hubbard site shape.')
                    seen.update(indices)
                    a, b = {'site_indices': list(indices)}, {'site_indices': [True] * len(indices)}
                    for field in sorted(vendor.HUBBARD_FIELDS):
                        if field in term:
                            a[field], b[field] = leaf(term[field], mc(tm, field), 'node', 'hubbard.term[0].' + field)
                    vals.append(a); kms.append(b)
                projected[key][child], masks[key][child] = vals, kms
            else:
                projected[key][child], masks[key][child] = leaf(v, m, 'global', name)
    projected['known_mask'] = masks
    vendor.validate_known(projected, masks)
    before = vendor.extract_physics({'physical_conditions': physical_conditions, 'structure': {'sites': [None] * n_sites}})
    after = vendor.extract_physics({'physical_conditions': projected, 'structure': {'sites': [None] * n_sites}})
    for group, originals, outputs in (('global', [before[0]], [after[0]]), ('node', before[1], after[1])):
        for old, new in zip(originals, outputs):
            for name, (value, known) in old.items():
                if known and supported(group, name, value) and new.get(name) != (value, True):
                    raise ValueError('Projection changed a trained feature: ' + name)
            for name, (value, known) in new.items():
                if known and (not supported(group, name, value) or old.get(name) != (value, True)):
                    raise ValueError('Projection invented or retained an unsupported feature: ' + name)
    payload = canonical_bytes(projected)
    if len(payload) > MAX_PAYLOAD_BYTES:
        raise ValueError('Training-condition payload exceeds the size limit.')
    return projected, {'projection_version': PROJECTION_VERSION, 'feature_schema_sha256': SCHEMA_SHA256,
                       'trained_known_feature_values_preserved': True,
                       'kept_known_leaves': len(kept), 'removed_known_fields': sorted(set(removed))}


def pack_training_conditions(physical_conditions, n_sites):
    projected, audit = project_training_conditions(physical_conditions, n_sites)
    payload = canonical_bytes(projected)
    return zlib.compress(payload, level=6), hashlib.sha256(payload).digest(), audit


def decode_training_conditions(pc_zlib, pc_sha256):
    if not isinstance(pc_zlib, (bytes, bytearray, memoryview)) or len(pc_zlib) > MAX_PAYLOAD_BYTES:
        raise ValueError('Invalid compressed training conditions.')
    if not isinstance(pc_sha256, (bytes, bytearray, memoryview)) or len(pc_sha256) != 32:
        raise ValueError('Invalid training-condition digest.')
    decoder = zlib.decompressobj()
    try:
        payload = decoder.decompress(bytes(pc_zlib), MAX_PAYLOAD_BYTES + 1)
    except zlib.error as error:
        raise ValueError('Invalid compressed training-condition stream.') from error
    if len(payload) > MAX_PAYLOAD_BYTES or not decoder.eof or decoder.unused_data or decoder.unconsumed_tail:
        raise ValueError('Invalid or oversized training-condition stream.')
    if hashlib.sha256(payload).digest() != bytes(pc_sha256):
        raise ValueError('Training-condition digest mismatch.')
    value = json.loads(payload, parse_constant=lambda x: (_ for _ in ()).throw(ValueError('Non-finite condition value.')))
    if not isinstance(value, dict) or not isinstance(value.get('known_mask'), dict):
        raise ValueError('Invalid training-condition object.')
    if canonical_bytes(value) != payload:
        raise ValueError('Noncanonical training-condition payload.')
    return value
