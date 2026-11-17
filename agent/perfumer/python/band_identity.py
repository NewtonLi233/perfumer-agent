"""Pinned identity for the fixed global-rank Hermitian release."""
import json
import os
import re
# v3: time-reversal-symmetric Hermitian head with buffer bands, a learned residual
# gate and a reference offset. Checkpoints of the v2 architecture do not load.
COMPATIBILITY = 'perfumer-band-hermitian-fixed-rank-v3'
BUILTIN_SHA256 = '3711b9c95a1a26425831d71c55c4fd650be15509dd8e124ece46079addbfba3e'
SCHEMA_SHA256 = '055b8872b04fbfccb43801919486324e7f530f35592556de5ca40c17d1876b77'
BUILTIN_CHECKPOINT_ID = 'hermitian_r7_buffer_gate_offset_2x_20261112_step551592_best'

def release_identity():
    value = json.loads(os.environ.get('PERFUMER_BAND_RELEASE', '{}'))
    if not isinstance(value, dict):
        raise ValueError('Invalid band release contract')
    version = value.get('version', '3.0.0')
    checksum = value.get('checkpoint_sha256', BUILTIN_SHA256)
    if not re.fullmatch(r'(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})', version):
        raise ValueError('Invalid band release version')
    if not re.fullmatch(r'[0-9a-f]{64}', checksum):
        raise ValueError('Invalid band checkpoint checksum')
    if value and (value.get('compatibility') != COMPATIBILITY or value.get('feature_schema_sha256') != SCHEMA_SHA256):
        raise ValueError('Band release needs a compatible fixed-rank application feature protocol')
    return dict(version=version, label='Perfumer-band model', checkpoint_sha256=checksum,
                compatibility=COMPATIBILITY, feature_schema_sha256=SCHEMA_SHA256,
                internal_checkpoint_id=BUILTIN_CHECKPOINT_ID if checksum == BUILTIN_SHA256 else COMPATIBILITY)
