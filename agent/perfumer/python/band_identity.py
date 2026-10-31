"""Pinned identity for the fixed global-rank Hermitian release."""
import json
import os
import re
COMPATIBILITY = 'perfumer-band-hermitian-fixed-rank-v2'
BUILTIN_SHA256 = '8899493b0973672be1e5d85dbc6441061134c18576d25591385170d156d1f13f'
SCHEMA_SHA256 = 'dac13aa751427175bf065b493eb8764b47243067e5734ee3d07db2a4a30f3d6a'
LEGACY_CHECKPOINT_ID = 'periodic_hermitian_jointloss_20261029_best'

def release_identity():
    value = json.loads(os.environ.get('PERFUMER_BAND_RELEASE', '{}'))
    if not isinstance(value, dict):
        raise ValueError('Invalid band release contract')
    version = value.get('version', '2.0.0')
    checksum = value.get('checkpoint_sha256', BUILTIN_SHA256)
    if not re.fullmatch(r'(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})', version):
        raise ValueError('Invalid band release version')
    if not re.fullmatch(r'[0-9a-f]{64}', checksum):
        raise ValueError('Invalid band checkpoint checksum')
    if value and (value.get('compatibility') != COMPATIBILITY or value.get('feature_schema_sha256') != SCHEMA_SHA256):
        raise ValueError('Band release needs a compatible fixed-rank application feature protocol')
    return dict(version=version, label='Perfumer-band model', checkpoint_sha256=checksum,
                compatibility=COMPATIBILITY, feature_schema_sha256=SCHEMA_SHA256,
                internal_checkpoint_id=LEGACY_CHECKPOINT_ID if checksum == BUILTIN_SHA256 else COMPATIBILITY)
