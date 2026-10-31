# Perfumer 1.5.0 validation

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
