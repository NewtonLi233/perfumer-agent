# Perfumer 1.5.1 source validation and delivery evidence

The following source checks ran in the isolated 1.5.1 Windows checkout on
2026-10-31. They did not write to the active installation or user profile.

- Final desktop unit/integration suite: 84/84 passed (`desktop-final.log`).
- Final JavaScript application regression: all 57 groups passed
  (`release-final.log`).
- Final Python scientific regression: 12 groups / 153 cases passed, including
  automatic selection, QE evidence and electronic-prior checks
  (`science-final.log`).
- UI presentation: 14/14, including automatic-selection provenance without
  upgrading estimated quantities to verified physical gaps.
- Band display: 19/19; band analysis: 11/11; material/result identity: 8/8.
- Context-management suite passed with the updated system prompt and tool schemas.
- Real Electron history/usage checks: 7/7. The upper-right dock was measured at
  1440, 1100, 760 and 420 px window widths, with no message/composer overlap.
  Results hide/show, saved counters, explicit continuation and restart passed.
  All six English/Chinese welcome actions request a plot without a technical
  questionnaire. Wide and narrow screenshots were visually inspected.
- Changed JavaScript syntax and Git whitespace checks passed.

These history/usage checks used an isolated local fixture. A separate production
Electron rendering check loaded the completed real AI-relaxation/QE/band results
for GaAs, Ge and NaCl from the earlier 68,974-record source. All three showed
12 curves over 60 k points, with all 720 raw nodes per case preserved exactly.
Automatic-selection evidence, two relaxation stages, recorded QE convergence,
Results/dock visibility and unchanged source JSON hashes passed. Nine screenshots
were visually inspected. The renderer started no model/API/scientific jobs and
made no external requests. Corrected final band results were used; the earlier
out-of-range feature-input diagnostics were retained separately and rejected.
This check does not validate the decision index built from the newer 114,852-record
source or establish predictive accuracy.

Each build's delivery-directory acceptance report records checks against the
newer index, complete scientific workflows, installer extraction and installed
UI/runtime behavior. This source summary does not claim those build-specific
checks passed and does not replace that report. Scientific weights are unchanged;
source checks alone do not establish scientific accuracy or fresh-machine
installation behavior.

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
