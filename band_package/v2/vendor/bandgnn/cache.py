"""Resumable trusted-local packed tensor cache for complete material graphs.

Shards contain concatenated tensors and per-record offsets, not hundreds of
independent tensor pickles. ``weights_only=True, mmap=True`` makes random records
cheap to access while a bounded shard LRU avoids loading the entire dataset.
Returned tensors are borrowed read-only views: clone before in-place transforms.
"""
from __future__ import annotations

import argparse
from collections import OrderedDict
from concurrent.futures import FIRST_COMPLETED, ProcessPoolExecutor, wait
from contextlib import contextmanager
import hashlib
import json
import multiprocessing
import os
from pathlib import Path
import time

from .data import DataValidationError, double_parse, make_sample, require, apply_input_context


CACHE_VERSION = 1
_WORKER = {}
NODE_FIELDS = ("z", "node_physics")
EDGE_FIELDS = ("edge_vec", "edge_dist")
K_FIELDS = ("k_frac", "k_cart", "path_break_before")
STACK_FIELDS = ("physics", "crystal_system", "lattice", "reciprocal")
ENERGY_FIELDS = ("y", "label_mask", "original_indices")


def _json_hash(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def _file_hash(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(8 * 1024**2), b""):
            digest.update(block)
    return digest.hexdigest()


def _atomic_json(path, value):
    path = Path(path)
    temporary = path.with_name(path.name + f".tmp.{os.getpid()}")
    with temporary.open("w", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, separators=(",", ":"))
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, path)


@contextmanager
def _build_lock(cache_dir):
    stream = (Path(cache_dir) / ".build.lock").open("a+b", buffering=0)
    locked = False
    try:
        stream.seek(0, os.SEEK_END)
        if stream.tell() == 0:
            stream.write(b"\0")
        stream.seek(0)
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise RuntimeError(f"Another cache builder holds {cache_dir}") from exc
        locked = True
        yield
    finally:
        if locked:
            stream.seek(0)
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(stream.fileno(), fcntl.LOCK_UN)
        stream.close()


def _source_stat_matches(data_path, report):
    stat = Path(data_path).stat()
    require(stat.st_size == report["file_size_bytes"] and stat.st_mtime_ns == report["file_mtime_ns"],
            "source changed since audit; refusing graph cache")


def cache_fingerprint(report, schema, normalization, cutoff, shard_size):
    return _json_hash({
        "cache_version": CACHE_VERSION, "source_sha256": report["scanned_bytes_sha256"],
        "source_size": report["file_size_bytes"], "source_mtime_ns": report["file_mtime_ns"],
        "source_records": report["record_count"], "feature_schema": schema,
        "normalization": normalization, "cutoff": float(cutoff), "shard_size": int(shard_size),
        "split": {key: report.get(key) for key in ("seed", "split_fractions", "grouping")},
        "neighbor_graph": "ASE all periodic neighbors within cutoff, no neighbor cap",
    })


def _pack_samples(samples, fingerprint):
    import torch
    packed = {"cache_version": CACHE_VERSION, "fingerprint": fingerprint, "tensors": {}, "rows": []}
    tensors = packed["tensors"]
    offsets = dict(node=0, edge=0, k=0, k_edge=0, channel=0, energy=0)
    for sample in samples:
        n, e, k = sample["z"].shape[0], sample["edge_dist"].numel(), sample["k_frac"].shape[0]
        s, l = sample["channels"].numel(), sample["k_edges"].shape[1]
        row = {"offsets": dict(offsets), "counts": dict(node=n, edge=e, k=k, k_edge=l, channel=s, energy=s*k*12),
               "is_metal": bool(sample["is_metal"]), "channel_ids": sample["channel_ids"],
               "band_ids": sample["band_ids"], "metadata": sample["metadata"],
               "record_number": sample["record_number"], "has_original_indices": "original_indices" in sample}
        packed["rows"].append(row)
        for name in offsets:
            offsets[name] += row["counts"][name]
    for key in NODE_FIELDS + EDGE_FIELDS + K_FIELDS + ("channels",):
        tensors[key] = torch.cat([sample[key] for sample in samples], dim=0)
    for key in STACK_FIELDS:
        tensors[key] = torch.stack([sample[key] for sample in samples])
    tensors["edge_index"] = torch.cat([sample["edge_index"].T for sample in samples], dim=0).contiguous()
    tensors["k_edges"] = torch.cat([sample["k_edges"].T for sample in samples], dim=0).contiguous()
    for key in ("y", "label_mask"):
        tensors[key] = torch.cat([sample[key].reshape(-1) for sample in samples])
    tensors["original_indices"] = torch.cat([
        sample["original_indices"].reshape(-1) if "original_indices" in sample
        else torch.full((sample["y"].numel(),), -1, dtype=torch.long) for sample in samples])
    return packed


