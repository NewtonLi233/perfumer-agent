"""Authenticated, seekable model storage; no decrypted model files are created.

The Windows user keyring is DPAPI protected. Distribution keys are provisioned
separately; neither this source nor the application contains a universal key.
Running inference necessarily exposes model tensors to the authorized process.
"""
from contextlib import contextmanager
import base64
import ctypes as C
from ctypes import wintypes as W
import hashlib
import io
import json
import os
from pathlib import Path
import re
import struct

MAGIC = b'PFMODEL1'
ENTROPY = b'Perfumer Model Vault v1'
MAX_MODEL_BYTES = 2 * 1024**3


class ModelProtectionError(ValueError):
    pass


class _Blob(C.Structure):
    _fields_ = [('cbData', W.DWORD), ('pbData', C.POINTER(C.c_ubyte))]


def _dpapi(value, protect=False):
    if os.name != 'nt':
        raise ModelProtectionError('Protected model keys require Windows DPAPI.')
    source = C.create_string_buffer(value)
    entropy = C.create_string_buffer(ENTROPY)
    inp = _Blob(len(value), C.cast(source, C.POINTER(C.c_ubyte)))
    ent = _Blob(len(ENTROPY), C.cast(entropy, C.POINTER(C.c_ubyte)))
    out = _Blob()
    api = C.WinDLL('crypt32', use_last_error=True)
    if protect:
        ok = api.CryptProtectData(C.byref(inp), 'Perfumer model keyring', C.byref(ent), None, None, 1, C.byref(out))
    else:
        ok = api.CryptUnprotectData(C.byref(inp), None, C.byref(ent), None, None, 1, C.byref(out))
    if not ok:
        raise ModelProtectionError('Model keyring is unavailable for this Windows user.')
    try:
        return C.string_at(out.pbData, out.cbData)
    finally:
        C.memset(out.pbData, 0, out.cbData)
        kernel = C.WinDLL('kernel32', use_last_error=True)
        kernel.LocalFree.argtypes = [C.c_void_p]
        kernel.LocalFree(C.cast(out.pbData, C.c_void_p))
        C.memset(source, 0, len(value))


def validate_keys(value):
    if not isinstance(value, dict) or value.get('version') != 1 or not isinstance(value.get('keys'), dict) or not 1 <= len(value['keys']) <= 64:
        raise ModelProtectionError('Invalid offline model key file.')
    for key_id, key in value['keys'].items():
        if not re.fullmatch(r'[a-f0-9]{32}', key_id) or not isinstance(key, str):
            raise ModelProtectionError('Invalid model key identifier.')
        try:
            decoded = base64.b64decode(key, validate=True)
        except Exception as exc:
            raise ModelProtectionError('Invalid model key encoding.') from exc
        if len(decoded) != 32:
            raise ModelProtectionError('A model key must be 256 bits.')
    return value


def _read_keys():
    location = os.environ.get('PERFUMER_MODEL_KEYRING', '')
    if not location or not Path(location).is_absolute():
        raise ModelProtectionError('Import the offline model key in Settings before using the protected model.')
    path = Path(location)
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 65536:
        raise ModelProtectionError('Invalid protected model keyring.')
    try:
        return validate_keys(json.loads(_dpapi(path.read_bytes())))
    except (OSError, json.JSONDecodeError) as exc:
        raise ModelProtectionError('Cannot read the protected model keyring.') from exc


