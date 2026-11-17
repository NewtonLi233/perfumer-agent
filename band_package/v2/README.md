# Perfumer-band model inference snapshot

This directory contains the inference dependencies of Perfumer-band model
release 3.0.0, taken from the source snapshot of the round-7 training run
`hermitian_r7_buffer_gate_offset_2x_20261112`. Every source file and the frozen
feature schema match the SHA-256 fingerprints embedded in that run's `best.pt`
at training step 551,592 (epoch 141).

`SOURCE-MANIFEST.json` records each source checksum, the feature schema
checksum, the installed checkpoint and the training checkpoint it was written
from. Source bytes are preserved, including line endings. The application
verifies them against the checkpoint before inference. No training records,
labels, material corpus, optimizer execution or training jobs are needed or
loaded. Training and cache helper definitions are kept only to preserve the
original module import graph; inference calls the input-only encoder and the
forward pass.

The installed checkpoint, `models/Perfumer-band-model.pt` with SHA-256
`3711b9c95a1a26425831d71c55c4fd650be15509dd8e124ece46079addbfba3e`, is the
inference form of the training file (SHA-256
`887b33eb8a2407be3c8abd64f833910b9d330ebb7413601f5467485aa8b7007b`). It holds
the same network weights (SHA-256 over names, types, shapes and values:
`d89f0b389564fa55fb3b9c73ae7d1601e79f2d55c98f0cf29a9a7ba5e8ec210a`) without the
optimizer moments, random-number state and auxiliary training heads.
`scripts/export-band-checkpoint.py` writes it from a training checkpoint.

The model is `PeriodicNQSBandModel` with the `hermitian_joint` head and the
`fixed_global_rank_6plus6_v1` contract: width 640, eight message layers, real
time-reversal gauge (`tr_numerics.py`), two buffer bands on each side of the
twelve requested ones, a learned residual gate, a reference-offset head and a
complex128 eigensolver for the 16x16 matrix. Each channel requests 12
consecutive, positive, one-based global energy ranks and an explicit reference
convention. The 92 global and 115 node features use `feature_schema.json`; the
fields, their order and their vocabularies are those of release 2.0.0, with
normalization statistics fitted on the round-7 training set. MACE descriptors
are not used. The architecture and the frozen feature schema are updated with
the application, not by downloaded checkpoint code. Only compatible, signed,
data-only checkpoint updates can be selected through the desktop updater.

The application's adapter lives in `agent/perfumer/python/band_infer.py` and
`band_input_v2.py`. The directory keeps its name `v2` because the request
format (the fixed-rank v2 input) is unchanged. The small
`examples/band-v2/WSe2-request.json` fixture is an input-only three-atom
example; it contains no target eigenvalues, band-gap labels or numerical DFT
reference energies. Python, PyTorch, NumPy and ASE retain the notices shipped
with Perfumer.
