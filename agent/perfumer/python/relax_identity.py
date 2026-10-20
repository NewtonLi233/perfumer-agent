"""Independent data-only release contract for the relaxation potential."""
import json
import os
import re

COMPATIBILITY = 'perfumer-relax-potential-v1'
BUILTIN_SHA256 = 'b25e6621e140d565a4796421209ad045259de06bdb5d37009e380064d8091e95'


def release_identity():
    value = json.loads(os.environ.get('PERFUMER_RELAX_RELEASE', '{}'))
    if not isinstance(value, dict):
        raise ValueError('Invalid relax release contract')
    version = value.get('version', '1.0.0')
    checksum = value.get('model_sha256', BUILTIN_SHA256)
    if not isinstance(version, str) or not re.fullmatch(r'(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})', version):
        raise ValueError('Invalid relax release version')
    if not isinstance(checksum, str) or not re.fullmatch(r'[0-9a-f]{64}', checksum):
        raise ValueError('Invalid relax model checksum')
    if value and value.get('compatibility') != COMPATIBILITY:
        raise ValueError('Relax release needs a newer application model protocol')
    display = '.'.join(version.split('.')[:2]) if version.endswith('.0') else version
    return dict(version=version, label='Perfumer relax model v' + display,
        model_sha256=checksum, compatibility=COMPATIBILITY)
