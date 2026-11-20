# Windows 1.5.0

New: Perfumer-band model 2.0 fixed global energy-rank inputs and independent feature architecture; Sage-A1.5 provider support; a 256-round / 800M-token cumulative budget in a right-hand dock that hides with Results; first-time WSL bootstrap and repeated setup workspace fixes. See [1.5.0 release notes](docs/RELEASE-1.5.0.md).

This release targets Windows x64. The macOS release is deferred.

Adds independent signed updates/import/rollback for Perfumer-relax model; optional Google Search and Web fetch; reproducible substitution/strain candidates from real parent structures, with JSON/CIF/POSCAR inputs, predicted bands and CSV screening. Attachment filenames no longer name chats. Repairs conversation file boundaries, API redirects, cancellation, numerical context budgets and language races.

Google Search requires its own Google API key (default search model `gemini-3.8-flash`). Web fetch requires no key. Both are disabled by default and independently skippable. Enabling them permits research during chats; explicit offline requests override them. Supplied structures take priority. Missing structures must be obtained from actual parsed online files, or requested as uploads when networking is unavailable. Search summaries are not crystal coordinates. Candidate bands do not prove stability, synthesis or uncomputed properties.

File tools are restricted to the current conversation; general shell execution is unavailable. Required technical provenance and third-party licenses remain in the bundled notices.

---

# Perfumer

A local materials-science workspace for crystal structures, relaxation, and band prediction. Describe a task in English or Chinese, upload a CIF/POSCAR/JSON structure, and inspect the geometry, predicted bands, optimization traces, and downloadable results in one workspace.

Perfumer Desktop **1.5.0** packages this materials research application as a Windows app with a white interface, **Perfumer-relax model**, **Perfumer-band model**, and their scientific Python runtime included. This repository also contains the application source. Repository access and desktop distribution require the owner's authorization; existing third-party licenses and notices still apply.

## What it does

- **Structure workflows:** inspect crystal symmetry and bonded layers; prepare monolayers with vacuum; preserve uploaded geometry unless you explicitly request a transformation or relaxation.
- **Real calculations:** Perfumer-relax model pre-relaxation (MACE/FIRE; 100 fixed steps by default), followed by actual Quantum ESPRESSO/PBE refinement, then Perfumer-band model with the pinned Perfumer-band model checkpoint. Failed or unconverged QE runs cannot be presented as successful relaxation.
- **Input-only material library:** search formulas or MP IDs and explicitly load a candidate. Exact geometry matching can reuse the original full k path and known conditions, then run new model inference. Reference band answers are never loaded.
- **Usable conversations:** staged attachments, short titles, archive/delete menus, persistent sidebar, per-turn response language, and one send/stop button. UI language is independent of response language.
- **Inspect and export:** light crystal/displacement views, spin-channel selection, unchanged raw prediction values, collapsible downloads, and result ZIP archives.
- **LLM connections:** OpenAI, Claude / Anthropic, and DeepSeek presets, plus custom OpenAI-compatible endpoints and existing local services. **Test connection** checks the entered endpoint and model before use. Chat LLM weights, including the 27B model, are not bundled.
- **Explicit web access:** web tools are registered only when the current user request asks for online access. Results include actual sources; authenticated structure downloads still require the appropriate credentials.

## Windows desktop installer

Obtain `Perfumer-Setup-1.5.0-win-x64.exe` from the approved distributor. It installs for your Windows user, creates desktop and Start menu shortcuts, and opens as `Perfumer.exe`. Electron supplies the UI runtime; the included Python **3.12.10**, CPU PyTorch **2.5.1+cpu**, and scientific models are configured automatically. No separate Python installation or scientific model download/path selection is needed.

Perfumer opens the workspace directly. Open **File → Dependencies & models…** for **Verify included models**, **Check scientific runtime**, optional managed QE setup, or advanced Git Bash, material-library, and QE paths. The optional QE setup downloads its own WSL 2 environment, QE 7.5 binary packages, and verified SSSP pseudopotentials; Windows WSL prerequisites may require administrator permission and a restart. Configure your existing chat service in **Settings / LLM connection** and use **Test connection**. New context settings use 128K Auto with capacity detection and an editable manual budget.

