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
