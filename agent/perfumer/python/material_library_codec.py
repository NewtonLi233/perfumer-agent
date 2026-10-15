"""Lossless per-record input storage, with bounded decoding and legacy reads."""
from __future__ import annotations

import zlib

MAGIC = b'PFI1'
CODEC_NAME = 'perfumer-input-zlib-v1'
MAX_INPUT_BYTES = 64 * 1024 * 1024


def encode_input_json(text):
    if not isinstance(text, str):
        raise ValueError('Material input encoding requires a JSON string.')
    payload = text.encode('utf-8')
    if len(payload) > MAX_INPUT_BYTES:
        raise ValueError('Material input exceeds the 64 MiB bound.')
    return MAGIC + zlib.compress(payload, level=9)


def decode_input_json(value):
    if isinstance(value, str):
        if len(value.encode('utf-8')) > MAX_INPUT_BYTES:
            raise ValueError('Material input exceeds the 64 MiB bound.')
        return value
    if not isinstance(value, (bytes, bytearray, memoryview)):
        raise ValueError('Unsupported material input storage type.')
    payload = bytes(value)
    if not payload.startswith(MAGIC):
        raise ValueError('Unknown material input storage codec.')
    if len(payload) > MAX_INPUT_BYTES + 65536:
        raise ValueError('Compressed material input exceeds its storage bound.')
    try:
        decoder = zlib.decompressobj()
        raw = decoder.decompress(payload[len(MAGIC):], MAX_INPUT_BYTES + 1)
        if len(raw) > MAX_INPUT_BYTES or decoder.unconsumed_tail:
            raise ValueError('Decompressed material input exceeds the 64 MiB bound.')
        if not decoder.eof or decoder.unused_data:
            raise ValueError('Compressed material input is truncated or contains trailing data.')
        return raw.decode('utf-8')
    except (zlib.error, UnicodeDecodeError) as error:
        raise ValueError('Compressed material input is corrupt.') from error