def seal_keyring(input_path, output_path, expected_input_sha256=None):
    source, output = Path(input_path), Path(output_path)
    if source.is_symlink() or source.stat().st_size > 65536:
        raise ModelProtectionError('Invalid offline model key file.')
    incoming_bytes = source.read_bytes()
    if expected_input_sha256 is not None and hashlib.sha256(incoming_bytes).hexdigest() != expected_input_sha256:
        raise ModelProtectionError('Offline model key file changed during import.')
    incoming = validate_keys(json.loads(incoming_bytes.decode('utf-8-sig')))
    recovery = None
    if output.exists():
        if output.is_symlink() or output.stat().st_size > 65536:
            raise ModelProtectionError('Invalid protected model keyring.')
        previous = output.read_bytes()
        try:
            old = validate_keys(json.loads(_dpapi(previous)))
        except (ModelProtectionError, ValueError, UnicodeError):
            # A fresh, explicitly imported key may repair a damaged keyring or
            # provision a copied profile for this Windows user. Preserve the
            # original encrypted bytes so another user's keys are recoverable.
            recovery = previous
        else:
            for key_id, value in incoming['keys'].items():
                if key_id in old['keys'] and old['keys'][key_id] != value:
                    raise ModelProtectionError('A different key already exists for this model release.')
            incoming = validate_keys({'version': 1, 'keys': {**old['keys'], **incoming['keys']}})
    encoded = json.dumps(incoming, separators=(',', ':')).encode()
    sealed = _dpapi(encoded, protect=True)
    output.parent.mkdir(parents=True, exist_ok=True)
    temp = output.with_name(output.name + '.' + os.urandom(8).hex() + '.tmp')
    try:
        with temp.open('xb') as stream:
            stream.write(sealed)
        if recovery is not None:
            backup = output.with_name(output.name + '.recovery.' + os.urandom(8).hex())
            with backup.open('xb') as stream:
                stream.write(recovery)
        os.replace(temp, output)
    finally:
        temp.unlink(missing_ok=True)


class _AuthInfo(C.Structure):
    _fields_ = [('cbSize', W.ULONG), ('dwInfoVersion', W.ULONG),
                ('pbNonce', C.c_void_p), ('cbNonce', W.ULONG),
                ('pbAuthData', C.c_void_p), ('cbAuthData', W.ULONG),
                ('pbTag', C.c_void_p), ('cbTag', W.ULONG),
                ('pbMacContext', C.c_void_p), ('cbMacContext', W.ULONG),
                ('cbAAD', W.ULONG), ('cbData', C.c_ulonglong), ('dwFlags', W.ULONG)]


def _decrypt(key, nonce, ciphertext, tag, aad):
    if os.name != 'nt':
        # Source developers may use the standard cryptography library on Unix.
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        return bytearray(AESGCM(bytes(key)).decrypt(nonce, ciphertext + tag, aad))
    api = C.WinDLL('bcrypt')
    handle, key_handle = C.c_void_p(), C.c_void_p()
    api.BCryptOpenAlgorithmProvider.argtypes = [C.POINTER(C.c_void_p), W.LPCWSTR, W.LPCWSTR, W.ULONG]
    api.BCryptSetProperty.argtypes = [C.c_void_p, W.LPCWSTR, C.c_void_p, W.ULONG, W.ULONG]
    api.BCryptGenerateSymmetricKey.argtypes = [C.c_void_p, C.POINTER(C.c_void_p), C.c_void_p, W.ULONG, C.c_void_p, W.ULONG, W.ULONG]
    api.BCryptDecrypt.argtypes = [C.c_void_p, C.c_void_p, W.ULONG, C.c_void_p, C.c_void_p, W.ULONG, C.c_void_p, W.ULONG, C.POINTER(W.ULONG), W.ULONG]
    api.BCryptDestroyKey.argtypes = [C.c_void_p]
    api.BCryptCloseAlgorithmProvider.argtypes = [C.c_void_p, W.ULONG]
    def checked(code):
        if code != 0:
            raise ModelProtectionError('Encrypted model authentication failed.')
    checked(api.BCryptOpenAlgorithmProvider(C.byref(handle), 'AES', None, 0))
    key_buffer = C.create_string_buffer(bytes(key))
    output = C.create_string_buffer(len(ciphertext))
    try:
        mode = C.create_unicode_buffer('ChainingModeGCM')
        checked(api.BCryptSetProperty(handle, 'ChainingMode', mode, C.sizeof(mode), 0))
        checked(api.BCryptGenerateSymmetricKey(handle, C.byref(key_handle), None, 0, key_buffer, len(key), 0))
        n, a, t, data = (C.create_string_buffer(x) for x in (nonce, aad, tag, ciphertext))
        info = _AuthInfo()
        info.cbSize, info.dwInfoVersion = C.sizeof(info), 1
        info.pbNonce, info.cbNonce = C.cast(n, C.c_void_p), len(nonce)
        info.pbAuthData, info.cbAuthData = C.cast(a, C.c_void_p), len(aad)
        info.pbTag, info.cbTag = C.cast(t, C.c_void_p), len(tag)
        count = W.ULONG()
        checked(api.BCryptDecrypt(key_handle, data, len(ciphertext), C.byref(info), None, 0, output, len(ciphertext), C.byref(count), 0))
        if count.value != len(ciphertext):
            raise ModelProtectionError('Unexpected decrypted model length.')
        return bytearray(output.raw)
    finally:
        C.memset(output, 0, len(ciphertext))
        C.memset(key_buffer, 0, len(key))
        if key_handle:
            api.BCryptDestroyKey(key_handle)
        api.BCryptCloseAlgorithmProvider(handle, 0)


