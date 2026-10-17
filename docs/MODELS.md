# Models, scientific assets, and limits

Scientific assets are external files. Keep them out of Git and verify them against `MODEL_MANIFEST.json`. The application never substitutes an older checkpoint if a path, hash, or architecture is wrong.

| Asset | Default location | SHA256 |
| --- | --- | --- |
| Perfumer-band model v1.0 band checkpoint | `models/Perfumer-band-model.pt` | `46547ea61b910038a5d11e87d60b7695c495542a29b796dc4d4131070afd7101` |
| MACE feature model | `band_package/models/mace_model.model` | `b25e6621e140d565a4796421209ad045259de06bdb5d37009e380064d8091e95` |
| MACE normalization | `band_package/models/mace_norm.npz` | `fcbf2e1d88b33929c48382627a420905b2bf57ee0fa084b0bd473769539a66fc` |
| Relaxation MACE model | `relax_package/models/relax_model.model` | `b25e6621e140d565a4796421209ad045259de06bdb5d37009e380064d8091e95` |

## Obtain and configure the assets

1. Obtain the pinned Perfumer-band model v1.0 checkpoint from the repository owner's approved scientific-asset distribution. Its size is 472,277,751 bytes. There is no newly published checkpoint download in this source update.
2. Authorized users can obtain the matching MACE files from the existing `perfumer-agent-v1.1.0.zip` asset on the [historical v1.1.0 release](https://github.com/NewtonLi233/perfumer-agent/releases/tag/v1.1.0), or reuse verified copies already installed locally. Extract only the three MACE asset paths listed above into the new source checkout. The historical application's band checkpoint has a different hash and must not be reused for this version.
3. Verify downloaded files, for example `Get-FileHash models/Perfumer-band-model.pt -Algorithm SHA256` in PowerShell.
4. For other locations, copy `material-assets.example.json` to the ignored `material-assets.json` and edit paths. Relative paths resolve beside that configuration file. Environment overrides are documented in [INSTALL.md](INSTALL.md).

LLM weights, Ollama, Python/Node runtimes, QE binaries, and SSSP pseudopotentials are separately installed dependencies. The optional input-only material SQLite database and original JSONL are private local assets, not repository downloads.

## Band protocol

The loader uses the checkpoint's `model` branch, strictly matches `split_point`, width 1024, eight layers, cutoff 6 Å, MACE dimension 256, and symmetry features, and takes normalization from that checkpoint. Material-ID lookup weights are forbidden. Provenance records the checkpoint hash, source fingerprints, device, calculation conditions, and geometry fingerprint.

Raw predicted energies are preserved in analysis and CSV/JSON. `vb` is a training reference convention; it does not guarantee that the predicted VBM is exactly zero and does not cause post-processing to shift it. `fermi` is the alternative convention. Twelve slots represent energy rank at each k point, not persistent eigenstate identities. Smoothing connects original samples separately within path segments and does not change scientific values.

Ordinary structure prediction uses a scalar spin channel and unknown values for unspecified conditions. An exact library match may reuse its full original MP/VASP input, known-mask conditions, k path, and supported scalar or collinear channels. It never reads reference outputs. Formula/MP-ID search is not proof of identical geometry. Uploaded geometry takes priority, and QE-verified final geometry cannot be replaced by a different library structure.

## Relaxation protocol

MACE/FIRE uses CPU float64; band inference defaults to CPU float32. Pre-relaxation supports fixed steps or a step budget. The default fixed run performs 100 actual optimizer steps, including when the initial structure already meets the force threshold. AI and QE energy changes are reported separately.

QE performs fixed-cell, non-spin-polarized PBE atomic-position relaxation with scalar-relativistic pseudopotentials. Actual subprocess status, ionic convergence, finite final force, the requested force threshold, cancellation/timeout status, and matching input/output geometry are checked before accepting a relaxed result. Direct predictions explicitly identify unrelaxed input geometry.

This version does not implement magnetic-ground-state search, explicit SOC, variable-cell optimization, or QE band calculations. Predictions do not establish physical accuracy for unseen geometries. Previously observed training-corpus examples are not a held-out generalization benchmark. GPU production inference, full monolayer end-to-end scientific validation, and simultaneous independent QE jobs were not newly validated in this publication.