The installer shows extraction progress and initially uses Chinese on Chinese-language Windows systems, English elsewhere; a language selector allows an override. The installer is unsigned. The prepared runtime passed import, relocation, dependency, and structure-inspection checks. See the accompanying [VALIDATION.md](VALIDATION.md) for checks against this installer; clean Windows machine/VM validation is not included. See [Desktop installation](DESKTOP-INSTALL.md) for installation, retained personal data, and build instructions.

## Download and run the source

1. Sign in to GitHub with access to this repository.
2. Open the [main branch](https://github.com/NewtonLi233/perfumer-agent/tree/main), select **Code → Download ZIP**, and extract the archive. You can also use the [latest main source ZIP](https://github.com/NewtonLi233/perfumer-agent/archive/refs/heads/main.zip).
3. Or clone it with Git:

   ```powershell
   git clone --branch main https://github.com/NewtonLi233/perfumer-agent.git
   cd perfumer-agent
   ```

4. Follow [Source installation and asset setup](INSTALL.md). For this source workflow, install dependencies, obtain the scientific weights, configure your LLM, and configure QE if you need relaxation.
5. To run from source on Windows, use **Install-Perfumer.cmd**, then **Start-Perfumer.cmd**. Open **http://127.0.0.1:8261**. The desktop installer does not require these scripts.

**The GitHub source ZIP contains application source, examples, tests, and setup scripts.** Unlike the authorized desktop installer, this source archive does not include scientific weights or a Python runtime. Source users install those assets separately, along with any optional dependencies. The existing [v1.1.0 release](https://github.com/NewtonLi233/perfumer-agent/releases/tag/v1.1.0) is historical; its old band checkpoint is **not** a substitute for the required Perfumer-band model checkpoint. See the exact hashes and source acquisition steps in [Models and assets](MODELS.md).

## Example requests

> Inspect the uploaded CIF and explain its structure without changing its geometry.

> Predict the bands of built-in Al directly using the fermi convention. Skip relaxation.

> Relax the built-in WSe2 monolayer for 100 fixed AI steps, complete QE refinement, and predict its bands.

> Search the local material library for Dy2H6O6 and show the available candidates.

> Read the official Materials Project API documentation online and cite the source.

## Data and reproducibility

User conversations, uploads, credentials, logs, workspaces, and local deployment paths are excluded from Git and the installer. The desktop edition keeps its personal profile under `%APPDATA%\Perfumer` and retains it during updates and uninstall. Source installations use `data/` unless `PERFUMER_DATA_DIR` selects another location. Conversation export/import is documented in [Memory and migration](docs/MEMORY.md).

Predicted energies remain the raw model output: selecting `vb` supplies the training reference convention and does **not** force the predicted VBM to zero. Plot interpolation does not alter samples, gaps, CSV, or JSON. QE uses fixed-cell, non-spin-polarized PBE without explicit SOC. ML bands are predictions, not QE/DFT band calculations. See [scientific scope](docs/MODELS.md) and [validation](docs/VALIDATION.md).

## Development

Source development requires Node.js 22.19+ and Python 3.12. For the isolated regression suite, install `numpy scipy ase spglib`; full model inference additionally requires the dependencies and weights in the source installation guide. Desktop packaging, including its authorized bundle inputs, is documented in [DESKTOP-INSTALL.md](DESKTOP-INSTALL.md).

```powershell
cd agent/perfumer
npm ci --ignore-scripts
npm run test:release
cd ../..
python agent/perfumer/scripts/test-science.py
```

These suites use temporary data and mocked endpoints/calculators. They do not submit production LLM or QE jobs. For a UI preview, set a fresh `PERFUMER_DATA_DIR` and run `node agent/perfumer/src/server.mjs`; scientific tools require the configured assets.

This is a single-user workstation application that binds to loopback by default. It has no public account authentication or multi-tenant isolation.
