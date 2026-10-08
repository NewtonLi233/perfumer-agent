# Perfumer Agent

**A local conversational assistant for crystal preparation, structure relaxation and band-structure prediction.**

[中文说明](README.md) · [Installation](docs/INSTALL.md) · [Scientific methods](docs/MODELS.md) · [Changes](CHANGELOG.md)

Perfumer connects a tool-calling language model to structure-processing tools, the **Perfumer relax model**, real **Quantum ESPRESSO** calculations and the **Perfumer band model**. Its browser interface displays structures, atomic displacements, band plots and downloadable scientific artifacts.

This repository is **private**. Access and downloads require an authorized GitHub account. No new open-source license is granted by this release.

## Workflow

1. Import a structure or use the built-in Al, Si and GeSi examples.
2. Inspect symmetry and periodicity; extract a complete monolayer when requested.
3. Run the Perfumer relax model, using 100 fixed AI optimization steps by default, even after early convergence.
4. Run an actual QE `pw.x` DFT relaxation; missing configuration or failed convergence is reported explicitly.
5. Predict bands with the Perfumer band model and inspect the original sampled values, atomic motion and downloadable files.

Band curves use display-only interpolation through the original samples. Exported values and gap analysis are unchanged. AI, QE and overall atomic displacements are distinguished; endpoint displacement is not presented as an unrecorded trajectory.

Application-managed memory, conversation notes, context budgeting, history search and portable import/export work independently of any provider's server-side memory. Users may configure a compatible API and tool-calling model. Actual context capacity and tool behavior depend on that provider and model.

The UI supports English and Chinese. Responses follow the user's request language. Detailed calculation logs are collapsible; conversations can be archived or deleted with confirmation.

The interface offers light and dark themes (following the system by default, with a manual switch), turns the sidebar into a drawer on narrow screens so tablets and phones remain usable, and summarises band results with predicted gap / VBM / CBM cards, dashed VBM and CBM reference lines, an element legend and lattice table for the structure viewer, and copy / download buttons for raw tool output. Dialogs close with Escape or a click on the backdrop.

## Download and setup

Download **`perfumer-agent-v1.1.0.zip`** from the [v1.1.0 release](https://github.com/NewtonLi233/perfumer-agent/releases/tag/v1.1.0). It includes application source, four default example files, installation helpers and scientific model weights. A separate `perfumer-agent-v1.1.0-source.zip` contains the complete source tree without weights. This browser-based release keeps application code inside those archives; the repository landing page contains introduction and installation documents. GitHub's automatic source archives are repository snapshots, not complete deployment packages.

Install Node.js 22.19+, Python 3.12 and Git for Windows, then run `Install-Perfumer.cmd` and `Start-Perfumer.cmd`. Open `http://127.0.0.1:8261` and configure your LLM in Settings. Configure QE and its pseudopotentials before running the complete relaxation workflow. See [installation instructions](docs/INSTALL.md) for Windows and Linux details.

LLM weights, QE, pseudopotentials and installed runtimes are separate dependencies. The release is not a standalone installer. Real conversations, uploaded files, calculation workspaces, credentials, local configuration and logs are excluded. The GeSi showcase is a historical UI demonstration, not a fresh QE calculation.

## Frontend development

The frontend lives in `agent/perfumer/web/`: `index.html` holds the page structure and the application script, `app.css` defines the colour tokens (light and dark) and layout, and `ui-language.js`, `band-display.js`, `memory.js` and `motion.js` are standalone modules; `lib/` contains the bundled third-party libraries. UI work needs neither the Python environment nor model weights. With Node.js 22.19+ on any platform:

```bash
cd agent/perfumer && npm ci
PERFUMER_DATA_DIR=/path/to/scratch PERFUMER_HOST=127.0.0.1 node src/server.mjs
```

Then open `http://127.0.0.1:8261` to preview the page and the historical example; running tools still requires the full installation. Always point `PERFUMER_DATA_DIR` at a scratch directory so test sessions never land in the application folder. The UI tests (`scripts/test-ui-*.mjs`, run by `npm run test:release`) execute the real inline script in a lightweight browserless DOM, so edits to `index.html` must keep its section-marker comments and element ids.

## Scientific scope

The implemented QE workflow uses fixed-cell, non-spin-polarized PBE relaxation without explicit SOC. Predicted bands are machine-learning outputs, not QE/DFT bands. Validate materials, settings and results for the intended study. See [model notes](docs/MODELS.md).

The server binds to loopback by default. It is intended for a single user's local workstation and has no public-service authentication or tenant isolation. See [third-party notices](THIRD_PARTY_NOTICES.md) for component attribution.