def _unpack_sample(shard, local_index):
    row, tensors = shard["rows"][local_index], shard["tensors"]
    offsets, counts = row["offsets"], row["counts"]
    sample = {key: row[key] for key in ("is_metal", "channel_ids", "band_ids", "metadata", "record_number")}
    for names, axis in ((NODE_FIELDS, "node"), (EDGE_FIELDS, "edge"), (K_FIELDS, "k"), (("channels",), "channel")):
        start, end = offsets[axis], offsets[axis] + counts[axis]
        for key in names:
            sample[key] = tensors[key][start:end]
    for key in STACK_FIELDS:
        sample[key] = tensors[key][local_index]
    for key, axis in (("edge_index", "edge"), ("k_edges", "k_edge")):
        sample[key] = tensors[key][offsets[axis]:offsets[axis]+counts[axis]].T
    shape = (counts["channel"], counts["k"], 12)
    start, end = offsets["energy"], offsets["energy"] + counts["energy"]
    for key in ENERGY_FIELDS:
        if key != "original_indices" or row["has_original_indices"]:
            sample[key] = tensors[key][start:end].reshape(shape)
    return sample


def _init_worker(data_path, cache_dir, schema, cutoff, fingerprint):
    import torch
    torch.set_num_threads(1)
    torch.set_num_interop_threads(1)
    _WORKER.update(data_path=data_path, cache_dir=cache_dir, schema=schema,
                   cutoff=cutoff, fingerprint=fingerprint)


def _build_shard(job):
    import torch
    shard_index, records = job
    settings = _WORKER
    path = Path(settings["cache_dir"]) / f"shard_{shard_index:05d}.pt"
    started = time.time()
    samples = []
    with Path(settings["data_path"]).open("rb") as source:
        for record in records:
            source.seek(record["byte_offset"])
            raw = source.read(record["byte_length"])
            require(len(raw) == record["byte_length"], f"short read at record {record['record_number']}")
            _, inp, out = double_parse(raw)
            sample = make_sample(inp, out, settings["schema"], settings["cutoff"])
            sample["record_number"] = record["record_number"]
            samples.append(sample)
    packed = _pack_samples(samples, settings["fingerprint"])
    temporary = path.with_name(path.name + f".tmp.{os.getpid()}")
    with temporary.open("wb") as stream:
        torch.save(packed, stream)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, path)
    meta = {"shard_index": shard_index, "file": path.name, "fingerprint": settings["fingerprint"],
            "records": len(records), "first_record_number": records[0]["record_number"],
            "last_record_number": records[-1]["record_number"],
            "record_numbers_hash": _json_hash([record["record_number"] for record in records]),
            "size_bytes": path.stat().st_size, "sha256": _file_hash(path),
            "elapsed_seconds": time.time() - started}
    _atomic_json(path.with_suffix(".meta.json"), meta)
    return meta


def _valid_existing_shard(cache_dir, shard_index, records, fingerprint):
    path = Path(cache_dir) / f"shard_{shard_index:05d}.pt"
    meta_path = path.with_suffix(".meta.json")
    if not path.exists() or not meta_path.exists():
        return None
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        expected_records = _json_hash([record["record_number"] for record in records])
        if (meta["fingerprint"] == fingerprint and meta["shard_index"] == shard_index
                and meta["records"] == len(records) and meta["record_numbers_hash"] == expected_records
                and path.stat().st_size == meta["size_bytes"] and _file_hash(path) == meta["sha256"]):
            return meta
    except (ValueError, KeyError, OSError):
        pass
    return None


