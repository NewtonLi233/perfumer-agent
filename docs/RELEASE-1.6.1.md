# Perfumer 1.6.1

This release repairs the Materials Project connection, makes the assistant say
when a web search is switched off, and gives the controls in Settings one look.
The scientific models, the calculations and stored conversations are unchanged.

## Materials Project

- Since its database release 2026.04.13 the Materials Project API answers with
  letter identifiers: the number of an mp-ID written in base 26 (a = 0 … z = 25)
  and padded to eight letters, so `mp-149` comes back as `mp-aaaaaaft`. Perfumer
  accepted only the number. Every lookup therefore failed with "Materials
  Project returned an invalid material identifier", and "Test Materials
  Project" in Settings failed although the key was valid.
- Both spellings are read, in the answers of the API and in what the user or
  the assistant types (`mp-149`, `mp-aaaaaaft`, `MP-149`). A material is shown,
  saved and linked under its number where it has one, which is every material
  up to `mp-3347529`, and under its letters otherwise. Saved structures, result
  names and source links of earlier versions keep working.
- A page past the last record is an error that states how many records there
  are ("Materials Project has 5 records for WSe2"), instead of an empty result
  that invited further paging.
- The installed material library finds a record by the letter spelling of its
  mp-ID as well.

## Lookups that do not make progress

A search (Materials Project, the installed library, Google Search) that fails
four times with the same error although its query, limit or offset changes
stops the request and shows that error. The existing rule stopped a request
only when the arguments were identical, so the assistant could repeat a failing
lookup with other limits and offsets: 21 Materials Project lookups in two turns
of the conversation that was reported, none of which returned a structure.

## Web search that is switched off

- The assistant is now told which online services are switched off. Asked to
  search the web or to "use Google search" while Google Search is off, it says
  so and names Settings > Research; before, it only had the Materials Project
  tools and answered with another Materials Project lookup.
- Settings > Research: entering a Google or Materials Project key turns the
  service on (it can be cleared again before saving). A saved key whose service
  is off says so under the field: "A key is saved, but Google Search is
  switched off".

A Google key that was saved by an earlier version stays as it is: Google Search
is used once "Google Search" is ticked in Settings > Research and saved.

## Settings controls

- Text fields, drop-downs, buttons, check boxes and the groups that open share
  one height (42 px), corner radius, border and inset. Buttons are white with a
  hairline border; Save is the one dark button.
- A drop-down has its own chevron, and its list is drawn in the same style: a
  rounded panel as wide as the field with the current choice ticked. Escape
  closes an open list and leaves Settings open.
- A group that opens ("Context and conversation memory", "Google Search model",
  "Material input library") is a card whose first row opens it; its fields sit
  inside the card.
- Focus is unchanged: a pointer focus changes the border colour, a keyboard
  focus adds the outline.

## Built-in example: WSe2 instead of GeSi

The first example on the welcome page ran the full workflow on a GeSi cell
whose atoms are displaced from the zinc-blende sites, as a start for the
relaxation. Band model 3.0.0 predicts a metal for that cell as supplied, and
a gap of 0.15–0.18 eV for the same cell with ideal positions, where the
Materials Project (PBE) gives 0.61 eV.

The example is now a WSe2 layer: the PBE-relaxed single-layer cell
`mp-1023936` of the Materials Project (a = 3.318 Å, cell height 16.66 Å, of
which 13.3 Å are vacuum; `agent/perfumer/examples/WSe2.json`, CC BY 4.0, see
`THIRD_PARTY_NOTICES.md`). The welcome example asks for it to be inspected,
relaxed and its bands predicted as supplied. Run on the build machine with the
real models and Quantum ESPRESSO (192 s):

- `inspect_structure`: 3 atoms, one layer, 13.33 Å of vacuum;
- `relax_structure`: 100 steps of the Perfumer-relax model, Quantum ESPRESSO
  converged at a maximum force of 0.015 eV/Å, largest atomic displacement
  0.018 Å;
