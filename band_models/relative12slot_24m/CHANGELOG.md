# Component changelog

## 1.0.0 — imported 2026-11-02

First Git version of the verified 2026-11-02 24.31M relative-12slot package. Tag: `band-relative12slot-24m-v1.0.0`. Commit timestamps describe the actual import, not an invented historical release. Imported source bytes are unchanged; repository documentation, integrity checks and a local-path configuration helper are added.

Known import-time limitation: the current Windows CPU acceptance rerun crashes in PyTorch backward; original CPU/CUDA passing reports are retained as historical evidence. See `VALIDATION.md` and `reports/import_cpu_runtime.json`. This tag is a source snapshot, not a claim of current training convergence or runtime acceptance.

| Aspect | Recorded predecessor | This source release |
| --- | --- | --- |
| Source | `periodic_hermitian_jointloss_20261029` | verified `perfumer_relative12slot_24m_20261102` delivery |
| Query request | absolute band-rank conditioning | task kind plus periodic first-K metal anchor; nonmetal anchor zero |
| Contract | legacy absolute-index schema | `relative-12slot-v1`, fixed full-path 12 slots |
| Retained structure | periodic messages, query-to-atom attention, joint Hermitian head, structural auxiliary | same architecture family; main 24,175,991 + auxiliary 131,713 parameters |
| Loss | fixed-rank composite loss | relative-slot adaptation; composite loss mathematics retained as documented by source_origin |
| Data/split | old run's dataset and partition | new 126,824-record source; composition-family split; all distinct labels retained; TRAIN-only fit |
| Checkpoint | legacy run checkpoints | fresh initialization; legacy resume rejected |

Predecessor provenance is supported by the five exact upstream file hashes in `reports/original/source_origin.json`, rechecked at import. No historical Git release or unrecorded validation is asserted for the predecessor. Old checkpoint files remain at their original locations and are not part of this repository import. Scores from different data/split contracts must not be compared directly.

The 8.89M configuration, later throughput optimizations, monitor application and prediction archives are outside this release. The preserved original package manifest mentions an excluded 8M handoff; this does not include or release that model.
