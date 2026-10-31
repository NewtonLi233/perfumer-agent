"""Verify the cached query domain before using the finite Hermitian spectrum head."""
from __future__ import annotations

import hashlib
import json
import math
from pathlib import Path


def file_sha256(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(8 * 1024**2), b""):
            digest.update(block)
    return digest.hexdigest()


def _finite_nonnegative(value, name):
    if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
        raise ValueError(f"{name} must be a finite nonnegative number")
    return float(value)


def validate_hermitian_query_domain(config, prepared_dir, manifest):
    """Require audited zero momentum on every nonperiodic axis.

    The older preparation format stores this audit in its manifest.  The merged
    cache needs a separate, immutable, geometry-only receipt; never infer zero
    from an absent field or from a few sampled training records.
    """
    if "max_abs_nonperiodic_q" in manifest:
        maximum = _finite_nonnegative(manifest["max_abs_nonperiodic_q"],
                                      "manifest max_abs_nonperiodic_q")
    else:
        audit_path = config.get("hermitian_query_audit_path")
        digest = config.get("hermitian_query_audit_sha256")
        if not isinstance(audit_path, str) or not isinstance(digest, str):
            raise ValueError("Missing Hermitian query-domain audit path and SHA256")
        audit_path = Path(audit_path)
        if file_sha256(audit_path) != digest:
            raise ValueError("Hermitian query-domain audit checksum mismatch")
        audit = json.loads(audit_path.read_text(encoding="utf-8"))
        if type(audit.get("version")) is not int or audit["version"] != 1:
            raise ValueError("Unsupported Hermitian query-domain audit version")
        if audit.get("kind") != "hermitian_cached_query_domain":
            raise ValueError("Wrong Hermitian query-domain audit kind")
        prepared = Path(prepared_dir).resolve()
        if not isinstance(audit.get("prepared_dir"), str) or Path(audit["prepared_dir"]).resolve() != prepared:
            raise ValueError("Hermitian audit belongs to a different prepared directory")
        bindings = {"manifest_sha256": "manifest.json", "records_sha256": "records.jsonl",
                    "split_manifest_sha256": "split_manifest.jsonl"}
        for key, name in bindings.items():
            if audit.get(key) != file_sha256(prepared / name):
                raise ValueError(f"Hermitian audit data binding changed: {name}")
        if audit.get("cache_fingerprint") != manifest["fingerprint"]:
            raise ValueError("Hermitian audit cache fingerprint changed")
        for key, expected in (("checked_records", manifest["records"]),
                              ("checked_shards", len(manifest["shards"]))):
            if type(audit.get(key)) is not int or audit[key] != expected:
                raise ValueError(f"Incomplete Hermitian query-domain audit: {key}")
        for key in ("cache_sha256_verified", "query_values_finite", "pbc_valid", "geometry_only"):
            if audit.get(key) is not True:
                raise ValueError(f"Hermitian query-domain audit failed: {key}")
        if audit.get("labels_inspected") is not False:
            raise ValueError("Hermitian query-domain audit must be geometry-only")
        maximum = _finite_nonnegative(audit.get("max_abs_nonperiodic_q"),
                                      "audit max_abs_nonperiodic_q")
    if maximum > 1e-7:
        raise ValueError("Hermitian Fourier head requires zero momentum in nonperiodic directions")
    return maximum
