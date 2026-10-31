# Perfumer 1.5.2 standard-input validation

The reported WSe2 example exposed a missing-input defect: automatic selection
used 24 electrons to choose ranks 7–18, but the physical-condition tensor did not
receive that count. The old request was reproduced independently. Keeping the
same structure and checkpoint, the standard-input constructor now produces
energies from -5.127907 to 8.873460 eV and a model band separation of 1.641204 eV.

Real-checkpoint checks cover that original user structure, Si, SiGe and Ge2.
Automatic inference exactly matches replay of its complete standard input.
Virtual compositions encode 8/18/28 electrons independently. The complete
training WSe2 example input and output remain unchanged. The actual Electron
renderer preserves all 720 WSe2 samples and shows the direct model summary;
four screenshots were reviewed.

Desktop checks pass 84 tests. The final scientific suite passes 18 groups and
220 tests, including partial condition completion, encoder values, explicit
request preservation, source-condition compatibility, monolayer preparation
boundaries, candidates and verified relaxation lineage. No model weights or
frozen model/encoder files were modified. Existing user files were read-only.

The build's delivery report records the final business regression, source archive,
package hashes and isolated extracted-program checks. Evidence is stored in the
release directory, including `standard-input/validation.json`,
`standard-input/ui/render-results.json` and `science-final.log`.

## Historical 1.5.1 validation and delivery evidence

These checks ran in an isolated 1.5.1 Windows checkout without writing to the
active installation or user profile.

- Desktop unit/integration suite: 84/84 passed; the tested desktop source remained
  unchanged during the scientific transition repair (`desktop-final.log`).
- Final Python scientific regression: 16 groups / 194 executed tests passed,
  including training-basis selection, charge boundaries, lineage, condition
  templates, QE evidence and actual checkpoint inference (`science-final.log`).
  One optional installed-corpus class was skipped because its external fixture
  was not supplied; it is not included in the 194 executed tests.
- Basis-provenance UI presentation: 15/15, including separate model request and
  actual QE counts/conditions in both languages, unchanged spectra and historical
  results without fabricated lineage (`ui-basis-provenance.log`).
- Band display: 19/19; band analysis: 11/11. Context-management checks passed with
  the revised system prompt and tool schemas.
- Real Electron history/usage checks: 7/7. The upper-right dock was measured at
  1440, 1100, 760 and 420 px window widths, with no message/composer overlap.
  Results hide/show, saved counters, explicit continuation and restart passed.
  All six English/Chinese welcome actions request a plot without a technical
  questionnaire. Wide and narrow screenshots were visually inspected.
- Changed JavaScript syntax and Git whitespace checks passed.

The history/usage checks used a local fixture. Separate real AI-relaxation/QE/band
runs from the newer 114,852-record source verified the repaired transition for:

| Material / source record | Model request electrons | Actual QE electrons | Selected global ranks |
| --- | ---: | ---: | --- |
| ZnSe / 3149 | 18 | 26 | 4–15 |
| MgO / 16742 | 14 | 8 | 2–13 |
| Ge / 110616 | 28 | 28 | 9–20, estimated after conflicting source windows |

The independent pipeline evidence is `fullflow-summary-training-basis.json`.
ZnSe and MgO retain their training request basis through verified geometry
lineage. Ge preserves the source conflict and uses the recorded bounded estimate;
equal electron counts do not establish cross-pseudopotential equivalence.

Actual production Electron rendering of these final three results passed, with
12 curves over 60 k points and all 720 original nodes per case preserved exactly.
The displayed model/QE counts, separate conditions and lineage matched the source
JSON. Results/dock visibility and unchanged scientific-file hashes passed. Nine
screenshots were visually inspected (`app-render-training-basis/render-results.json`).
This renderer performed no scientific/API calls or external requests. These are
contract, workflow and presentation checks, not a held-out accuracy benchmark.

GaN / 40034 remains a separate failed diagnostic: QE did not reach verified
ionic/electronic convergence, with final force 0.070857 eV/Å above the 0.05 eV/Å
target. Band prediction was blocked; it is not counted among the three successes.

Earlier GaAs/Ge/NaCl checks covered rendering/data preservation only. Superseded
ZnSe output exposed a `basis_mismatch` (training Ne=18 / ranks 4–15 replaced by
QE Ne=26 / ranks 8–19), and earlier untrained-feature diagnostics produced invalid
energy scales. Those outputs and their installer candidate remain diagnostic
evidence and do not count as acceptance of the repaired scientific contract.

Each build's delivery-directory acceptance report records the complete JavaScript
suite exit status, scientific evidence, installer extraction and installed
UI/runtime behavior. This source summary does not claim build-specific installer
checks passed and does not replace that report. Scientific weights are unchanged;
source checks alone do not establish scientific accuracy or fresh-machine behavior.

## Previous release: 1.5.0

The following retained evidence applies to 1.5.0, not to a completed 1.5.1 package:

Validation ran on Windows x64 in an isolated release checkout and temporary
profiles on 2026-10-31. The active installation and original user data were not
used as writable test targets.

- 84 desktop unit/integration tests passed, including native hidden-console WSL
  bootstrap, durable installation receipts, settings, profiles and model updates.
- All 57 application regression groups passed, including the real v2 worker
  boundary, API protocols, token budgets, history, cancellation and file isolation.
- Nine scientific regression groups passed (114 unittest cases reported; the
  optional installed private-corpus integration is skipped without its fixture).
- The actual band checkpoint produced finite ordered output of shape 1 x 77 x 12
  for the supplied input-only WSe2 example. Its 924 values exactly matched the
  original model package's reference program: maximum difference 0.0 eV. This is
  inference equivalence, not an independent predictive-accuracy benchmark.
- Actual signed synthetic band-update download, strict model validation,
  restart selection, prediction, rollback and invalid-checkpoint rejection passed.
- Electron setup checks (9) and history/budget checks (6) passed. Actual v2 result
  rendering retains the raw samples, labels requested ranks, avoids unsupported
  physical-gap claims, and hides the floating dock while Results is open.
- Sage-A1.5 protocol tests cover streaming reasoning, tool continuation, usage,
  saved-key destination boundaries and context metadata. Provider responses were
  mocked; a live account API key was not supplied for these checks.

The release delivery report records verification of the final installer's
extracted resources, source commit, first launch and isolated scientific runtime.
PACKAGED-FILES.json binds each bundled resource to its hash and build commit.
MODEL_MANIFEST.json and SCIENCE-BUNDLE.json record scientific identities.

No real LLM or QE research jobs were submitted. WSL tests exercised actual native
process/console behavior with a harmless fixture, not installation on a clean
Windows VM. Real fresh-machine UAC, downloads and reboot acceptance remain
unverified. The installer has no Authenticode signature. Original configurations,
sessions and scientific data remain unchanged.
