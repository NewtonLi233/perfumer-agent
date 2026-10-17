"""Create a verified losslessly compressed candidate; never replace the installed library.

The original SQLite database is opened read-only. Only input_json storage changes;
all input text bytes, hashes, metadata, source provenance and indexes are retained.
Candidate publication is a separate operator action after reviewing the report.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import sys
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "agent" / "perfumer" / "python"))
from material_library_codec import CODEC_NAME, MAX_INPUT_BYTES, encode_input_json, decode_input_json


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sha256_file(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while block := stream.read(16 * 1024 * 1024):
            digest.update(block)
    return digest.hexdigest()


def dump(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def convert(folder):
    started = time.monotonic()
    folder = Path(folder).resolve()
    source, source_manifest = folder / "library.sqlite3", folder / "manifest.json"
    manifest_bytes = source_manifest.read_bytes()
    manifest = json.loads(manifest_bytes)
    before = source.stat()
    source_hash = sha256_file(source)
    require(source_hash == manifest["artifact"]["sha256"], "Installed database SHA256 differs from manifest")
    require(before.st_size == manifest["artifact"]["size_bytes"], "Installed database size differs from manifest")
    token = uuid.uuid4().hex
    target = folder / f".compressed-{token}.sqlite3.building"
    candidate_manifest = folder / f".compressed-{token}.manifest.json.building"
    report_path = folder / f".compressed-{token}.report.json"
    old = sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)
    old.execute("PRAGMA query_only=ON")
    old.execute("BEGIN")
    new = None
    completed = False
    try:
        tables = old.execute("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name").fetchall()
        require({name for name, sql in tables} == {"records", "metadata"}, "Unexpected source tables")
        columns = [row[1] for row in old.execute("PRAGMA table_info(records)")]
        require(all(re.fullmatch(r"[A-Za-z_]\w*", name) for name in columns), "Unexpected source column name")
        input_index, hash_index = columns.index("input_json"), columns.index("input_sha256")
        record_index = columns.index("record_number")
        expected_count = old.execute("SELECT COUNT(*) FROM records").fetchone()[0]
        require(expected_count == manifest["record_count"], "Source row count differs from manifest")
        source_indexes = old.execute("SELECT name,sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL ORDER BY name").fetchall()
        new = sqlite3.connect(target)
        new.executescript("PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA temp_store=MEMORY;")
        for name, sql in tables:
            if name == "records":
                sql, replacements = re.subn(r"\binput_json\s+(?:TEXT|BLOB)\b", "input_json BLOB", sql, flags=re.I)
                require(replacements == 1, "Could not identify the input_json storage declaration")
            new.execute(sql)
        new.executemany("INSERT INTO metadata(key,value) VALUES (?,?)", old.execute("SELECT key,value FROM metadata"))
        insert_sql = 'INSERT INTO records (' + ','.join('"' + name + '"' for name in columns) + ') VALUES (' + ','.join('?' for _ in columns) + ')'
        count = raw_bytes = compressed_bytes = 0
        for original in old.execute("SELECT * FROM records ORDER BY record_number"):
            text = decode_input_json(original[input_index])
            raw = text.encode("utf-8")
            require(hashlib.sha256(raw).hexdigest() == original[hash_index], f"Stored input SHA256 mismatch at record {original[record_index]}")
            blob = encode_input_json(text)
            require(decode_input_json(blob).encode("utf-8") == raw, f"Compression changed input bytes at record {original[record_index]}")
            values = list(original)
            values[input_index] = blob
            new.execute(insert_sql, values)
            count += 1
            raw_bytes += len(raw)
            compressed_bytes += len(blob)
            if count % 5000 == 0:
                new.commit()
                print(json.dumps({"phase": "compress", "records": count, "total": expected_count,
                    "elapsed_seconds": round(time.monotonic() - started, 1)}), flush=True)
        require(count == expected_count, "Copy did not include every record")
        for name, sql in source_indexes:
            new.execute(sql)
        new.commit()
        require(new.execute("SELECT name,sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL ORDER BY name").fetchall() == source_indexes,
                "Candidate index definitions differ")
        require(new.execute("SELECT COUNT(*) FROM records").fetchone()[0] == expected_count, "Candidate row count differs")
        require(dict((row[1], row[2]) for row in new.execute("PRAGMA table_info(records)"))["input_json"].upper() == "BLOB", "Candidate column is not BLOB")
        verified = 0
        old_rows = old.execute("SELECT * FROM records ORDER BY record_number")
        new_rows = new.execute("SELECT * FROM records ORDER BY record_number")
        for source_row, candidate_row in zip(old_rows, new_rows, strict=True):
            source_text = decode_input_json(source_row[input_index])
            candidate_text = decode_input_json(candidate_row[input_index])
            require(source_text.encode("utf-8") == candidate_text.encode("utf-8"), f"Readback changed input bytes at record {source_row[record_index]}")
            require(hashlib.sha256(candidate_text.encode("utf-8")).hexdigest() == source_row[hash_index], "Readback input SHA256 differs")
            require(all(left == right for i, (left, right) in enumerate(zip(source_row, candidate_row)) if i != input_index),
                    f"Non-input column changed at record {source_row[record_index]}")
            verified += 1
        require(verified == expected_count, "Readback count differs")
        metadata = dict(old.execute("SELECT key,value FROM metadata"))
        require(dict(new.execute("SELECT key,value FROM metadata")) == metadata, "Source metadata was not preserved")
        storage = {"version": 1, "column": "input_json", "sqlite_type": "BLOB", "codec": CODEC_NAME,
            "magic": "PFI1", "compression_level": 9, "uncompressed_limit_bytes": MAX_INPUT_BYTES}
        conversion = {"created_utc": datetime.now(timezone.utc).isoformat(), "source_artifact_sha256": source_hash,
            "source_artifact_size_bytes": before.st_size, "all_inputs_byte_identical": True,
            "all_input_hashes_unchanged": True, "verified_records": verified,
            "converter_sha256": sha256_file(Path(__file__))}
        updates = {"input_storage": storage, "compressed_input_bytes": compressed_bytes, "storage_conversion": conversion}
        new.executemany("INSERT OR REPLACE INTO metadata(key,value) VALUES (?,?)", [(key, dump(value)) for key, value in updates.items()])
        new.commit()
        require(new.execute("PRAGMA integrity_check").fetchone()[0] == "ok", "Candidate SQLite integrity check failed")
        require(new.execute("SELECT COUNT(*) FROM records WHERE typeof(input_json)='blob'").fetchone()[0] == expected_count,
                "Candidate contains non-BLOB input rows")
        new.close()
        new = None
        old.close()
        old = None
        after = source.stat()
        require((before.st_size, before.st_mtime_ns) == (after.st_size, after.st_mtime_ns), "Installed database changed during conversion")
        require(source_manifest.read_bytes() == manifest_bytes, "Installed manifest changed during conversion")
        artifact_hash, artifact_size = sha256_file(target), target.stat().st_size
        manifest.update(updates)
        # This manifest describes the final published name, while the report names the unpublished candidate.
        manifest["artifact"] = {"path": "library.sqlite3", "size_bytes": artifact_size, "sha256": artifact_hash}
        candidate_manifest.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        report = {"passed": True, "published": False, "candidate_database": str(target),
            "candidate_manifest": str(candidate_manifest), "source_database": str(source),
            "source_database_unchanged": True, "source_manifest_unchanged": True,
            "source_size_bytes": before.st_size, "candidate_size_bytes": artifact_size,
            "saved_bytes": before.st_size - artifact_size, "size_reduction_percent": round(100 * (1 - artifact_size / before.st_size), 4),
            "candidate_sha256": artifact_hash, "source_sha256": source_hash, "record_count": count,
            "verified_input_byte_roundtrips": verified, "all_input_sha256_unchanged": True,
            "all_other_record_columns_unchanged": True, "all_source_metadata_preserved_before_storage_additions": True,
            "indexes_identical": [name for name, sql in source_indexes], "sqlite_integrity_check": "ok",
            "raw_input_bytes": raw_bytes, "compressed_input_bytes": compressed_bytes,
            "input_storage": storage, "elapsed_seconds": round(time.monotonic() - started, 2)}
        report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        completed = True
        print(json.dumps(report, ensure_ascii=False), flush=True)
        return report
    finally:
        if old is not None:
            old.close()
        if new is not None:
            new.close()
        if not completed:
            # Remove only this invocation's exact, uniquely named incomplete candidates.
            for own_file in (target, candidate_manifest, report_path):
                if own_file.exists():
                    own_file.unlink()


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--library-dir", default=str(ROOT / "data" / "material-library"))
    convert(parser.parse_args().library_dir)


if __name__ == "__main__":
    main()
