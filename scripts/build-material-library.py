"""Build an input-only, provenance-bound local material library from read-only sources.

No model, network, QE, source modification, or reference-label export is performed.
The published database is created atomically only after source and SQLite checks.
"""
from __future__ import annotations

import argparse
from collections import Counter
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import time
import uuid
import zipfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "agent" / "perfumer" / "python"))
from material_library import library_index_fields, normalize_structure
from material_library_codec import CODEC_NAME, MAX_INPUT_BYTES, encode_input_json, decode_input_json

SOURCE_SHA256 = "c460a73569481662d8fa90e02e75d201ba94900e5d0861a3a9d10c397cf946c0"
INDEX_SHA256 = "1990d7c45886c118ebacc5ce21cab10f124f18c5bd1b9212ea3fb729ec30c789"
PROVENANCE_SHA256 = "c99d17f2ebff52e0d95831d0b467f6aa25b25f0c63134c7bd48b0796cc048207"
INPUT_KEYS = {"schema_version", "structure", "physical_conditions", "k_geometry", "band_request", "target_kind"}
FORBIDDEN_KEYS = {"eigenvalues_ev", "label_valid_mask", "reference_energy_ev", "original_band_indices_per_k",
                  "band_gap", "band_gap_ev", "provider_band_gap", "provider_vbm", "provider_cbm",
                  "fermi_energy_ev", "prediction", "predictions", "output", "instruction"}