class ProtectedAsset(io.RawIOBase):
    def __init__(self, path, expected_sha256):
        super().__init__()
        self.stream = Path(path).open('rb')
        self.key, self.cache, self.cache_index = bytearray(), bytearray(), -1
        self.position = 0
        try:
            prefix = self.stream.read(12)
            if len(prefix) != 12 or prefix[:8] != MAGIC:
                raise ModelProtectionError('Invalid protected model header.')
            length = struct.unpack('<I', prefix[8:])[0]
            if not 100 <= length <= 2048:
                raise ModelProtectionError('Invalid protected model header size.')
            raw = self.stream.read(length)
            header = json.loads(raw)
            if header.get('version') != 1 or header.get('cipher') != 'AES-256-GCM-CHUNKED':
                raise ModelProtectionError('Unsupported protected model format.')
            self.size, self.chunk_size = header.get('size'), header.get('chunk_size')
            if type(self.size) is not int or not 1 <= self.size <= MAX_MODEL_BYTES or self.chunk_size != 4 * 1024**2:
                raise ModelProtectionError('Invalid protected model size.')
            if header.get('sha256') != expected_sha256 or not re.fullmatch(r'[a-f0-9]{64}', expected_sha256):
                raise ModelProtectionError('Protected model does not match the selected release.')
            self.nonce_prefix = base64.b64decode(header['nonce_prefix'], validate=True)
            if len(self.nonce_prefix) != 8:
                raise ModelProtectionError('Invalid protected model nonce.')
            self.aad, self.offset = prefix + raw, 12 + length
            chunks = (self.size + self.chunk_size - 1) // self.chunk_size
            if os.fstat(self.stream.fileno()).st_size != self.offset + self.size + chunks * 16:
                raise ModelProtectionError('Encrypted model size mismatch.')
            encoded = _read_keys()['keys'].get(header.get('key_id'))
            if encoded is None:
                raise ModelProtectionError('The offline model key does not include this release.')
            self.key = bytearray(base64.b64decode(encoded, validate=True))
            digest = hashlib.sha256()
            for i in range(chunks):
                digest.update(self._chunk(i))
            if digest.hexdigest() != expected_sha256:
                raise ModelProtectionError('Decrypted model SHA256 mismatch.')
        except BaseException:
            self.close()
            raise

    def _chunk(self, index):
        if index == self.cache_index:
            return self.cache
        self.cache[:] = b'\0' * len(self.cache)
        self.cache_index = -1
        count = min(self.chunk_size, self.size - index * self.chunk_size)
        self.stream.seek(self.offset + index * (self.chunk_size + 16))
        data = self.stream.read(count + 16)
        if len(data) != count + 16:
            raise ModelProtectionError('Encrypted model was truncated.')
        try:
            self.cache = _decrypt(self.key, self.nonce_prefix + struct.pack('>I', index), data[:-16], data[-16:], self.aad + struct.pack('<II', index, count))
        except BaseException:
            self.close()
            raise
        self.cache_index = index
        return self.cache

    def readable(self):
        return True

    def seekable(self):
        return True

    def tell(self):
        return self.position

    def seek(self, offset, whence=0):
        target = offset + (self.position if whence == 1 else self.size if whence == 2 else 0)
        if whence not in (0, 1, 2) or target < 0:
            raise ValueError('Invalid model seek.')
        self.position = target
        return target

    def readinto(self, buffer):
        if self.closed:
            raise ValueError('Model stream is closed.')
        count = max(0, min(len(buffer), self.size - self.position))
        view, done = memoryview(buffer), 0
        while done < count:
            index, offset = divmod(self.position, self.chunk_size)
            chunk = self._chunk(index)
            take = min(count - done, len(chunk) - offset)
            view[done:done + take] = memoryview(chunk)[offset:offset + take]
            done += take
            self.position += take
        return count

    def close(self):
        self.key[:] = b'\0' * len(self.key)
        self.cache[:] = b'\0' * len(self.cache)
        self.stream.close()
        super().close()


