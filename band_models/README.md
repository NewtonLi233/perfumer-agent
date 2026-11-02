# Band model source versions

This directory versions standalone Band training packages separately from the Perfumer desktop application and its deployed inference weights.

| Component | Source date | Parameters | Contract | Git tag |
| --- | --- | ---: | --- | --- |
| [relative12slot_24m](relative12slot_24m/README.md) 1.0.0 | 2026-11-02 | 24,307,704 including structural auxiliary | relative-12slot-v1 | `band-relative12slot-24m-v1.0.0` |

The first import includes only the verified 24.31M package, as requested. Earlier absolute-index code is documented as provenance; smaller model experiments are outside this import. Existing `band_package/`, application code, desktop releases and historical tags remain independent.

Use component-prefixed annotated tags and normal commits. Record the actual import time, original source date, source hashes, dataset identity, configuration, validation scope and checkpoint compatibility for each revision. Do not backdate commits, move published tags or rewrite repository history. Update the component changelog when semantics or execution behavior changes. An import tag identifies source and evidence, not trained weights or measured generalization.

Raw datasets, per-record indices, graph caches, model/optimizer weights, virtual environments, logs and prediction archives stay in private external storage. Before staging a future revision, inspect the exact file list, sizes and credential scan results; `.gitignore` alone is not an upload review.