def compact(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def sha256_file(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while chunk := stream.read(16 * 1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def require(condition, message):
    if not condition:
        raise ValueError(message)


def reject_labels(value, location="input"):
    if isinstance(value, dict):
        for key, child in value.items():
            require(key not in FORBIDDEN_KEYS, f"Unexpected label/result field {location}.{key}")
            reject_labels(child, f"{location}.{key}")
    elif isinstance(value, list):
        for child in value:
            reject_labels(child, location + "[]")


def load_sources(index_path, provenance_path):
    require(sha256_file(index_path) == INDEX_SHA256, "Index SHA256 differs from the pinned source")
    require(sha256_file(provenance_path) == PROVENANCE_SHA256, "Provenance ZIP SHA256 differs from the pinned source")
    with index_path.open(encoding="utf-8") as stream:
        index = [json.loads(line) for line in stream if line.strip()]
    with zipfile.ZipFile(provenance_path) as archive:
        prefix = "band_export_sources_20260907/"
        package = json.loads(archive.read(prefix + "package_manifest.json"))
        payload = archive.read(prefix + "provenance/row_sources.jsonl")
    entry = next(item for item in package["files"] if item["path"] == "provenance/row_sources.jsonl")
    require(hashlib.sha256(payload).hexdigest() == entry["sha256"], "Provenance row table hash mismatch")
    require(len(payload) == entry["size_bytes"], "Provenance row table size mismatch")
    provenance = [json.loads(line) for line in payload.splitlines() if line.strip()]
    expected = package["historical_dataset"]
    require(expected["sha256"] == SOURCE_SHA256, "Package describes a different input dataset")
    require(len(index) == len(provenance) == expected["record_count"], "Source row counts disagree")
    require([row["record_number"] for row in index] == list(range(1, len(index) + 1)), "Index must be contiguous and 1-based")
    require([row["line_number"] for row in provenance] == list(range(1, len(index) + 1)), "Provenance must be contiguous and 1-based")
    return index, provenance, expected, entry["sha256"]


def build(args):
    started = time.monotonic()
    source, index_path, provenance_path, output = map(Path, (args.source, args.index, args.provenance, args.output))
    output.mkdir(parents=True, exist_ok=True)
    final_db, final_manifest = output / "library.sqlite3", output / "manifest.json"
    require(not final_db.exists() and not final_manifest.exists(), "Output library already exists; choose a new output directory")
    before = source.stat()
    index, provenance, expected, rows_hash = load_sources(index_path, provenance_path)
    require(before.st_size == expected["size_bytes"], "Source file size mismatch")
    token = uuid.uuid4().hex
    temporary = output / f".library-{token}.sqlite3.building"
    temporary_manifest = output / f".manifest-{token}.json.building"
    counters = {key: Counter() for key in ("input_schema", "spin_representation", "spin_orbit", "noncollinear",
                "spin_orbit_known", "noncollinear_known", "energy_reference", "target_kind", "n_kpoints_buckets",
                "provenance_kind", "normalization_errors")}
    n_k_min = None
    n_k_max = 0
    n_k_total = 0
    max_atoms = 0
    input_total_bytes = 0
    compressed_input_bytes = 0
    source_digest = hashlib.sha256()
    row_count = 0
    matchable_count = 0
    offset = 0
    database = None
    try:
        database = sqlite3.connect(temporary)
        database.executescript("""
            PRAGMA journal_mode=OFF;
            PRAGMA synchronous=OFF;
            PRAGMA temp_store=MEMORY;
            CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE records (
                record_number INTEGER PRIMARY KEY CHECK(record_number > 0),
                mp_id TEXT NOT NULL, source_line INTEGER NOT NULL, source_row_sha256 TEXT NOT NULL,
                structure_key TEXT, composition_key TEXT, pbc_key TEXT, n_atoms INTEGER NOT NULL,
                structure_json TEXT, input_json BLOB NOT NULL, input_sha256 TEXT NOT NULL,
                engine TEXT NOT NULL, engine_verified INTEGER NOT NULL,
                provenance_json TEXT NOT NULL, provenance_verified INTEGER NOT NULL,
                matchable INTEGER NOT NULL, normalization_error TEXT
            );
        """)
        with source.open("rb") as stream:
            while raw := stream.readline(64 * 1024 * 1024 + 1):
                require(len(raw) <= 64 * 1024 * 1024, "JSONL row exceeds the 64 MiB bound")
                row_count += 1
                require(row_count <= len(index), "Source has unexpected additional rows")
                source_digest.update(raw)
                info, evidence = index[row_count - 1], provenance[row_count - 1]
                require(info["byte_offset"] == offset and info["byte_length"] == len(raw), f"Index offsets differ at row {row_count}")
                offset += len(raw)
                line_hash = hashlib.sha256(raw.rstrip(b"\r\n")).hexdigest()
                require(line_hash == evidence["model_row_sha256"], f"MP provenance row hash differs at row {row_count}")
                mp_id = evidence["material_id"]
                require(bool(re.fullmatch(r"mp-\d+", mp_id)), f"Unverified material ID at row {row_count}")
                outer = json.loads(raw)
                require(set(outer) == {"instruction", "input", "output"}, f"Unexpected outer schema at row {row_count}")
                require(isinstance(outer["input"], str), f"Input is not the expected JSON string at row {row_count}")
                input_value = json.loads(outer["input"])
                del outer, raw
                require(set(input_value) == INPUT_KEYS, f"Unexpected model input keys at row {row_count}")
                reject_labels(input_value)
                encoded_input = compact(input_value)
                input_bytes = encoded_input.encode("utf-8")
                input_total_bytes += len(input_bytes)
                input_sha256 = hashlib.sha256(input_bytes).hexdigest()
                compressed_input = encode_input_json(encoded_input)
                require(decode_input_json(compressed_input) == encoded_input, f"Input compression roundtrip failed at row {row_count}")
                compressed_input_bytes += len(compressed_input)
                structure = input_value["structure"]
                n_atoms = len(structure["sites"])
                max_atoms = max(max_atoms, n_atoms)
                normalization_error = None
                fields = {"structure_key": None, "composition_key": None, "pbc_key": None}
                normalized_json = None
                try:
                    normalized = normalize_structure(structure)
                    fields = library_index_fields(normalized)
                    require(fields["n_atoms"] == n_atoms, "Normalized site count changed")
                    normalized_json = compact(normalized)
                except (ValueError, TypeError, KeyError) as error:
                    # Preserve every original input; unsupported/disordered structures cannot auto-match.
                    normalization_error = str(error)
                    counters["normalization_errors"][normalization_error] += 1
                matchable = normalization_error is None
                matchable_count += int(matchable)
                physical = input_value["physical_conditions"]
                spin = physical.get("spin", {})
                spin_mask = physical.get("known_mask", {}).get("spin", {})
                n_k = len(input_value["k_geometry"]["kpoints_fractional"])
                n_k_min = n_k if n_k_min is None else min(n_k_min, n_k)
                n_k_max = max(n_k_max, n_k)
                n_k_total += n_k
                for key, value in (("input_schema", input_value["schema_version"]),
                    ("spin_representation", spin.get("representation")), ("spin_orbit", spin.get("spin_orbit")),
                    ("noncollinear", spin.get("noncollinear")), ("spin_orbit_known", spin_mask.get("spin_orbit")),
                    ("noncollinear_known", spin_mask.get("noncollinear")),
                    ("energy_reference", input_value["band_request"].get("energy_reference")),
                    ("target_kind", input_value["target_kind"]),
                    ("n_kpoints_buckets", "1-128" if n_k <= 128 else "129-256" if n_k <= 256 else "257-512" if n_k <= 512 else "513-1024" if n_k <= 1024 else "1025-2048" if n_k <= 2048 else "2049+"),
                    ("provenance_kind", evidence["selected_source"]["kind"])):
                    counters[key][str(value).lower() if value is None or isinstance(value, bool) else str(value)] += 1
                provenance_value = {
                    "material_id": mp_id, "material_ids": evidence.get("material_ids", [mp_id]),
                    "line_number": row_count, "model_row_sha256": line_hash,
                    "selected_source": evidence["selected_source"], "equivalent_sources": evidence.get("equivalent_sources", []),
                    "verification_scope": "pinned source bytes and archived material-ID/row-SHA mapping",
                    "source_kind": "materials_project", "engine_basis": "archived package declaration: MP VASP band calculations",
                    "engine_verified_per_record": False, "original_qe_input_available": False,
                    "qe_relaxation_verified": False, "structure_stage": "archived model-input geometry; no QE relaxation lineage verified"
                }
                database.execute("INSERT INTO records VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (
                    row_count, mp_id, row_count, line_hash, fields["structure_key"], fields["composition_key"],
                    fields["pbc_key"], n_atoms, normalized_json, compressed_input, input_sha256, "VASP", 0,
                    compact(provenance_value), 1, int(matchable), normalization_error))
                if row_count % 5000 == 0:
                    database.commit()
                    print(json.dumps({"progress": row_count, "total": len(index), "elapsed_seconds": round(time.monotonic() - started, 1)}), flush=True)
        after = source.stat()
        require((before.st_size, before.st_mtime_ns) == (after.st_size, after.st_mtime_ns), "Source changed while building")
        require(row_count == len(index) and offset == expected["size_bytes"], "Source count/byte coverage is incomplete")
        require(source_digest.hexdigest() == SOURCE_SHA256, "Complete source SHA256 mismatch")
        database.executescript("""
            CREATE INDEX records_candidates ON records(composition_key,pbc_key,n_atoms);
            CREATE INDEX records_structure_key ON records(structure_key);
            CREATE INDEX records_mp_id ON records(mp_id);
            CREATE INDEX records_input_sha256 ON records(input_sha256);
        """)
        distinct_inputs = database.execute("SELECT COUNT(DISTINCT input_sha256) FROM records").fetchone()[0]
        distinct_structures = database.execute("SELECT COUNT(DISTINCT structure_key) FROM records").fetchone()[0]
        manifest = {
            "schema_version": "perfumer-material-library-v1", "created_utc": datetime.now(timezone.utc).isoformat(),
            "record_count": row_count, "record_number_basis": "1-based original JSONL line; no records merged or renumbered",
            "source": {"path": str(source.resolve()), "size_bytes": offset, "sha256": source_digest.hexdigest()},
            "source_index": {"path": str(index_path.resolve()), "sha256": INDEX_SHA256},
            "source_provenance": {"path": str(provenance_path.resolve()), "sha256": PROVENANCE_SHA256,
                "member": "band_export_sources_20260907/provenance/row_sources.jsonl", "member_sha256": rows_hash},
            "retained_input_fields": sorted(INPUT_KEYS), "excluded": ["instruction", "output", "reference labels", "computed/predicted band gaps"],
            "input_sha256_serialization": "UTF-8 json.dumps(sort_keys=True,separators=(',',':'),ensure_ascii=False,allow_nan=False)",
            "input_json_bytes": input_total_bytes, "matchable_records": matchable_count,
            "input_storage": {"version": 1, "column": "input_json", "sqlite_type": "BLOB", "codec": CODEC_NAME,
                "magic": "PFI1", "compression_level": 9, "uncompressed_limit_bytes": MAX_INPUT_BYTES},
            "compressed_input_bytes": compressed_input_bytes,
            "unmatchable_records_retained": row_count - matchable_count, "distinct_input_hashes": distinct_inputs,
            "distinct_structure_keys": distinct_structures, "duplicate_inputs_retained": row_count - distinct_inputs,
            "n_atoms_max": max_atoms, "n_kpoints": {"minimum": n_k_min, "maximum": n_k_max, "total": n_k_total},
            "distributions": {key: dict(sorted(value.items())) for key, value in counters.items()},
            "engine": "VASP", "engine_basis": "archived whole-package provenance declaration; not independently reverified for each raw run",
            "original_qe_input_available": False, "qe_relaxation_verified": False,
            "limitations": ["An MP ID is provenance, not a matching key or evidence of experimental synthesis.",
                "Geometry matching does not establish equal electronic settings, k-path, magnetism, or source calculation.",
                "Unknown physical fields and their known_mask values are retained without imputation.",
                "Library geometry does not satisfy this Agent's real QE relaxation/convergence guard.",
                "All structures and distinct input configurations remain separate source records."],
            "builder": {"path": "scripts/build-material-library.py", "sha256": sha256_file(Path(__file__))},
            "elapsed_seconds": round(time.monotonic() - started, 2),
        }
        database.executemany("INSERT INTO metadata(key,value) VALUES (?,?)", [(key, compact(value)) for key, value in manifest.items()])
        database.commit()
        require(database.execute("PRAGMA integrity_check").fetchone()[0] == "ok", "SQLite integrity check failed")
        require(database.execute("SELECT COUNT(*) FROM records").fetchone()[0] == row_count, "SQLite row count mismatch")
        database.close()
        database = None
        manifest["artifact"] = {"path": "library.sqlite3", "size_bytes": temporary.stat().st_size, "sha256": sha256_file(temporary)}
        temporary_manifest.write_text(json.dumps(manifest, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")
        os.replace(temporary, final_db)
        os.replace(temporary_manifest, final_manifest)
        print(json.dumps({"complete": True, "records": row_count, "matchable": matchable_count,
            "database": str(final_db.resolve()), "size_bytes": manifest["artifact"]["size_bytes"],
            "elapsed_seconds": round(time.monotonic() - started, 2)}, ensure_ascii=False), flush=True)
        return manifest
    finally:
        if database is not None:
            database.close()
        # Only this invocation's exact UUID-named incomplete files are removed.
        for own_file in (temporary, temporary_manifest):
            if own_file.exists():
                own_file.unlink()


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True)
    parser.add_argument("--index", required=True)
    parser.add_argument("--provenance", required=True)
    parser.add_argument("--output", default=str(ROOT / "data" / "material-library"))
    build(parser.parse_args())


if __name__ == "__main__":
    main()
