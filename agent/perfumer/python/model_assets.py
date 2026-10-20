"""SHA256-verified scientific assets, ready to load without provisioning."""
from contextlib import contextmanager
import hashlib
from pathlib import Path
import re


class ModelAssetError(ValueError):
    pass


@contextmanager
def open_verified_asset(path, expected_sha256):
    if not isinstance(expected_sha256, str) or not re.fullmatch(r'[a-f0-9]{64}', expected_sha256):
        raise ModelAssetError('Invalid model SHA256 identity.')
    target = Path(path).resolve()
    with target.open('rb') as stream:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != expected_sha256:
            raise ModelAssetError('Model SHA256 does not match the selected release.')
        stream.seek(0)
        yield stream


def verified_asset(path, expected_sha256, name='Model'):
    with open_verified_asset(path, expected_sha256) as stream:
        stream.seek(0, 2)
        size = stream.tell()
    return {'path': str(Path(path).resolve()), 'sha256': expected_sha256,
            'size_bytes': size, 'storage': 'verified-plaintext'}


def torch_load_asset(path, expected_sha256, map_location='cpu', weights_only=True):
    import torch
    with open_verified_asset(path, expected_sha256) as stream:
        return torch.load(stream, map_location=map_location, weights_only=weights_only)


def mace_calculator(path, expected_sha256, **kwargs):
    from mace.calculators import MACECalculator
    model = torch_load_asset(path, expected_sha256, map_location='cpu', weights_only=False)
    return MACECalculator(models=[model], **kwargs)