def build_cache(data_path, artifact_dir, cache_dir, *, cutoff=5.0, shard_size=256, workers=8):
    """Build all audited rows, resuming complete checksum-verified shards."""
    data_path, artifact_dir, cache_dir = Path(data_path).resolve(), Path(artifact_dir).resolve(), Path(cache_dir).resolve()
    require(shard_size > 0 and workers > 0 and cutoff > 0, "positive shard_size/workers/cutoff required")
    report = json.loads((artifact_dir / "audit_report.json").read_text(encoding="utf-8"))
    require(report["completed"] and report["full_scan"] and report["error_count"] == 0, "cache requires a complete valid audit")
    _source_stat_matches(data_path, report)
    schema = json.loads((artifact_dir / "feature_schema.json").read_text(encoding="utf-8"))
    normalization = json.loads((artifact_dir / "normalization.json").read_text(encoding="utf-8"))
    records = [json.loads(line) for line in (artifact_dir / "records.jsonl").read_text(encoding="utf-8").splitlines()]
    require(len(records) == report["record_count"], "record index does not cover all audited rows")
    fingerprint = cache_fingerprint(report, schema, normalization, cutoff, shard_size)
    cache_dir.mkdir(parents=True, exist_ok=True)
    with _build_lock(cache_dir):
        state_path, manifest_path = cache_dir / "build_state.json", cache_dir / "manifest.json"
        if state_path.exists():
            existing = json.loads(state_path.read_text(encoding="utf-8"))
            require(existing.get("fingerprint") == fingerprint, "cache directory belongs to another data/schema/cutoff/layout fingerprint; choose a new directory")
        started = time.time()
        state = {"cache_version": CACHE_VERSION, "fingerprint": fingerprint, "completed": False,
                 "records_total": len(records), "records_completed": 0, "workers": workers,
                 "shard_size": shard_size, "cutoff": cutoff, "source": str(data_path),
                 "artifact_dir": str(artifact_dir), "started_unix_time": started}
        _atomic_json(state_path, state)
        shard_metas, pending_jobs = {}, []
        for first in range(0, len(records), shard_size):
            index, chunk = first // shard_size, records[first:first+shard_size]
            meta = _valid_existing_shard(cache_dir, index, chunk, fingerprint)
            if meta is not None:
                shard_metas[index] = meta
                state["records_completed"] += len(chunk)
            else:
                pending_jobs.append((index, chunk))
        state["resumed_shards"] = len(shard_metas)
        _atomic_json(state_path, state)
        print(f"cache build records={len(records)} shards={len(shard_metas)+len(pending_jobs)} resumed={len(shard_metas)} workers={workers}", flush=True)
        try:
            if pending_jobs:
                context = multiprocessing.get_context("spawn")
                with ProcessPoolExecutor(max_workers=workers, mp_context=context, initializer=_init_worker,
                                         initargs=(str(data_path), str(cache_dir), schema, float(cutoff), fingerprint)) as pool:
                    jobs = iter(pending_jobs)
                    futures = {}
                    for _ in range(min(len(pending_jobs), workers * 2)):
                        job = next(jobs)
                        futures[pool.submit(_build_shard, job)] = job[0]
                    while futures:
                        done, _ = wait(futures, return_when=FIRST_COMPLETED)
                        for future in done:
                            index = futures.pop(future)
                            meta = future.result()
                            shard_metas[index] = meta
                            state["records_completed"] += meta["records"]
                            state["elapsed_seconds"] = time.time() - started
                            _atomic_json(state_path, state)
                            print(f"cache records={state['records_completed']}/{len(records)} shards={len(shard_metas)} elapsed={state['elapsed_seconds']:.1f}s", flush=True)
                            try:
                                job = next(jobs)
                            except StopIteration:
                                continue
                            futures[pool.submit(_build_shard, job)] = job[0]
            _source_stat_matches(data_path, report)
            require(sum(meta["records"] for meta in shard_metas.values()) == len(records), "cache is missing records")
            for name, value in (("feature_schema.json", schema), ("normalization.json", normalization), ("audit_report.json", report)):
                _atomic_json(cache_dir / name, value)
            temporary = cache_dir / f"records.jsonl.tmp.{os.getpid()}"
            with temporary.open("w", encoding="utf-8") as stream:
                for position, record in enumerate(records):
                    stream.write(json.dumps({**record, "_cache_shard": position // shard_size, "_cache_local_index": position % shard_size}, separators=(",", ":")) + "\n")
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, cache_dir / "records.jsonl")
            manifest = {**state, "completed": True, "records_completed": len(records),
                        "elapsed_seconds": time.time()-started,
                        "shards": [shard_metas[index] for index in sorted(shard_metas)],
                        "total_tensor_bytes": sum(meta["size_bytes"] for meta in shard_metas.values()),
                        "records_index_sha256": _file_hash(cache_dir / "records.jsonl"),
                        "serialization": "torch.save packed CPU tensors; trusted local cache, weights_only load, memory mapped"}
            _atomic_json(manifest_path, manifest)
            _atomic_json(state_path, {key: value for key, value in manifest.items() if key != "shards"})
            print(f"cache complete rows={len(records)} bytes={manifest['total_tensor_bytes']} elapsed={manifest['elapsed_seconds']:.1f}s", flush=True)
            return manifest
        except BaseException as exc:
            state.update(completed=False, error=f"{type(exc).__name__}: {exc}", elapsed_seconds=time.time()-started)
            _atomic_json(state_path, state)
            raise


class CachedBandDataset:
    """Read-only packed tensor views with a per-worker bounded memory-map LRU."""
    def __init__(self, cache_dir, split="train", cache_shards=4, *, validate_source=True, verify_checksums=False, spin_sidecar=None):
        self.cache_dir = Path(cache_dir).resolve()
        self.artifact_dir = self.cache_dir
        self.manifest = json.loads((self.cache_dir / "manifest.json").read_text(encoding="utf-8"))
        require(self.manifest["completed"] and self.manifest["cache_version"] == CACHE_VERSION, "cache build incomplete or unsupported cache version")
        self.schema = json.loads((self.cache_dir / "feature_schema.json").read_text(encoding="utf-8"))
        self.normalization = json.loads((self.cache_dir / "normalization.json").read_text(encoding="utf-8"))
        self.report = json.loads((self.cache_dir / "audit_report.json").read_text(encoding="utf-8"))
        self.data_path = Path(self.manifest["source"])
        self.cutoff = self.manifest["cutoff"]
        self.fingerprint = cache_fingerprint(self.report, self.schema, self.normalization, self.cutoff, self.manifest["shard_size"])
        require(self.fingerprint == self.manifest["fingerprint"], "cache manifest/schema/normalization fingerprint mismatch")
        if validate_source:
            _source_stat_matches(self.data_path, self.report)
        require(_file_hash(self.cache_dir / "records.jsonl") == self.manifest["records_index_sha256"], "cache record index checksum mismatch")
        self.feature_dims = (self.schema["global"]["dimension"], self.schema["node"]["dimension"])
        self.records = []
        with (self.cache_dir / "records.jsonl").open(encoding="utf-8") as stream:
            for line in stream:
                record = json.loads(line)
                if split == "all" or record["split"] == split:
                    self.records.append(record)
        self.spin_sidecar = Path(spin_sidecar).resolve() if spin_sidecar is not None else None
        self.spin_contexts = None
        self.spin_fingerprint = None
        if self.spin_sidecar is not None:
            audit_dir = self.spin_sidecar.parent
            provenance = json.loads((audit_dir / "input_provenance_report.json").read_text(encoding="utf-8"))
            fingerprints = json.loads((audit_dir / "data_fingerprints.json").read_text(encoding="utf-8"))
            require(provenance.get("status") == "passed" and provenance.get("full_scan") and provenance.get("base_features_exactly_equal"), "spin sidecar requires passed full input/cache provenance audit")
            require(fingerprints["cache_fingerprint"] == self.fingerprint, "spin sidecar bound to different cache")
            require(fingerprints["source_sha256"] == self.report["scanned_bytes_sha256"], "spin sidecar source mismatch")
            require(_file_hash(self.spin_sidecar) == fingerprints["spin_sidecar_sha256"], "spin sidecar checksum mismatch")
            require(_json_hash(json.loads((audit_dir / "spin_mapping.json").read_text(encoding="utf-8"))) == fingerprints["spin_mapping_fingerprint"], "spin mapping fingerprint mismatch")
            require(_json_hash(json.loads((audit_dir / "spin_feature_schema.json").read_text(encoding="utf-8"))) == fingerprints["spin_feature_schema_fingerprint"], "spin feature schema fingerprint mismatch")
            require(_json_hash({key: fingerprints[key] for key in ("source_sha256", "artifact_fingerprint", "cache_fingerprint", "spin_sidecar_sha256", "spin_mapping_fingerprint", "spin_feature_schema_fingerprint")}) == fingerprints["new_data_fingerprint"], "new data fingerprint payload mismatch")
            entries = [json.loads(line) for line in self.spin_sidecar.read_text(encoding="utf-8").splitlines()]
            require(len(entries) == self.report["record_count"], "spin sidecar record coverage mismatch")
            self.spin_contexts = {entry["record_number"]: entry for entry in entries}
            require(len(self.spin_contexts) == len(entries), "duplicate spin sidecar record")
            require(all(record["record_number"] in self.spin_contexts for record in self.records), "split missing input sidecar")
            self.spin_fingerprint = fingerprints["new_data_fingerprint"]
        require(int(cache_shards) >= 0, "cache_shards must be nonnegative; zero means unbounded memory maps")
        self.cache_shards = int(cache_shards)
        self.verify_checksums = verify_checksums
        self._shards = OrderedDict()
        self._pid = os.getpid()

    def __len__(self):
        return len(self.records)

    def __getstate__(self):
        state = dict(self.__dict__)
        state["_shards"] = OrderedDict()
        state["_pid"] = None
        return state

    def _load_shard(self, shard_index):
        import torch
        if self._pid != os.getpid():
            self._shards.clear()
            self._pid = os.getpid()
        if shard_index not in self._shards:
            meta = self.manifest["shards"][shard_index]
            require(meta["shard_index"] == shard_index and Path(meta["file"]).name == meta["file"], "invalid cache shard mapping")
            path = self.cache_dir / meta["file"]
            require(path.stat().st_size == meta["size_bytes"], "cache shard size mismatch; rebuild cache")
            if self.verify_checksums:
                require(_file_hash(path) == meta["sha256"], "cache shard checksum mismatch; rebuild cache")
            shard = torch.load(path, map_location="cpu", weights_only=True, mmap=True)
            require(shard["fingerprint"] == self.fingerprint and shard["cache_version"] == CACHE_VERSION, "cache shard fingerprint mismatch")
            self._shards[shard_index] = shard
            while self.cache_shards and len(self._shards) > self.cache_shards:
                self._shards.popitem(last=False)
        self._shards.move_to_end(shard_index)
        return self._shards[shard_index]

    def preload(self, max_bytes=None, *, touch_pages=False):
        """Retain every shard's memory map; optionally touch its tensor pages.

        Tensor mappings share the OS file cache across workers. This does not
        clone the whole dataset into each process. ``max_bytes`` guards the sum
        of mapped shard sizes; it is not a promise of resident physical RAM.
        """
        import torch
        total = self.manifest["total_tensor_bytes"]
        require(max_bytes is None or total <= max_bytes, f"preload needs {total} mapped bytes, exceeding limit {max_bytes}")
        self.cache_shards = 0
        started = time.time()
        for index, meta in enumerate(self.manifest["shards"]):
            shard = self._load_shard(index)
            if touch_pages:
                with torch.no_grad():
                    for tensor in shard["tensors"].values():
                        stride = max(1, 4096 // tensor.element_size())
                        tensor.reshape(-1)[::stride].sum().item()
            if (index + 1) % 25 == 0 or index + 1 == len(self.manifest["shards"]):
                print(f"cache preload shards={index+1}/{len(self.manifest['shards'])} mapped_bytes={total} elapsed={time.time()-started:.1f}s", flush=True)
        return self

    def __getitem__(self, index):
        record = self.records[index]
        shard_index, local_index = record["_cache_shard"], record["_cache_local_index"]
        sample = _unpack_sample(self._load_shard(shard_index), local_index)
        require(sample["record_number"] == record["record_number"], "cache record/shard alignment mismatch")
        if self.spin_contexts is not None:
            context = self.spin_contexts[record["record_number"]]
            require(context["kpoints"] == len(sample["k_frac"]), "sidecar/input cached k count mismatch")
            require(len(context["channels"]) == len(sample["channels"]), "sidecar/input cached channel count mismatch")
            sample = apply_input_context(sample, context)
        return sample


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", default="band_dataset_merged.jsonl")
    parser.add_argument("--artifacts", default="artifacts/data")
    parser.add_argument("--cache-dir", default="artifacts/graph_cache")
    parser.add_argument("--cutoff", type=float, default=5.)
    parser.add_argument("--shard-size", type=int, default=256)
    parser.add_argument("--workers", type=int, default=8)
    args = parser.parse_args()
    manifest = build_cache(args.data, args.artifacts, args.cache_dir, cutoff=args.cutoff,
                           shard_size=args.shard_size, workers=args.workers)
    print(json.dumps({key: value for key, value in manifest.items() if key != "shards"}, indent=2), flush=True)


if __name__ == "__main__":
    main()
