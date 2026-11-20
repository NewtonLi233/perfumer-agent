# 1.6.1 — 2026-11-18 — Materials Project lookups work again; one look for the Settings controls

- Materials Project now answers with letter identifiers (`mp-aaaaaaft` for `mp-149`). Perfumer accepted only numbers, so every lookup failed with "Materials Project returned an invalid material identifier" and "Test Materials Project" in Settings failed with a valid key. Both spellings are read. A material is shown and saved under its number where it has one (up to `mp-3347529`) and under its letters otherwise.
- A page past the last Materials Project record is an error that states how many records there are, instead of an empty result.
- A search that fails four times with the same error although its query, limit or offset changes stops the request with that error. In the reported conversation the assistant made 21 Materials Project lookups in two turns, none of which returned a structure.
- When Google Search or web page reading is switched off, the assistant is told which services are off. Asked to "use Google search", it says that the service is switched off and where to turn it on; before, it ran another Materials Project lookup.
- Settings > Research: entering a key turns its service on, and a saved key whose service is off says so under the field.
- Settings: text fields, drop-downs, buttons, check boxes and the groups that open have one height, corner radius, border and inset. A drop-down has its own chevron and a list in the same style, with the current choice ticked. Escape closes an open list and leaves Settings open.
- The installed material library finds a record by the letter spelling of its mp-ID.
- A language chosen in the Settings window is previewed in every window (workspace, menu, setup guide). Save keeps it; Cancel or closing the Settings window returns all windows to the saved language. Before, the preview stayed inside the Settings window.
- Results: the band's "Calculation details" use the type, label colour and two columns of the record details above them; links to saved files have one style, and the band data and Quantum ESPRESSO electronic-structure files are named instead of "Download file".
- The conversation list is loaded at start-up also when a conversation or a new chat was opened before the saved selection had been read; it could stay empty until something else refreshed it.
- The built-in example of the full workflow is a WSe2 layer instead of the displaced GeSi cell: the PBE-relaxed single-layer cell `mp-1023936` of the Materials Project (a = 3.318 Å, 13.3 Å of vacuum), calculated as supplied. After relaxation band model 3.0.0 gives 1.48 eV for it (Materials Project PBE: 1.54 eV); for the GeSi cell as supplied it predicted a metal. `GeSi` stays readable for saved conversations.
- Every test script and end-to-end test of the repository passes on a Chinese Windows with 150 % display scaling; the ones that described an earlier interface, an English system, a fixed browser path or files outside the repository were brought up to date (see `docs/RELEASE-1.6.1.md`).
- Scientific models, calculations and stored data are unchanged.

# 1.6.0 — 2026-11-17 — Perfumer-band model 3.0.0 and lower memory requirements

- The bundled band model is release 3.0.0: `best.pt` of the round-7 training run at step 551,592, width 640 with 45.5 million parameters, trained on 125,153 records. Its bands are equal at k and −k by construction; it has buffer bands, a learned residual gate and a reference-offset head. Validation of the training run: 0.237 eV mean absolute error over 2,607 materials. The request format and the feature fields are unchanged.
- The installed checkpoint is the inference form of the training file: the same weights without optimizer and random-number state, 182 MB instead of 548 MB. `scripts/export-band-checkpoint.py` writes it; the file, the source manifest and every result record the SHA256 of the training file and of the weights.
- Model identity: compatibility `perfumer-band-hermitian-fixed-rank-v3`. Checkpoints of the 2.0.0 architecture do not load, and a downloaded 2.x model update is ignored in favour of the bundled model. Results saved by earlier versions keep the release they were computed with.
- Memory: a band prediction starts with 0.75 GiB free and a relaxation with 1.125 GiB, plus a reserve of 5 % of the machine (before: 2 GiB and 3 GiB plus 10 %). On a 16 GB computer that is 1.55 GB and 1.9 GB free instead of 3.6 GB and 4.6 GB. The numbers follow measurements of both models, which are in `docs/MODELS.md`.
- The worker's memory estimates follow the same measurements. A cell that does not fit is refused before a model is loaded, with the memory it needs and the memory available; a large relaxation that would have run out of memory during the model phase is now refused in this way.
- The numpy and scipy thread pools of the worker use one thread each, which frees about 0.19 GiB of committed memory; the models compute on four PyTorch threads as before.
- The tests that run against the real checkpoint follow the band-gap reporting of 1.5.4 and check the release, the training step and the equality of the bands at k and −k.
- The relaxation model, Quantum ESPRESSO and its memory estimate, and stored data are unchanged.

