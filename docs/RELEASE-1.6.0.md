# Perfumer 1.6.0

This release replaces the band model and lowers the memory a calculation
needs before it can start. The relaxation model, Quantum ESPRESSO, the request
format and stored conversations are unchanged; band results saved by earlier
versions keep the model release they were computed with.

## Perfumer-band model 3.0.0

The bundled band model is now `best.pt` of the round-7 training run
`hermitian_r7_buffer_gate_offset_2x_20261112` at training step 551,592 (epoch
141): the checkpoint the run had selected by its complete validation objective
when it was archived on 17 November 2026.

- Network: width 640 (was 448), eight message layers, 45.5 million parameters.
  The bands at k and −k are equal by construction, the solved matrix has two
  buffer bands on each side of the twelve requested ones, the residual gate is
  learned, a reference-offset head sets the energy zero, and the small
  Hermitian eigenproblem is solved in double precision.
- Training data: 125,153 records, against 108,805 for release 2.0.0. The
  corpus has 130,367 records with its validation and test sets; 27,168 of them
  were added for this round.
- Validation of the training run: mean absolute error 0.237 eV over the twelve
  fixed-rank bands of 2,607 validation materials, each material with equal
  weight. This is the run's own validation figure, not an accuracy statement
  for an arbitrary material.
- The input is unchanged: 92 global and 115 node features in the same fields,
  order and vocabularies, twelve consecutive global energy ranks per spin
  channel and an explicit energy zero. The normalization statistics are those
  of the round-7 training set.
- Identity: release `3.0.0`, compatibility
  `perfumer-band-hermitian-fixed-rank-v3`. Checkpoints of the 2.0.0
  architecture do not load in this application, and a 2.x model update
  downloaded by an earlier version is ignored in favour of the bundled model.

### The installed file

`models/Perfumer-band-model.pt` is 181,990,056 bytes with SHA256
`3711b9c95a1a26425831d71c55c4fd650be15509dd8e124ece46079addbfba3e`. It is the
inference form of the training file `best.pt` (548,162,545 bytes, SHA256
`887b33eb8a2407be3c8abd64f833910b9d330ebb7413601f5467485aa8b7007b`): the same
network weights, without the optimizer moments, the random-number state and
the auxiliary training heads, which inference never reads. The weights have
SHA256 `d89f0b389564fa55fb3b9c73ae7d1601e79f2d55c98f0cf29a9a7ba5e8ec210a`
over their names, types, shapes and values; the file, the source manifest and
the provenance of every result record it. `scripts/export-band-checkpoint.py`
writes this form from a training checkpoint. The loader also accepts a
complete training checkpoint of the same architecture.

### Checks made for this release

- The ten bundled model source files and the feature schema match their
  fingerprints stored in the checkpoint.
- A test sample exported by the training side (record 33 of the frozen test
  export of 15 November) gives a mean absolute error of 0.5001799464225769 eV
  with the bundled sources, the exported weights and the application's PyTorch
  2.5.1: the value recorded independently for `best.pt` with PyTorch 2.8.
- The same k path predicted at k and at −k gives identical energies.
- All 28,713 stored training-condition templates of the internal request
  index are complete supported inputs under the round-7 feature schema. The
  index itself is unchanged: it covers the earlier 114,852-record corpus and
  not the 27,168 records added for round 7.
- Seven materials predicted with releases 2.0.0 and 3.0.0 (band gap in eV):

  | Material | 2.0.0 | 3.0.0 |
  | --- | --- | --- |
  | MoS₂ monolayer | 1.54 | 1.67 |
  | WSe₂ monolayer | 1.79 | 1.53 |
  | GaAs | 0.64 | 0.39 |
  | NaCl | 4.83 | 4.89 |
  | MgO | 4.10 | 4.46 |
  | Ge | 1.77 | metal |
  | Cu | metal | metal |

  These are two model predictions side by side for idealized cells, without a
  reference calculation in this release.

## Memory

Measured on Windows with four threads, with the 3.0.0 band model:

| Calculation | Committed (GiB) | In use (GiB) |
| --- | --- | --- |
| Band prediction, 3 atoms | 0.83 | 0.64 |
| Band prediction, 128 atoms | 0.85 | 0.66 |
| Band prediction, 432 atoms, 300 k points | 0.91 | 0.71 |
| Relaxation model phase, 3 atoms | 0.62 | 0.49 |
| Relaxation model phase, 48 atoms | 0.92 | 0.81 |
| Relaxation model phase, 128 atoms | 1.77 | 1.63 |
| Quantum ESPRESSO, three-atom slab (in WSL) | | 0.46 |

What changed:

- A calculation starts when the memory it keeps in use is free: 0.75 GiB for a
  band prediction and 1.125 GiB for a relaxation, plus a system reserve of 5 %
  of the installed memory (at least 0.5 GiB). Before, 2 GiB and 3 GiB had to be
  free plus a reserve of 10 %. On a 16 GB computer a band prediction now starts
  with 1.55 GB free instead of 3.6 GB, and a relaxation with 1.9 GB instead of
  4.6 GB; on an 8 GB computer with 1.25 GB instead of 2.8 GB, and 1.6 GB
  instead of 3.8 GB.
- A calculation is given a budget of at least 1.25 GiB (bands) or 1.5 GiB
  (relaxation), and a larger one when more memory is free. The budget can
  exceed the free memory that admitted the calculation, because a scientific
  process commits memory it never touches.
- The worker's estimates follow the measurements. The band estimate uses the
  size of the 3.0.0 network. The relaxation estimate is lower for small cells
  and higher for large ones: 0.2 MiB per neighbour pair was measured where
  0.1 MiB was assumed, so a large cell that would have run out of memory during
  the model phase is now refused before it starts.
- A cell that does not fit is refused with both numbers: "needs about 2.20 GB
  of memory; 1.50 GB is available to the calculation", in Chinese and English
  in the interface. The admission message states the free memory needed and the
  free memory found.
- The installed checkpoint is a third of the size of the training file, which
  lowers the peak during loading by about 0.2 GB against loading that file. The
  release is 110 MB smaller on disk than 2.0.0 although the network has 1.9
  times the parameters.
- The worker's numpy and scipy thread pools are limited to one thread each.
  They reserved about 32 MB per thread, 0.19 GiB in all; the models compute on
  PyTorch's own four threads as before.

Not changed: the Quantum ESPRESSO estimate. It remains the conservative one of
earlier releases (1.2 GiB estimated for a slab that used 0.46 GiB), so a
larger relaxation can still be refused where it would have fitted.

## Checks

- Band predictions for cells of 2, 3, 48 and 128 atoms ran through the service
  with its smallest budget (1.25 GiB) under the job memory limit, and a
  relaxation of a three-atom slab with Quantum ESPRESSO converged with the
  smallest relaxation budget (1.5 GiB).
- `scripts/test-band-v2.py` and `scripts/test-band-autoselect.py` run against
  the real checkpoint when `PERFUMER_BAND_CHECKPOINT` is set; their
  expectations follow the band-gap reporting of 1.5.4.
  `desktop/tests/check-model-update-science.mjs` installs, selects and rolls
  back a signed test release with the new checkpoint.
