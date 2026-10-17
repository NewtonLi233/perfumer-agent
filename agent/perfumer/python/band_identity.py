"""Display identity and the narrow, data-only desktop model release contract."""
import json
import os
import re

COMPATIBILITY = 'perfumer-band-split-point-v1'
LEGACY_CHECKPOINT_ID = 'pooled_point_lr1e4_final'
BUILTIN_SHA256 = '46547ea61b910038a5d11e87d60b7695c495542a29b796dc4d4131070afd7101'
MACE_SHA256 = 'b25e6621e140d565a4796421209ad045259de06bdb5d37009e380064d8091e95'
NORM_SHA256 = 'fcbf2e1d88b33929c48382627a420905b2bf57ee0fa084b0bd473769539a66fc'


def release_identity():
    value = json.loads(os.environ.get('PERFUMER_BAND_RELEASE', '{}'))
    if not isinstance(value, dict):
        raise ValueError('Invalid band release contract')
    version = value.get('version', '1.0.0')
    checksum = value.get('checkpoint_sha256', BUILTIN_SHA256)
    if not re.fullmatch(r'(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})', version):
        raise ValueError('Invalid band release version')
    if not re.fullmatch(r'[0-9a-f]{64}', checksum):
        raise ValueError('Invalid band checkpoint checksum')
    if value and (value.get('compatibility') != COMPATIBILITY or
                  value.get('mace_sha256') != MACE_SHA256 or value.get('mace_norm_sha256') != NORM_SHA256):
        raise ValueError('Band release needs a newer application feature protocol')
    display = '.'.join(version.split('.')[:2]) if version.endswith('.0') else version
    return dict(version=version, label='Perfumer-band model v' + display,
                checkpoint_sha256=checksum, compatibility=COMPATIBILITY,
                internal_checkpoint_id=LEGACY_CHECKPOINT_ID if checksum == BUILTIN_SHA256 else COMPATIBILITY)
