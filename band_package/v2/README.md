# Perfumer-band model inference snapshot

This directory contains the exact inference dependencies from the user-provided
`Perfumer_main_step104000/model_code` package. Although that package names an
older checkpoint step, these source files and the frozen feature schema match
the SHA-256 fingerprints embedded in the supplied version 2.0 `best.pt` at step
367308. The selected checkpoint SHA-256 is
`8899493b0973672be1e5d85dbc6441061134c18576d25591385170d156d1f13f`.

`SOURCE-MANIFEST.json` records each original source checksum and the feature
schema checksum. Source bytes are preserved, including line endings. The
application additionally verifies them against the checkpoint before inference.
No training records, labels, material corpus, optimizer execution, or training
jobs are needed or loaded. Training/cache helper definitions are retained only
to preserve the original module import graph; inference invokes their explicit
input-only encoder and forward allowlist.

The model is `PeriodicNQSBandModel` with `hermitian_joint` head and
`fixed_global_rank_6plus6_v1` contract. Each channel requests 12 consecutive,
positive, one-based global energy ranks and an explicit reference convention.
The 92 global and 115 node features use `feature_schema.json`; MACE descriptors
and the older split-point normalization are not used. The architecture and
frozen feature schema are updated with the application, not by downloaded
checkpoint code. Only compatible, signed data-only checkpoint updates may be
selected through the desktop updater.

The application's adapter lives in `agent/perfumer/python/band_infer.py` and
`band_input_v2.py`. The small `examples/band-v2/WSe2-request.json` fixture is the
input-only three-atom example from the same supplied model package; it contains
no target eigenvalues, band-gap labels, or numerical DFT reference energies.
Python/PyTorch/NumPy/ASE dependencies retain the notices shipped with Perfumer.