@contextmanager
def open_verified_asset(path, expected_sha256):
    target = Path(path).resolve()
    with target.open('rb') as check:
        encrypted = check.read(8) == MAGIC
    if encrypted:
        with ProtectedAsset(target, expected_sha256) as raw:
            with io.BufferedReader(raw, buffer_size=1024 * 1024) as stream:
                yield stream
    else:
        with target.open('rb') as stream:
            digest = hashlib.file_digest(stream, 'sha256').hexdigest()
            if digest != expected_sha256:
                raise ModelProtectionError('Model SHA256 does not match the selected release.')
            stream.seek(0)
            yield stream


def verified_asset(path, expected_sha256, name='Model'):
    with open_verified_asset(path, expected_sha256) as stream:
        stream.seek(0, 2)
        size = stream.tell()
        storage = 'aes-256-gcm' if isinstance(getattr(stream, 'raw', None), ProtectedAsset) else 'verified-plaintext'
    return {'path': str(Path(path).resolve()), 'sha256': expected_sha256, 'size_bytes': size, 'storage': storage}


def torch_load_asset(path, expected_sha256, map_location='cpu', weights_only=True):
    import torch
    with open_verified_asset(path, expected_sha256) as stream:
        return torch.load(stream, map_location=map_location, weights_only=weights_only)


def mace_calculator(path, expected_sha256, **kwargs):
    from mace.calculators import MACECalculator
    model = torch_load_asset(path, expected_sha256, map_location='cpu', weights_only=False)
    return MACECalculator(models=[model], **kwargs)


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument('command', choices=['seal-keyring', 'check-keyring', 'verify-asset'])
    parser.add_argument('paths', nargs='*')
    args = parser.parse_args()
    if args.command == 'seal-keyring':
        if len(args.paths) not in {2, 3}:
            parser.error('seal-keyring needs input and output paths')
        seal_keyring(*args.paths)
    elif args.command == 'check-keyring':
        if not args.paths:
            parser.error('check-keyring needs a keyring path and optional required key identifiers')
        os.environ['PERFUMER_MODEL_KEYRING'] = args.paths[0]
        keys = _read_keys()
        if any(key_id not in keys['keys'] for key_id in args.paths[1:]):
            raise ModelProtectionError('The offline model key does not include this release.')
    else:
        if len(args.paths) != 3:
            parser.error('verify-asset needs asset path, SHA256 and keyring path')
        os.environ['PERFUMER_MODEL_KEYRING'] = args.paths[2]
        verified_asset(args.paths[0], args.paths[1])
    print('Model keyring ready.')