- `predict_band_structure` of the relaxed cell: 1.481 eV, smallest direct gap
  1.487 eV at K. The Materials Project gives 1.538 eV, direct, for this cell.
  The gap is reported as indirect because the valence band maximum of the
  prediction lies 6 meV above its value at K, at the k point next to K.

The band model answers differently for the same layer in a higher cell: with
the 20 Å of vacuum that Perfumer gives a layer it prepares itself, it predicts
1.41–1.42 eV. A converged DFT calculation would not change with the vacuum.
The request of the welcome example therefore says "as supplied" and does not
ask for a layer to be prepared; a conversation that asks for a monolayer gets
the 20 Å cell as before.

`"WSe2"` is listed among the built-in examples in the assistant's
instructions and in the error that names them. `"GeSi"` is no longer listed
and stays readable, so conversations saved by earlier versions still open
and continue. The pipeline of `/api/demo` uses WSe2 by default.

## Other changes

- Language preview: a language chosen in the Settings window is shown in every
  window at once (workspace, application menu, setup guide). Save keeps it;
  Cancel, the window control or Alt+F4 return all windows to the saved
  language. Before, the preview stayed inside the Settings window.
- Results panel: the band's "Calculation details" use the same type, label
  colour and two-column layout as the record details above them, at every
  width. Links to saved files share one style; the band data file and the
  Quantum ESPRESSO electronic-structure file have their own names instead of
  "Download file".
- Start-up: the conversation list is loaded also when a conversation or a new
  chat was opened while the saved selection was still being read. It could
  stay empty until another action refreshed it.

## Tests that failed on untouched code

All of these fail on release 1.6.0 on a Chinese Windows with 150 % display
scaling and pass now. None of them had found a defect of the product; each
described something that no longer holds.

- `desktop/tests/conversation-timing-e2e.cjs` (four subtests),
  `desktop/tests/ui-repair-e2e.cjs` ("Research sources…") and
  `desktop/tests/material-identity-e2e.cjs` (one subtest) looked for tool steps
  and model names as they were before the run timeline card of 1.5.6 and the
  model naming of 1.5.0.
- `desktop/scripts/check-onboarding.mjs` assumed an English system and the
  Settings dialog of 1.5.3; it now pins its language, and also checks the
  Chinese default of a Chinese system. `desktop/scripts/check-window-bounds.mjs`
  compared sizes that Windows reports larger at fractional scaling.
- `agent/perfumer/scripts/test-ui-workspace-browser.mjs` needed Chrome at one
  path; it now uses Playwright's Chromium, Chrome or Edge. It found one real
  fault of this release during development (a hidden row of Settings shown in
  a plain browser), which is fixed and stays checked.
- `agent/perfumer/scripts/test-science-resource-budget.py`,
  `test-science-result-contract.py`, `test-qe-memory-guards.py` and
  `test-scientific-owned-memory.mjs` needed arguments and files of an earlier
  repair task and checked the band analysis as it was before version 4. They
  build their own inputs now; the launcher test runs itself inside the Quantum
  ESPRESSO WSL distribution.
- `agent/perfumer/scripts/test-band-v2-worker.mjs` with the real checkpoint
  required a band gap for the built-in GeSi cell as supplied. That cell is the
  displaced start of the relaxation example; band model 3.0.0 predicts
  overlapping bands for it and a gap of 0.15–0.18 eV for the same cell with
  ideal positions. The test checks that the analysis agrees with its own
  class and predicts both cells.

## Checks

- `scripts/test-materials-project.mjs` reads the identifiers the API returned
  on 2026-11-18 for `mp-149`, `mp-1821` and `mp-1023936`, both spellings in
  queries and imports, and pages past the last record. Search, import and the
  Settings test were also run against the real API.
- `scripts/test-agent-transport-guard.mjs` covers the same error after changed
  arguments; `scripts/test-agent-robustness.mjs` covers the list of switched-off
  services in the assistant's instructions.
- `desktop/tests/settings-refinement-e2e.cjs` and
  `desktop/tests/materials-project-e2e.cjs` compare the size, border and font
  of the Settings buttons.