# 1.5.7 — 2026-11-17 — Run-process alignment and readable QE start-up errors

- The run process (the "View activity" pill and its card) lines up with the answers again. In 1.5.6 it sat at the left edge of a wide conversation, away from the message column.
- A step title names a stored file without the identifier the service keeps it under: `hBN_parent` instead of `b886c655-…-hBN_parent`, and `mp-149` for a Materials Project structure.
- When Quantum ESPRESSO cannot start, the message of `wsl.exe` (for example a missing distribution) is readable in the step's "Raw message"; it was shown as unreadable characters because `wsl.exe` writes UTF-16. The saved `launcher.log` is UTF-8 text.
- Scientific models, calculations and stored data are unchanged.

# 1.5.6 — 2026-11-17 — Workspace interface: run timeline, band headline and result naming

- Run process: the tool calls of a turn are one timeline card. Each step has a status dot, a title that names the material (`Perfumer-band model · GaAs`), the time it took (`12 s`) and its result in full; while a step runs the card shows its elapsed time and live progress.
- A step that did not succeed has a red dot, its cause in plain words and the next step (`The Si₂ cell has 8 valence electrons; Perfumer-band model needs at least 12` / `Use a cell with more atoms`), with the worker's message folded under "Raw message". A turn the assistant answered reads "Completed · 1 unsuccessful" instead of "Failed", also in conversations saved by earlier versions.
- Band pane: one headline (`1.447 eV · direct gap · semiconductor`), the other facts in one line of small text, and a plot that fills the remaining height, so it is whole without scrolling in a 1280×800 window. The y axis reads E − E_VBM (eV) or E − E_F (eV); the facts give the model's own value of the valence band maximum; VBM and CBM markers at an end of the path (both edges at Γ) are labelled inside the plot.
- Result picker: one scheme for every entry: number, material, calculation, what distinguishes it, and the outcome unless completed (`3. GaAs — Band prediction · unrelaxed`, `4. GaAs — Band prediction · two spin channels · unrelaxed`, `7. MoSSe · Candidate 02`). The heading, source and record details take two compact lines; a structure the workers named themselves (`structure_monolayer`) is listed by its formula; the download list uses the same words.
- Relaxation pane: when Quantum ESPRESSO did not start, the summary says so in red with where to check (Settings > Dependencies & models); a model phase that stopped before its force target says that Quantum ESPRESSO has not run.
- Smallest window (1024×700): the Results tabs no longer scroll sideways; the selected tab keeps its text and the others show their icons with tooltips.
- Scientific models, calculations and stored data are unchanged.

# 1.5.5 — 2026-11-16 — Heterostructures, user k paths and audit fixes

