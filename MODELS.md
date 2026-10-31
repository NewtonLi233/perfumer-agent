# Models, scientific assets, and limits

The desktop installer includes the two verified scientific assets below. Git contains source and small examples; weights and runtimes remain external. Public names are **Perfumer-band model** and **Perfumer-relax model**; versions are recorded separately in provenance.

| Asset | Source default path | Bytes | SHA256 |
| --- | --- | ---: | --- |
| Perfumer-band model (2.0.0) | `models/Perfumer-band-model.pt` | 291886487 | `8899493b0973672be1e5d85dbc6441061134c18576d25591385170d156d1f13f` |
| Perfumer-relax model (1.0.0) | `models/Perfumer-relax-model.model` | 44431951 | `b25e6621e140d565a4796421209ad045259de06bdb5d37009e380064d8091e95` |

Obtain these assets through the repository owner's approved distribution or reuse copies that match these hashes. The desktop and source share these canonical weight paths. Other source paths can be configured in an ignored `material-assets.json` copied from the example. Old band weights must never be substituted.

## Band 2.0 input and inference

The checkpoint uses a periodic Hermitian joint head with width 448, eight layers, a 5 Å cutoff, 92 global features and 115 node features. The included model implementation, feature schema and fixed-band contract match the source SHA256 fingerprints embedded in the checkpoint. It does not use MACE descriptors, material-ID lookup weights or the former MACE normalization NPZ.

Each spin channel requests 12 consecutive, positive, one-based **global energy ranks**, fixed across the full k path. A scalar channel or a collinear up/down pair is supported. These are energy ranks, not tracked eigenstate identities or a moving Fermi window. Supply `requested_band_indices`, the energy reference and any known physical conditions, or use a validated full v2 JSON input. The application must not derive electron counts, occupations or these ranks from the chemical formula. Missing or conflicting information is reported before inference.

The two reference conventions are shared VBM zero and Fermi zero. Raw predicted energies are retained in scientific JSON/CSV; display interpolation does not change those samples. A gap between requested ranks does not independently establish a physical band gap, a metallic classification or a known occupancy. Geometry, requested ranks, reference, conditions, checkpoint identity and architecture provenance are retained with results.

Uploaded geometry takes priority. Library search by formula or material ID is not proof of identical geometry. Older library inputs lacking the new fixed-rank contract require explicit compatible inputs; reference output labels must never be used to infer missing input values. The bundled v2 examples illustrate the input contract without a private material corpus.

## Relaxation and limits

Perfumer-relax model uses MACE/FIRE on CPU float64. The fixed-step default performs 100 optimizer steps. The band model uses CPU float32. Their energy references and version histories remain independent.

QE remains a separately installed dependency. The existing workflow performs fixed-cell, non-spin-polarized PBE relaxation without explicit SOC. It verifies process status, convergence, finite final force and geometry before accepting a relaxed result. It does not perform QE band calculations or search magnetic ground states. Direct band prediction labels unrelaxed geometry.

Successful model loading or a finite inference result does not establish predictive accuracy on unseen materials. This release is not a held-out scientific accuracy benchmark. Keep original structures and provenance when comparing or sharing results.
