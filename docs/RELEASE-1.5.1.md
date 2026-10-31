# Perfumer 1.5.1

Ordinary requests again follow **material → structure checks → prediction → band
plot** without asking the user to enter band indices or choose `vb`/`fermi`.
Explicitly requested relaxation still must finish with verified QE convergence
before prediction. Uploaded geometry and explicit advanced choices retain priority.

The worker supplies the fixed 12-rank model contract internally. It preserves
complete recorded model inputs and uses compatible training-basis evidence from a
compact internal metadata index. After relaxation, source-basis inheritance requires
verified original-to-final geometry lineage; the predicted geometry is the actual
verified QE result. Without reliable source-basis evidence, selection uses the
documented training-PAW estimate instead of QE's occupied-band count.
The index retains 113,318 supported records from the newer 114,852-record fixed-index
source; 1,534 records with unsupported or unknown physics are excluded. It stores
28,713 input-only training-condition templates, covering all indexed records with
no projection rejections or known-field removals in this build. These are model
target conditions, kept separate from actual QE conditions. The index stores
no coordinates, energy arrays or gap labels and has no separate user-facing module. Unique exact
matches preserve audited fixed-rank request metadata separately from legacy native
column estimates. Neither establishes independent occupations or a physical gap.
Restricted unanimous formula consensus supplies only a reference prior. Missing
or ambiguous records fall back without a parameter questionnaire.
The fallback records assumed MP-style PBE PAW electron counts (with a neutral
active-shell fallback), filling/elemental-metal priors and bounded model refinement.
These assumptions do not verify the training or calculation pseudopotentials.
Fermi refinement is limited to three passes and a two-rank adjustment around the
estimated electron boundary. An initial VBM-reference pass may precede it, for
at most four inference passes total; no additional final rerun is performed.
Low-rank clipped windows retain their filling-based reference and record uncertainty.
Each generated candidate is resolved separately. The model weights
remain Perfumer-band model 2.0.0 and Perfumer-relax model 1.0.0.

QE keeps its own actual UPF counts and conditions for relaxation. Its electron
count, occupied ranks and reference never directly overwrite the model request.
Result details separately show model request electrons, actual QE electrons and
the basis evidence. No exact rank offset is inferred from their electron-count
difference, and verified QE geometry does not establish compatible model counting.
Explicit known fields in unknown or zero-training-count dimensions fail preflight
before model loading. This repairs out-of-range feature input without clipping
or rescaling scientific output.

The actual selected ranks, reference, policy, evidence and assumptions remain in
expandable result details and downloads. Automatic selection is not independent
proof of occupations, a physical band gap or metallicity. Unverified metrics stay
null and cannot become eligible physical-target scores. Raw prediction samples
remain unchanged.

Exports and re-exports also retain the actual fixed-rank labels, spectral contract
and automatic-selection provenance instead of reverting to legacy slot semantics.

Cumulative usage now appears at the **upper right beneath the header**. Narrow
windows reserve a top row so the panel does not cover messages or the composer.
Opening Results hides it; closing Results restores it with the same counters.
The 256-request / 800M-token allowance and monochrome continuation button remain.

Scientific regression passed 194 executed tests across 16 groups; one optional
external-corpus class was skipped. UI presentation passed 15 tests. The repaired
ZnSe, MgO and Ge workflows and their actual application plots preserve separate
model/QE counting bases, raw samples and geometry lineage; Ge retains an estimated
window after conflicting source metadata. A separate GaN case failed QE convergence
and did not proceed to band prediction. These checks do not establish predictive
accuracy. Each build's delivery-directory acceptance report records the complete
JavaScript run and installer checks; source regression does not replace that
acceptance. See [VALIDATION.md](VALIDATION.md) for evidence. The historical
[1.5.0 release notes](RELEASE-1.5.0.md) remain unchanged.
