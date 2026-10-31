# Internal electronic request metadata

`decisions.sqlite3` is a compact derivative of the user-provided
`merged_training_fixed_index_v1_20261028.jsonl`. The source and offset-index SHA-256 digests,
record counts, build-script digest, and database digest are in `manifest.json`.
The database contains no source instructions, crystal coordinates, k-point
paths, eigenvalues, reference energies, or band-gap labels.

Exact matching hashes the full-precision numeric lattice, periodic fractional
coordinates, atom order, and conditions. It accepts only a unique compatible
decision. Explicit request parameters and matching verified QE evidence take
priority. Declared fixed global ranks are checked against their aliases, index
basis, selected boundary and sorting provenance metadata. Older native columns,
when present, supply only an explicitly estimated rank window. Source metadata
does not independently establish the prediction's occupations or physical gap.
Metallic windows additionally require the same first k point. No source
spectrum is used as a prediction.

Formula priors provide only the reference type, using at least three distinct,
unanimous geometries from
scalar, no-Hubbard records within one pseudopotential and electron-count group.
They do not transfer geometry, spin ground states, electron counts, or band
ranks to another phase. Missing, incompatible, ambiguous, or damaged metadata
falls back to the automatic estimated request policy without a user prompt.

The application reads this asset offline and read-only. It is not a user-facing
library, an additional model, or a replacement for neural inference. Packaging
this metadata derivative was explicitly authorized by the source owner.
