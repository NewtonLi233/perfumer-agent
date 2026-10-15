# Validation of the current source snapshot

Publication date: 2026-10-15 (Asia/Tokyo). Source: the latest local lr1e4 application. The remote frontend branch was not merged into this snapshot.

## Fresh validation for this publication

- Installed the locked npm dependency graph into the independent checkout: 100 packages.
- Passed **34 application/UI/isolated HTTP suites** through `npm run test:release`, including real SDK request handling with mocked endpoints, native HTTP cancellation/timeouts, repeated-tool-result guards, explicit web authorization/error propagation, 252K configuration/capacity guards, attachment staging, conversation lifecycle, language switching, result ZIP safety, spin plots, and library search/load routing.
- Passed **102 Python logic tests** across seven suites through `python agent/perfumer/scripts/test-science.py`. These cover periodic geometry identity, input compression/digests, formula discovery, library/worker routing, raw prediction export, atomic motion, and QE/model/convergence guards. One optional installed-corpus integration class was skipped because its explicitly supplied external fixture paths were not present.
- Passed JavaScript syntax checks and PowerShell launcher parsing.
- Started the application on an isolated loopback port with a fresh data directory, no model weights, and a credential-free external-endpoint example. Verified the white home page, the single Perfumer title, flat GeSi/Si/Al examples, settings, and no browser console errors. Verified repeated startup recognition and owned-process shutdown. Production services were not restarted or stopped.

Several pre-existing local tests initially assumed an existing workspace, installed material corpus, or machine QE configuration. They were adapted to temporary synthetic fixtures. Mocked scientific tests are not evidence of a new real MACE/QE/inference run. The library tool regression now creates a two-atom synthetic database; no user uploads or corpus rows were copied.

## Prior local scientific evidence (reviewed, not rerun here)

The original local validation reports record a real 27B LLM run on an uploaded Dy hydroxide CIF with a 14-atom cell, producing one spin channel, 60 k points, 12 band slots and a 3.8797 eV predicted gap. The original coordinates remained unchanged and CSV/JSON/ZIP values agreed. No QE, relaxation, or library geometry substitution was performed in that test. The actual predicted VBM was -0.162641 eV; an earlier natural-language claim of automatic VBM zeroing was incorrect and the current prompt/tool descriptions have been corrected.

Prior local evidence also records successful real LLM fetching of the official Materials Project API documentation with actual source links, and actual resident capacity of 258,048 tokens for the application-specific 252K alias. These historical runs are not claimed as newly executed tests of this checkout. Private raw logs, conversations, uploads, and machine paths are deliberately not published.

## Limits

This publication does not rerun expensive production model/QE jobs. Full-capacity context stress testing, GPU production inference, full monolayer scientific end-to-end validation, and concurrent independent QE jobs remain unverified. Model-loading consistency does not establish held-out scientific accuracy. External provider credentials were not used in regression tests.

CI runs the same portable regression commands on Windows after a push. See the GitHub Actions result for the specific commit; local success does not imply that a remote run has completed.
