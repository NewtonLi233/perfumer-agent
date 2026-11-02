# Validation and provenance

The imported reports describe checks completed before Git import on 2026-11-02. They are preserved byte for byte under `reports/original/`; they are not presented as new GPU runs or as trained-model generalization results.

| Evidence | Recorded result | Scope |
| --- | --- | --- |
| `acceptance_cpu.json` | passed; 24,307,704 parameters | full model; four real metal/nonmetal, one/two-channel records; labels/masks/K equality; input isolation; periodicity; query order/subset/chunks; Hermitian eigenvalues; finite gradients and AdamW update |
| `acceptance_cuda.json` | passed on RTX 3060 Ti, torch 2.6.0+cu124 | same full-model checks; largest recorded invariance error below 2.7e-6 eV; no production weights |
| `end_to_end.json` | passed; max resumed parameter difference 1.308094681462535e-7 | 12-record fixture; width 64 / two layers to exercise prepare, cache, Windows workers, resume, full fixture VAL and prediction; not a 24M convergence test |
| `cuda_trainer_smoke.json` | passed, two updates / 64 samples | unmodified 24M config apart from run directory and update limit; four workers; startup timing is not a throughput benchmark |

At import, all 33 entries of the original package manifest were compared with the local delivered files, including the excluded 40MB row index. The five upstream hashes in `source_origin.json` matched the predecessor files. The 31 selected source/config/report/metadata files were copied to an isolated checkout and hashed again. Mapping, byte counts and original filesystem modification times are in `reports/import_provenance.json`; filesystem times are observations, not proof of authorship or historical Git revisions.

The 16.76GB raw JSONL was not rehashed during import. Its recorded checksum and byte count come from the original verified prepared manifest; a new preparation run verifies the checksum again. The reference metadata is evidence, not a complete usable prepared cache.

New import-only checks are recorded separately in `reports/import_checks.json`: source SHA256 integrity, Python/JSON syntax, full parameter count on CPU and the local configuration helper. Repository staging, size and credential review is recorded separately in `reports/import_review.json`.

**Current CPU acceptance rerun failed.** In an isolated copy, the unchanged `tests/acceptance.py --device cpu` reached `loss.backward()` (line 105), then the local torch 2.6.0+cu124 process terminated with Windows access violation `0xC0000005`. Four isolated attempts, including removing thread environment overrides and disabling autograd multithreading, failed at the same stage. The cause is unresolved. `reports/import_cpu_runtime.json` records this separately; no successful current acceptance report was generated. The source import is faithful, but historical passing reports do not establish that the current runtime passes. Validate in the intended environment before starting a new training run.

GPU work, full training and dataset-wide accuracy evaluation are not performed for this import. No dependency, process or checkpoint in the live training environment was modified. The later small-model performance and Windows retry reports do not apply to this frozen 24M package.
