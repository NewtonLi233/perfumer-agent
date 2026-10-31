# Internal electronic request metadata

`decisions.sqlite3` is a compact derivative of the user-provided
`merged_training_fixed_index_v1_20261028.jsonl`. The source and offset-index SHA-256 digests,
record counts, build-script digest, and database digest are in `manifest.json`.
Schema `perfumer-electronic-prior-v3` indexes 113,318 supported records from
114,852 source records; 1,534 records with unsupported or unknown physics are
excluded, not removed as duplicates. The compact database contains 58,585,088
bytes with SHA-256 `a2acbf1a95f94deaf29778ccc68969ef70d0ea4697b8ef9c448a54d439a32e1e`.
The database contains no source instructions, crystal coordinates, k-point
paths, eigenvalues, reference energies, or band-gap labels.

Its 28,713 input-only training-condition templates cover all 113,318 indexed
records. This build has zero rejected template projections and zero removed
known fields. These templates describe the model's target training protocol;
they are not the actual settings used by a QE relaxation. A template can be
carried through a verified original-to-final relaxation lineage only when it is
unique and compatible. Conflicting templates are not selected arbitrarily;
consistent source electron-count/spin conditions and reference remain separate
from an estimated window when source rank requests disagree.

Exact matching hashes the full-precision numeric lattice, periodic fractional
coordinates, atom order, and conditions. It accepts only a unique compatible
decision. Explicit model request parameters take priority. QE supplies the
verified final geometry and keeps its own UPF counts and conditions as separate
evidence; QE electron counts, occupied ranks and reference do not directly replace
the training basis. No exact rank offset is inferred from an electron-count
difference. Inherited source evidence does not claim that the final relaxed
geometry is an exact database match.

Declared fixed global ranks are checked against their aliases, index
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
