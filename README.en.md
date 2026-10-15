# Perfumer

A local materials-science workspace for crystal structures, relaxation, and band prediction. Describe a task in English or Chinese, upload a CIF/POSCAR/JSON structure, and inspect the geometry, predicted bands, optimization traces, and downloadable results in one browser interface.

This is the complete portable application source from the latest local **lr1e4** version. The interface uses a white layout and the name **Perfumer**. The repository is private; access requires an authorized GitHub account. Existing third-party licenses and notices still apply.

## What it does

- **Structure workflows:** inspect crystal symmetry and bonded layers; prepare monolayers with vacuum; preserve uploaded geometry unless you explicitly request a transformation or relaxation.
- **Real calculations:** MACE/FIRE pre-relaxation (100 fixed steps by default), followed by actual Quantum ESPRESSO/PBE refinement, then the pinned lr1e4 band model. Failed or unconverged QE runs cannot be presented as successful relaxation.
- **Input-only material library:** search formulas or MP IDs and explicitly load a candidate. Exact geometry matching can reuse the original full k path and known conditions, then run new model inference. Reference band answers are never loaded.
- **Usable conversations:** staged attachments, short titles, archive/delete menus, persistent sidebar, per-turn response language, and one send/stop button. UI language is independent of response language.
- **Inspect and export:** light crystal/displacement views, spin-channel selection, unchanged raw prediction values, collapsible downloads, and result ZIP archives.
- **Model control:** custom OpenAI-compatible endpoints, or the existing local 27B Q4 model with application-specific context aliases, including **252K = 258,048 tokens**. Shared model aliases are not overwritten.
- **Explicit web access:** web tools are registered only when the current user request asks for online access. Results include actual sources; authenticated structure downloads still require the appropriate credentials.

## Download the latest version

1. Sign in to GitHub with access to this repository.
2. Open the [main branch](https://github.com/NewtonLi233/perfumer-agent/tree/main), select **Code → Download ZIP**, and extract the archive. You can also use the [latest main source ZIP](https://github.com/NewtonLi233/perfumer-agent/archive/refs/heads/main.zip).
3. Or clone it with Git:

   ```powershell
   git clone --branch main https://github.com/NewtonLi233/perfumer-agent.git
   cd perfumer-agent
   ```

4. Follow [Installation and asset setup](docs/INSTALL.md). Install dependencies, obtain the scientific weights, configure your LLM, and configure QE if you need relaxation.
5. On Windows, run **Install-Perfumer.cmd**, then **Start-Perfumer.cmd**. Open **http://127.0.0.1:8261**. Use Settings to select your own endpoint or an already installed local model.

**The ZIP contains application source, examples, tests, and setup scripts.** Model weights, the optional material database, Node/Python environments, LLM weights, QE, and pseudopotentials are installed separately. The existing [v1.1.0 release](https://github.com/NewtonLi233/perfumer-agent/releases/tag/v1.1.0) is historical; its old band checkpoint is **not** a substitute for the required lr1e4 checkpoint. See the exact hashes and acquisition steps in [Models and assets](docs/MODELS.md).

## Example requests

> Inspect the uploaded CIF and explain its structure without changing its geometry.

> Predict the bands of built-in Al directly using the fermi convention. Skip relaxation.

> Relax built-in GeSi for 100 fixed AI steps, complete QE refinement, and predict its bands.

> Search the local material library for Dy2H6O6 and show the available candidates.

> Read the official Materials Project API documentation online and cite the source.

## Data and reproducibility

User conversations, uploads, credentials, logs, workspaces, and local deployment paths are excluded from Git. New installations store user data under `data/`; set `PERFUMER_DATA_DIR` to choose another location. Existing installations can keep their previous data directory explicitly. Conversation export/import is documented in [Memory and migration](docs/MEMORY.md).

Predicted energies remain the raw model output: selecting `vb` supplies the training reference convention and does **not** force the predicted VBM to zero. Plot interpolation does not alter samples, gaps, CSV, or JSON. QE uses fixed-cell, non-spin-polarized PBE without explicit SOC. ML bands are predictions, not QE/DFT band calculations. See [scientific scope](docs/MODELS.md) and [validation](docs/VALIDATION.md).

## Development

Requires Node.js 22.19+ and Python 3.12. For the isolated regression suite, install `numpy scipy ase spglib`; full model inference additionally requires the dependencies and weights in the installation guide.

```powershell
cd agent/perfumer
npm ci --ignore-scripts
npm run test:release
cd ../..
python agent/perfumer/scripts/test-science.py
```

These suites use temporary data and mocked endpoints/calculators. They do not submit production LLM or QE jobs. For a UI preview, set a fresh `PERFUMER_DATA_DIR` and run `node agent/perfumer/src/server.mjs`; scientific tools require the configured assets.

This is a single-user workstation application that binds to loopback by default. It has no public account authentication or multi-tenant isolation.