- Structure files are recognised from their content: CIF, POSCAR/CONTCAR, extended XYZ, XSF, Quantum ESPRESSO `pw.x` input and output, and JSON, with a byte-order mark or in UTF-16. Quantum ESPRESSO inputs are read for every `ibrav`; before, only `ibrav = 0` was read and other inputs made the assistant retry until the run stopped. Partially occupied CIF sites (previously read as an ordered crystal), XYZ without a lattice, overlapping atoms and malformed JSON are refused with their reason.
- `build_heterostructure` stacks two to four 2D layers on one lattice in a named stacking (AB, AA, BA, AA', AB', A'B), with the interlayer gap from van der Waals radii, the strain of each layer reported and vacuum for the QE 2D relaxation. `make_supercell` repeats a cell. A request to stack monolayers is no longer treated as a request for one layer.
- Band paths: a slab gets its in-plane path; a path written by the user (`Γ-M-K-Γ`, names with coordinates, or a `K_POINTS crystal_b` block) is followed and keeps its names; a short list of high-symmetry coordinates is sampled as a path instead of being plotted as a few points; candidate plots carry their path names; a short standard segment (Γ–A) is no longer drawn as a break.
- Without `use_relaxed` a structure is predicted from a matched library input, else its verified relaxed geometry, else as supplied; an uploaded structure no longer returns "run relax_structure first". A missing Quantum ESPRESSO, a failed `pw.x` start and an unconverged run are reported as what they are; a failed start keeps an earlier converged relaxation; a stopped QE run continues from its last geometry.
- Tool errors reach the model and the conversation as the reason the worker gave. A tool error that the assistant handled, or a relaxation that stopped before convergence, no longer marks the run as failed. A monolayer request no longer blocks a later three-dimensional crystal. Light structure tools run beside a long calculation; memory admission reserves a tenth of the machine and states the numbers.
- Results: cation-first formulas (GaAs, WSe₂), stacks named by their layers (`MoSe₂/WSe₂ · AB`), candidates with their number (`Ga₂AsP · Candidate 3`), repeated calculations told apart by k points, spin and geometry; the band plot puts the valence band maximum on the zero line; a spin-polarised semiconductor with unequal occupations gets its gap; the relaxation panel recognises its first phase again.
- Chinese error messages name the cause (model service 401/404/429, connection, missing Quantum ESPRESSO, unreadable structure, memory) and show an unknown error as reported.
- Desktop: Ctrl+, opens Settings; the main window fits small or scaled displays; the local service is restarted once after an unexpected stop; staging checks the desktop and agent versions.
- Scientific models and stored data are unchanged.

# 1.5.4 — 2026-11-16 — Band-gap reporting and Settings window

- Settings opens in its own window like Dependencies & models, with window controls at the upper left: categories with icons on the left, content on the right; saving applies the settings and closes the window. Memory & files, Archived conversations, Import conversation and Dependencies & models moved from the sidebar footer into Settings.
- Band analysis (`perfumer-band-analysis-v4`, shared by the worker, service and workspace): band gap, direct or indirect, band number and k point of the VBM and CBM, smallest direct gap and its location, gap wavelength and electronic character; metals list the bands crossing the Fermi level. Candidate screening ranks against gap and metallicity targets again.
- Cells with fewer than 12 valence electrons (six occupied bands) are not predicted and the message says why; such cells previously returned a window starting at band 1 whose separation was not the gap. Add a GaAs example; the start page uses GaAs instead of Si.
- Assistant: a shorter system prompt with a fixed answer order (gap and type, band edges, character, possible properties); tool results carry one summary sentence and key numbers; caveat sentences removed from the prompt, tool descriptions, result files, Results and the start-page examples.
- Results: band key figures above the plot, VBM and CBM marked on their bands, shorter calculation details; generated candidates are named by their chemical formula only (`Ga₂AsP`).
- In a conversation the composer shares the message column's edges instead of centring between the messages and the task status.
- About Perfumer: illustrations for the four workflow steps, links to the Kazunari Matsuda group (Kyoto University) and the Jiancheng Lv group (Sichuan University); the character artwork and its notice were removed.
- Scientific models and stored data are unchanged.

# 1.5.3 — 2026-11-13 — Interface refresh

- Redraw the window frame in the macOS convention: leading close, minimize and zoom controls, a compact application menu, a centred title on secondary windows, and a workspace toolbar that shares the controls' row with the sidebar running the full height.
- Add an Apple-style visual layer for the workspace (`apple-refinement.css`): cool neutral surfaces, hairline edges, continuous corners, frosted dialog backdrops and menus, capsule tabs and a floating composer. Sizes covered by regression checks are unchanged.
- Results: name calculations by typeset reduced formula and source (`Ga4P4 · InP_COD9008846.cif` reads `GaP · InP_COD9008846 — Band prediction · Completed`), with a status badge and the cell contents beside the source; stored record identities are unchanged.
- Crystal structure: draw the cell as uniform tubes with labelled a, b and c vectors, repeat atoms lying on a cell face on the opposite face, always fit the whole cell, add an element key and views along each axis, and list cell lengths, angles, volume and lattice vectors.
- Band structure: show the key figures (the same gap or separation wording as the provenance entry, band and k-point counts, and the path), a framed plot with guides at every high-symmetry point and a dashed 0 eV reference, one restrained colour family, and isolation of a band on hover. Plotted values are unchanged.
- Relaxation: one card per phase with its step count and force and energy change, linear or logarithmic force axis, the last value marked on the curve, and a table of every recorded step with rows at or below the force target marked.
- Centre the start view on the mark, the question and three described examples, and show a single prompt to connect a chat model while none is configured.
- Add a toolbar New chat button while the sidebar is hidden, a sidebar entry for Dependencies & models, and shortcuts: Ctrl+N new chat, Ctrl+B sidebar, Ctrl+. results, `/` focus the composer.
- Rebuild Dependencies & models as a category sidebar beside grouped cards; categories and the frame stay in place while content scrolls. Getting started uses a segmented three-step control.
- Settings uses the same arrangement: categories with icons in a sidebar on the left, content on the right, each category opening with a heading; arrow keys move up and down the list. A dialog narrower than 640 px places the categories above the content. The default dialog width is now 900 px.
- Installer: add a welcome page, keep a notice that building the scientific environment may take ten minutes or more in the install page header and progress log, describe the first launch on the finish page, render at the display's resolution with current system fonts, and add Perfumer sidebar and header artwork (`generate-installer-art.py`).
- Show the same ten-minute guidance beside the optional QE environment, and a longer-first-launch hint on the startup screen.
- Scientific models, calculations and stored data are unchanged.

# 1.5.1 — 2026-10-31 — Automatic band setup and upper usage panel

- Restore ordinary material-to-plot requests without asking users to choose band indices or `vb`/`fermi`.
- Resolve fixed-rank inputs inside the worker, preserving explicit/recorded model choices through verified relaxation lineage or using documented training-PAW/model estimates for missing values.
- Add an internal read-only electronic-state metadata index from the newer authorized 114,852-record fixed-index source, with exact compatible matching, separately recorded fixed-rank evidence, restricted formula priors and automatic fallback; raw spectra and coordinates are excluded.
- Keep estimates, actual selected ranks and selection provenance with results; automatic selection does not verify a physical band gap or metallicity.
- Keep QE UPF counts and model training-basis counts separate; actual QE counts/ranks never directly overwrite model inputs. Show both counts and the basis provenance without claiming an exact electron-count-to-rank conversion. Reject explicitly known untrained feature dimensions before inference.
- Preserve fixed-rank semantics and labels through scientific export and re-export.
- Apply automatic selection separately to generated candidates and preserve target-eligibility limits.
- Move cumulative task usage beneath the upper-right header; reserve space on narrow windows and hide it while Results is open.
- Keep scientific weights unchanged. See docs/RELEASE-1.5.1.md and docs/VALIDATION.md for scope and completed checks.

# 1.5.0 — 2026-10-31 — Band 2.0 and setup repairs

- Replace the band network with the checkpoint-matched periodic Hermitian architecture and explicit fixed global energy-rank input validation.
- Add Shanghai AI Lab Sage-A1.5 API support with streaming tools and capacity discovery.
- Raise new-task cumulative limits to 256 requests / 800M tokens and move usage/status into a right floating dock that hides with Results.
- Fix repeated setup workspace descriptions, mute initial colors, and use a monochrome continuation button.
- Repair fresh WSL bootstrap using a hidden real console; retain durable installation/restart receipts.
- Unify model names while retaining separate versions and scientific provenance.
- See docs/RELEASE-1.5.0.md for behavior and validation boundaries.

# 1.4.7 — 2026-10-20 — Windows setup and bounded tasks

- Track WSL administrator approval, installation, reboot and actual availability; show real progress when reported and clear stages otherwise.
- Make first configuration requirements, status and next actions visible.
- Bound AI tasks to 64 provider requests and 2 million cumulative budget tokens by default, with durable accounting and explicit continuation.
- Stop repeated tiny-page scans of large calculation logs; retain previous results.
- Preserve the 1.4.6 startup history compaction, separate result panes and unchanged scientific weights without model activation keys.
- See `docs/RELEASE-1.4.7.md` for behavior, accounting definitions and validation limits.

# 1.4.0 — 2026-10-17 — Windows

- Restore tested periodic origin/representative/order invariance with a versioned deterministic feature protocol.
- Constrain file tools to each conversation, refuse credential-bearing provider redirects, reclaim owned worker trees, and count known-model contexts with local tokenizers.
- Repair language revision races and preserve attachment names independently of conversation titles.
- Add optional Google Search/Web fetch, parsed public structure downloads and standard virtual-candidate generation/screening artifacts.
- Add independent signed updates/import/rollback for Perfumer relax model v1.0; retain pinned Band features.
- Ship Windows only; defer macOS. Preserve frozen 1.3.1 deliveries.

# Changelog

## 1.3.1 — 2026-10-16 — Adjustable panels and personal folders

- Make Results adjustable and Settings movable and resizable, with stable focus and scroll restoration when closing dialogs.
- Keep Settings fields disabled while loading, allow cancellation, and reject stale responses so a provider choice cannot be overwritten by an earlier request.
- Remove redundant chart and context subtitles, give Test connection a visible background, and unify dialog typography and moderate rounded corners.
- Keep secondary title bars focused on the Perfumer brand and window controls.
- Separate overlapping high-symmetry labels without changing scientific data or path coordinates.
- Add verified personal-folder migration with restart activation and recovery; retain the original folder and managed scientific dependencies.
- Simplify About and show the requested development units with official institutional identifiers.

## 1.3.0 — 2026-10-16 — Guided setup and a clearer workspace

- Add a skippable first-launch guide for scientific components, optional QE, local or API chat services, and context settings.
- Remove the historical-example and live-demo sidebar shortcuts; align model status, increase the default typography, and unify close controls.
- Improve Results, high-symmetry band labels, Crystal View sizing, and the Run Log navigation icon.
- Synchronize English and Chinese across the workspace, desktop setup, menus and About page.
- Use **Perfumer-band model v1.0** as the included band's public name while retaining compatibility with existing scientific weights.
- Add a publisher-signed model update interface with verified downloads, restart activation and fallback to the included version. The public update source remains unconfigured until publication.
- Replace the small About dialog with a bilingual explanation of Perfumer's goals, architecture and scientific workflow, with the requested faded Arknights Perfumer artwork.

## 1.2.2 — 2026-10-16 — Desktop startup and installation

- Extract the application directly with native Unicode NSIS zlib compression, with visible installation details and progress. Select Chinese on Chinese-language Windows systems and English elsewhere, with a language selector.
- Open the workspace directly; move scientific imports and model verification to explicit checks that leave workspace access available.
- Add visible **File**, **Edit**, **View**, and **Help** menus. Optional components are available through **File → Dependencies & models…**.
- Add resumable optional QE setup using a separate WSL 2 environment, pinned QE 7.5 binary packages, and SSSP 1.3.0 pseudopotentials. WSL prerequisite setup is a separate administrator-authorized Windows action.
- Default new LLM context settings to 128K Auto with capacity detection and an editable manual fallback; preserve existing manual budgets.
- Keep the included scientific models and runtime, per-user installation, shortcuts, and retained personal profile.

See the accompanying [VALIDATION.md](VALIDATION.md) for measurements and checks against the final installer. Clean Windows machine/VM validation is not included.

## 1.2.1 — 2026-10-15 — Windows desktop edition

- Add an unsigned per-user Windows x64 installer, standalone Perfumer window, white title bar, application menu, shortcuts and uninstall.
- Bundle **Perfumer relax model**, **Perfumer band model**, and portable CPython 3.12.10 with CPU PyTorch 2.5.1+cpu and matching scientific dependencies; select their installed paths automatically.
- Replace user scientific installation/path selection with model status cards, **Verify included models**, and **Check scientific runtime**. Keep optional Git Bash, material-library, and QE configuration paths.
- Add OpenAI, Claude / Anthropic, and DeepSeek connection presets alongside custom/local services, with **Test connection**. Claude uses the Anthropic Messages protocol. Chat LLM weights remain external, including the 27B model.
- Keep the personal profile under `%APPDATA%\Perfumer`, outside the application directory; retain it during updates and uninstall.
- Use an authenticated ephemeral loopback service with owned process shutdown; support user-owned QE configuration.
- Preserve the latest lr1e4 scientific workflows and white interface.
- Include scientific-runtime package inventories, licenses, and corresponding upstream source archives for selected dependencies. Private scientific assets are bundled only in the authorized installer, not in Git.

The prepared Python runtime passed isolated and relocated imports, dependency checks, and direct structure inspection. See the accompanying [VALIDATION.md](VALIDATION.md) for checks against this installer. Clean Windows machine/VM validation is not included; packaging and hash checks alone do not establish scientific execution or QE workflow outcomes.

## 1.2.0 — 2026-10-15

Published the latest local lr1e4 application as the authoritative main-branch snapshot.

- White Perfumer UI, staged attachments, send/stop control, short titles, archive/delete menus, stable sidebar, and independent UI/reply language.
- Pinned scientific weights, raw energy preservation, stronger QE convergence/geometry checks, exact input-library matching and formula/MP-ID discovery.
- Input-only compressed-library build/read tools, result ZIPs, spin channels, clearer crystal and displacement views.
- Cancellable native HTTP model transport, explicit timeouts/stage diagnostics, repeated-tool-result guard, and opt-in public web tools.
- Application-specific local context aliases including 252K; startup recovers a lost local LLM even when the app is already available.
- Portable path configuration, clean-install tests, English introduction, and current download/install instructions.

Scientific assets and all private runtime/user data remain outside Git. Historical v1.1.0 release files remain available as historical artifacts; they are not updated by this source publication.
