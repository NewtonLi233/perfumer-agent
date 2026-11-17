# Download, install, and run Perfumer

For the standalone Windows application, use the authorized `Perfumer-Setup-1.5.1-win-x64.exe` installer when available and follow [Desktop installation](../DESKTOP-INSTALL.md). It includes **Perfumer-relax model**, **Perfumer-band model**, and portable Python **3.12.10** with CPU PyTorch **2.5.1+cpu**, configured automatically. Desktop users do not need the Python/model installation steps below. Chat models remain external: select OpenAI, Claude / Anthropic, DeepSeek, 书生 / Shanghai AI Lab (Sage-A1.5), or a custom/local service in **Settings / LLM connection** and use **Test connection**.

The remaining instructions apply **only to running from source**. The Git source archive excludes scientific weights and installed runtimes. Source installation and desktop installation use separate launchers and default data locations.

## 1. Get the current source

Log in to an authorized GitHub account. On [main](https://github.com/NewtonLi233/perfumer-agent/tree/main), choose **Code → Download ZIP**, then extract all files into a normal local folder such as `C:/Perfumer`. Alternatively, clone `https://github.com/NewtonLi233/perfumer-agent.git` with branch `main`. Keep the directory structure intact.

The latest source includes `agent/perfumer`, the band feature/model architecture code, library construction tools, small built-in structures, and tests. It contains no private conversations or installed runtimes. Historical release ZIPs do not contain the latest application or the required Perfumer-band model checkpoint.

## 2. Install dependencies (Windows)

Install Node.js 22.19 or newer, Python 3.12 with the Python launcher, and Git for Windows. Run `Install-Perfumer.cmd`. It creates `.venv`, installs CPU PyTorch and the scientific Python dependencies, installs the locked npm packages, and creates `data/config.json` from the credential-free example only if the file does not exist.

For an existing compatible environment, set `PERFUMER_PYTHON` to its Python executable and `PERFUMER_SHELL` to Git Bash. Optional `deployment.local.json` can override runtime paths: copy `deployment.example.json`, replace every placeholder, and keep it local. Do not copy a Windows virtual environment between machines.

## 3. Supply scientific assets

Follow [MODELS.md](MODELS.md) for locations and exact hashes. Obtain `Perfumer-band-model.pt` through the repository owner's approved distribution; this checkpoint is not included in Git or the historical v1.1.0 release. Obtain the independent Perfumer-relax model as described there. The band model does not use MACE descriptors or a separate MACE normalization file. Missing or mismatched assets fail explicitly, with no fallback to old weights.

Copy `material-assets.example.json` to `material-assets.json` if paths differ from the defaults. Paths may be absolute, or relative to this configuration file. `PERFUMER_MATERIAL_CONFIG` selects an alternative configuration file. Individual `PERFUMER_BAND_CHECKPOINT`, `PERFUMER_BAND_PACKAGE_ROOT`, `PERFUMER_RELAX_MODEL` variables override the corresponding paths. The Python band and relax loaders also support these variables for direct calls. Hashes are pinned in the loaders; editing a JSON hash does not relax validation.

The web interface starts without scientific weights. Actual scientific tools check the assets they need.

For ordinary band prediction, provide a real structure or an unambiguous available material and request a plot. Version 1.5.1 automatically resolves the 12-band window and reference; no routine band-index or `vb`/`fermi` entry is needed. Advanced explicit overrides remain supported. Selection estimates and their sources appear in result details and exports, without claiming verified occupations or a physical gap.

## 4. Configure the conversational LLM

Start Perfumer and open **Settings / LLM connection**. Select OpenAI, Claude / Anthropic, DeepSeek, 书生 / Shanghai AI Lab (Sage-A1.5), or a custom OpenAI-compatible service, then enter your endpoint, an available model ID, and API key. Claude uses the Anthropic Messages protocol. Use **Test connection** to send a short test request; it does not send your conversations or attachments, but the provider may count it as API usage. Save the settings you want to use. The sample has no credential. Choose a model that supports tool calls. Interface language affects the UI; replies follow the language of each question.

For the source launcher, the built-in option expects an already installed `perfumer-qwen3.8:27b-q4` at `http://127.0.0.1:8262`. No LLM weights are downloaded by this repository or included in the desktop installer. The source launcher can start the installed Ollama service when built-in mode is selected; it also checks/reconnects it when the web app is already running. Set the Ollama executable/model-library paths in the optional deployment file if discovery does not find them. `-NoLocalLLM` skips this recovery for externally managed endpoints. The built-in endpoint is fixed to loopback port 8262; keep `ollama_host` consistent. The desktop edition connects to existing services and does not start or manage Ollama.

New configurations default to a 128K context budget in **Auto** mode. Auto uses detected model capacity when available and falls back to 128K when the service does not report it; a manual budget can be entered for a known model limit. Existing explicitly configured manual budgets are preserved. Only the older unconfigured 16,384-token placeholder migrates to 128K Auto. Input and output share the context budget; selecting a budget does not prove a provider supports it, and full-capacity long-prompt stress testing has not been performed.

## 5. Configure QE for relaxation

For Windows, install Quantum ESPRESSO and MPI inside your WSL distribution. Copy `agent/perfumer/qe-config.example.json` to `agent/perfumer/qe-config.json`, set the WSL distribution, executables, SSSP PBE metadata and pseudopotential paths, and check the pseudopotentials for the actual requested elements. The app verifies their checksums before pre-relaxation and verifies real QE execution, convergence, final force, and geometry before accepting a relaxed result.

The workflow optimizes atomic positions at a fixed cell, using non-spin-polarized PBE without explicit SOC. It does not search magnetic ground states or perform QE band calculations. Direct ML band prediction can skip relaxation but is labeled as using unrelaxed input geometry.

## 6. Optional material input library

The small internal electronic-state metadata index included in 1.5.1 is used automatically and needs no configuration. It is derived from the newer 114,852-record fixed-index source. The optional older library below is independent: it supplies original crystal structures and calculation inputs, not reference spectra, and is not required to use the internal decision index.

Without a library, ordinary uploaded/built-in structure workflows still work. To enable lookup, install an authorized input-only library with its `library.sqlite3` and `manifest.json` under `data/material-library`, or point `PERFUMER_MATERIAL_LIBRARY_DIR` to its directory. Never commit this corpus or its source JSONL.

If you hold the matching approved source corpus, rebuild it with:

```powershell
python scripts/build-material-library.py --source PATH_TO_SOURCE_JSONL --index PATH_TO_INDEX_JSONL --provenance PATH_TO_PROVENANCE_ZIP --output data/material-library
```

The builder pins source/index/provenance hashes, verifies the source rows, strips instruction and output labels, and publishes only input data. It is intentionally not a generic importer for arbitrary datasets. `scripts/compress-material-library.py --library-dir PATH` creates and validates a compressed candidate while retaining the original. Review the candidate report before replacing any installed database. This older optional input library uses a separate 68,974-entry corpus; that count does not describe the newer built-in electronic-state decision index. The original corpus is not distributed in this Git snapshot.

## 7. Start, stop, and update

Run `Start-Perfumer.cmd`, then open `http://127.0.0.1:8261`. `PERFUMER_PORT` can choose another port. The launcher uses a local `data/` folder unless `PERFUMER_DATA_DIR` is set. `Stop-Perfumer.cmd` verifies ownership, asks active calculations to cancel and waits, then stops only this app; it leaves shared Ollama running.

For updates, export important conversations and retain your data/configuration/assets. Download a new source archive or pull `main`, reinstall npm dependencies if the lock changes, and restart at a convenient time. Users of older releases can set `PERFUMER_DATA_DIR` to the old `agent/perfumer` data location or export/import their conversations. Do not overwrite a running installation during active calculations.

## Linux manual installation

```bash
python3.12 -m venv .venv
.venv/bin/python -m pip install torch==2.5.1 --index-url https://download.pytorch.org/whl/cpu
.venv/bin/python -m pip install -r agent/perfumer/requirements.txt
(cd agent/perfumer && npm ci --ignore-scripts)
mkdir -p data
cp agent/perfumer/config.example.json data/config.json
# Configure the LLM, scientific assets, and QE paths before scientific use.
PERFUMER_PYTHON="$PWD/.venv/bin/python" PERFUMER_HOST=127.0.0.1 node agent/perfumer/src/server.mjs
```

Linux QE execution is supported by the helper but the complete scientific workflow has not been revalidated on Linux for this snapshot. Windows is the local validation platform.

## Troubleshooting

| Symptom | Action |
| --- | --- |
| GitHub 404 / download denied | Sign in with a repository-authorized account. |
| No model connected | Configure your own compatible LLM endpoint or start the installed local model. |
| Missing or mismatched checkpoint | Obtain the exact Perfumer-band model asset; do not rename the older release checkpoint. |
| Missing QE or pseudopotentials | Configure the QE file and matching SSSP assets; no simulated QE fallback exists. |
| Missing material library | Install an authorized input-only corpus, or continue with uploaded/built-in structures. |
| Test worker cannot import numpy | Set `PERFUMER_PYTHON` to the Python environment containing the scientific dependencies. |
| Port already occupied | Choose another `PERFUMER_PORT`; the launcher does not stop an unrelated service. |
