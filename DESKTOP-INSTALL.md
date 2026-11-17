# Install Perfumer for Windows

Perfumer Desktop 1.5.1 opens the materials-science workspace in its own Windows application window. The Windows x64 installer includes `Perfumer.exe`, the application, the Electron runtime, a portable scientific Python runtime, **Perfumer-relax model**, and **Perfumer-band model**. The scientific runtime and models are configured automatically; you do not need to install Python, download the scientific models, or select their paths.

The 27B conversational model and other chat LLMs are **not bundled**. Connect an existing local or provider service in the workspace settings. Git Bash, WSL, Quantum ESPRESSO (QE), MPI, pseudopotentials, and the optional material library are also separate components. This guide covers the desktop edition; the existing [source installation guide](INSTALL.md) describes the separate source workflow.

## Install and open the app

1. Obtain `Perfumer-Setup-1.5.1-win-x64.exe` from an owner-approved distribution when available. Access and distribution permissions still apply.
2. Run the installer as your normal Windows user. It installs for the current user, allows you to choose the application directory, and creates **Perfumer** shortcuts on the desktop and in the Start menu. The installer does not request administrator elevation.
3. Open **Perfumer** from a shortcut or run the installed `Perfumer.exe`. The installer does not launch it automatically.
4. On first launch, Perfumer opens a skippable setup guide above the workspace. Review the included scientific models, install optional QE, then connect an existing local LLM or an API service and choose its context budget. You can return through **File → Dependencies & models…** or **Ctrl+,**. Scientific verification runs only when requested; no model directory browsing is needed.

The installer initially selects Chinese on Chinese-language Windows systems (Simplified or Traditional as appropriate), and English on other systems. Its language selector lets you change this choice. Normal installation shows a wizard, extraction progress, and file details. The `/S` command-line option deliberately hides the installer UI for unattended installation; omit it for normal interactive use. Installer language is separate from the application's interface-language setting.

The installer is unsigned; no code-signing certificate is configured. Windows may display an unknown-publisher or reputation warning. Obtain the file from the approved distributor and compare its SHA256 with the hash supplied for that exact build before deciding whether to run it. A matching hash identifies the file; it does not establish publisher identity.

The bundled runtime and weights make the installer substantially larger than an interface-only package. Allow space for both the downloaded installer and the installed application. The installer extracts files directly into the application directory using NSIS zlib compression; extraction progress reflects the files being written. Installation time depends on the computer and destination storage. Installing the bundled scientific components does not require a separate Python or model download.

Perfumer starts its own local service on an available loopback port. Use its application window; the source launcher's fixed browser address does not apply to this edition. Closing the main window asks local tasks to stop and then shuts down the app's service. Finish or cancel important calculations before closing.

## Connect your existing LLM service

Open **Settings / LLM connection** in the workspace. For an external service, select **OpenAI**, **Claude / Anthropic**, **DeepSeek**, **书生 / Shanghai AI Lab (Sage-A1.5)**, or **Custom / OpenAI-compatible** under **Provider**. The presets fill an endpoint and suggested model; the endpoint, model ID, and API key remain editable. Enter a model available to your account that supports tool calls. Claude uses the Anthropic Messages protocol. An already-running local service, including Ollama, can also be used.

Click **Test connection** to send one short fixed test message. It sends no conversations, attachments, or tools, reports success with response latency or a connection error, and times out after 20 seconds. The provider may count it as API usage. A successful test checks the connection; it does not establish that every tool or scientific workflow will work. Testing does not save settings: use **Save** to apply them.

New connections default to **128K Auto**. Perfumer reads the selected model's capacity metadata when available and applies that limit. For supported exact provider models, official documentation can supply a fallback; otherwise the interface clearly labels 128K as unverified and offers a manual budget. Existing configured or manual budgets are preserved. The older unconfigured 16K placeholder upgrades to 128K Auto. Input, output, and reserved space share this budget; detecting capacity does not stress-test a full-length request.

Leaving the key blank reuses a saved key only when the provider and endpoint are unchanged. Selecting a different preset clears the visible key; enter the key for the intended destination. Perfumer does not reuse a saved key for a different provider or endpoint.

Perfumer Desktop does not install, download, start, or manage the 27B chat model, other LLM weights, or an LLM service. Start your local service separately and enter its actual endpoint. The interface can open without an LLM; conversational features require a working connection. The bundled scientific models do not provide conversational responses.

## Bundled scientific components

The application configures these components from its installed resources:

| Component | Purpose |
| --- | --- |
| Portable scientific Python runtime | Executes the scientific tools with the included Python packages; no user Python installation is needed |
| Perfumer-relax model | Provides the machine-learning pre-relaxation model |
| Perfumer-band model | Provides the 2.0 periodic Hermitian model with checkpoint-matched schema and normalization |

The prepared runtime contains CPython **3.12.10**, CPU PyTorch **2.5.1+cpu**, mace-torch **0.3.16**, e3nn **0.4.4**, ASE **3.29.0**, NumPy **2.5.4**, SciPy **1.18.1**, spglib **2.7.0**, and h5py **3.16.0**, plus their dependencies. Its complete package inventory and licenses are included under `resources/perfumer/runtime/python/`; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

The scientific runtime includes Microsoft Visual C++ x64 runtime DLLs from redistributable **14.51.36247.0**, placed beside the embedded Python executable so native scientific packages can find them. Perfumer does not run a separate Microsoft redistributable installer. The DLL provenance manifest and official end-user license are retained in the runtime's `licenses/` directory. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for the Microsoft redistribution conditions applicable to this private build.

Use **Verify included models** to compare installed scientific files with the pinned SHA256 hashes, and **Check scientific runtime** to test the embedded Python packages. These checks do not download or install anything. See [VALIDATION.md](VALIDATION.md) for source checks and each build's delivery-directory acceptance report for installer and complete-workflow evidence; source regression does not replace package acceptance. Clean Windows machine/VM validation is not included; runtime imports and file hashes do not prove a complete scientific workflow.

For ordinary prediction, upload a structure or select an available material and ask for its band plot. The worker automatically selects missing band ranks and the reference in the model's training-compatible basis. After relaxation it inherits reliable source evidence only through verified geometry lineage; otherwise it records a training-PAW estimate. Actual QE pseudopotential counts remain separate from model request counts and ranks. Routine setup does not ask you to fill these technical fields. Advanced explicit overrides remain available; both sources are retained in result details and exports. An automatic choice does not verify occupations, metallicity or a physical band gap.

The source band checkpoint is `Perfumer-band-model.pt`, installed as `models/Perfumer-band-model.pt`, 181,990,056 bytes, with SHA256:

```text
3711b9c95a1a26425831d71c55c4fd650be15509dd8e124ece46079addbfba3e
```

The independent model used for pre-relaxation is installed as `models/Perfumer-relax-model.model` and has SHA256:

```text
b25e6621e140d565a4796421209ad045259de06bdb5d37009e380064d8091e95
```

The band model (release 3.0.0) uses its own feature schema and checkpoint normalization. It does not load the relaxation weights or a separate band-normalization NPZ file.

These hashes identify the approved scientific files. The two scientific models have independent weights and validation contracts. Band checkpoints of earlier releases (v1.1.0 and 2.0.0) are incompatible and must not be substituted. See [MODELS.md](MODELS.md) for the scientific protocol and limitations; its instructions for manually obtaining assets apply to source installations, while this authorized desktop package includes them.

Direct band prediction can use the bundled scientific components without QE refinement. The 1.5.1 worker supplies the model's fixed 12-rank window and energy reference automatically; advanced explicit values or a validated full v2 input remain supported. A formula still needs an actual compatible crystal structure, and estimated electronic choices are recorded as estimates. The complete relaxation workflow still requires separately configured QE and its dependencies. Missing external dependencies are reported when the corresponding tools run.

## Optional Git Bash and material library

Agent shell commands require separately installed Git for Windows. In **Dependencies & models**, select its Git Bash `bash.exe` or `sh.exe`, click **Save optional paths**, and restart Perfumer. Opening the interface does not require Git Bash.

For optional material lookup, expand **Advanced paths** and select an authorized **Input-only material library folder** containing `library.sqlite3` and `manifest.json`. The private material corpus is not included in the installer. **Download starter materials** remains unavailable until the repository and starter package are public. Uploaded and built-in structure workflows do not require it.

Optional file and folder selections must use existing absolute paths. The selected files stay where you put them. Click **Save optional paths** and restart Perfumer to apply changes.

## Optional QE relaxation on Windows

QE is optional and is downloaded separately from the desktop installer. In **File → Dependencies & models…**, choose **Install QE environment** to create a dedicated Perfumer WSL 2 environment. Setup downloads SHA256-pinned Ubuntu Base 24.04.5, micromamba 2.9.0, the QE 7.5 binary environment and its dependencies, and SSSP 1.3.0 pseudopotentials. The 50 conda-forge packages total 234,733,493 bytes; the Linux image, package manager, and pseudopotentials require additional downloads and disk space. QE is installed from binaries, without compiling QE on your computer.

The cumulative task budget is 256 rounds and 800,000,000 tokens; model context capacity remains a separate limit. Usage/status appears at the upper right beneath the header and hides while Results is open. Narrow windows reserve a separate top row so messages and the composer remain unobstructed.

If WSL 2 is unavailable, **Install Windows prerequisite…** starts Windows setup, which requests administrator permission and may require a restart. After restarting, return to this window and choose **Resume QE setup**. The ordinary Perfumer application installer remains per-user and does not request elevation.

QE setup shows its current phase and download progress. You can continue using the workspace, cancel setup, or close Perfumer; **Resume QE setup** reuses completed downloads. Setup verifies the private environment with a real silicon calculation before marking it ready. **Check QE environment** checks dependencies and pseudopotentials without submitting another calculation. The initial configuration uses one MPI rank so it also works with a limited WSL CPU allocation. See the accompanying [VALIDATION.md](VALIDATION.md) for the checks actually performed for this build.

An existing custom QE configuration stays selected until you choose **Use this QE environment** and restart Perfumer. To keep your own WSL/QE/MPI installation, expand **Advanced paths** and configure it as follows:

1. Copy `agent/perfumer/qe-config.example.json` from the application resources or source checkout to your personal Perfumer data folder as `data/qe-config.json`, or to another location you control.
2. Edit the copy to match your WSL distribution, `pw.x` and MPI executable paths, SSSP metadata, pseudopotential directory, and calculation settings. Example paths are placeholders and must match your installation.
3. Select that file under **QE configuration (.json)** in **Dependencies & models**, click **Save optional paths**, and restart Perfumer. If no file is selected, the desktop service looks for `%APPDATA%\Perfumer\data\qe-config.json`.
4. Check that pseudopotentials exist for the requested elements. Selecting a JSON file does not verify QE execution. QE validation happens when the scientific workflow runs.

The application checks pseudopotential hashes and actual QE execution, convergence, final force, and geometry before accepting a relaxed result. Its QE workflow uses fixed-cell, non-spin-polarized PBE without explicit SOC. It does not perform magnetic-ground-state searches, variable-cell optimization, or QE band calculations. Direct ML band prediction may skip relaxation and labels the input as unrelaxed. See [MODELS.md](MODELS.md) for scientific limits.

## Personal files, updates, and removal

Scientific model updates are available under **Dependencies & models → Scientific model updates**. The included model is **Perfumer-band model**. When the publisher configures a trusted public channel, use **Check for updates**, download the offered compatible version, then choose **Use selected version** and restart. Download progress reflects actual bytes; signature, SHA256, exact size and a scientific load check must pass before a version is installed. You can select the included version again to roll back. Running calculations retain their original model paths until restart.

No public model channel is configured in this release, so checking is disabled with an explicit explanation. No local model folder needs to be selected. The update format and publisher configuration are documented in [MODEL-UPDATES.md](docs/MODEL-UPDATES.md). Only a compatible Band Model checkpoint can change through this protocol; a different feature architecture or schema requires an application update.

The application's English/Chinese setting synchronizes the workspace, setup guide, desktop menus and About page. Subpages use top-right close controls and support Escape where appropriate. **Help → About Perfumer** gives a concise workflow introduction and the development-unit names in the selected language. Secondary desktop windows show the Perfumer brand and window controls; the File, Edit, View and Help menus stay in the main workspace.

Drag the divider beside Results to adjust its width. With the divider focused, arrow keys also adjust the panel. Settings can be moved by its heading and resized from its resize control; its content scrolls within the dialog. These layout changes do not change scientific result data.

The default personal profile is `%APPDATA%\Perfumer`. Open it through **File → Open personal data folder**. Application resources, including the bundled scientific runtime and models, are separate from this personal profile.

To change that folder, use **Settings → Personal folder → Change folder**, or the personal-folder section in **Dependencies & models**. Select an existing empty folder and choose **Copy and restart**. Perfumer stops its own running work, copies personal settings and research data, verifies the copied files, and switches folders after restart. Finish important calculations before starting a migration. The original folder is retained; a failed copy does not replace the active profile. Do not manually delete the original directory after migration: managed QE environments and downloaded scientific model updates continue to use their original paths.

The folder-selection pointer and Electron cache are stored separately under the local application-data directory. An explicit `PERFUMER_DESKTOP_DATA_DIR` override takes precedence and disables folder migration for that run. Development and automated-test profiles are isolated from the production folder selection.

| Location in the profile | Contents |
| --- | --- |
| `data\` | Conversations, uploads, results, application configuration, and other workspace data |
| `desktop-settings.json` | Optional component settings and selected paths |
| `desktop-onboarding.json` | First-launch setup progress and whether it was completed or deferred |
| `data\model-updates\` | Verified model versions, resumable downloads and the restart selection |
| `desktop.log`, `desktop.log.previous` | Desktop and local-service diagnostics; the previous log exists after rotation |
| `desktop-instance.json` | Running-instance information; removed during normal shutdown |
| `data\runtime\qe\` | Optional managed QE setup state, downloads, logs, and private WSL environment |

The desktop app does not import the source launcher's `PERFUMER_*` dependency or port settings. An explicitly set `PERFUMER_DESKTOP_DATA_DIR` can choose another profile directory before launch. Do not point separate running instances at the same profile.

Back up the personal profile and any externally selected library or QE configuration before updating or moving to another computer. The profile can contain API credentials and private research data; keep it out of application packages and public bug reports. A backup of path settings does not copy the external files those paths reference. Install Perfumer again on the destination computer to obtain its bundled runtime and models.

Close Perfumer before running an updated installer. Updates and uninstall are configured to retain the personal profile. To uninstall, use Windows **Settings → Apps → Installed apps → Perfumer → Uninstall**. Uninstall removes the installed application and its bundled components. To remove personal data as well, close Perfumer, back up anything you need, and separately delete the profile directory. Files selected elsewhere remain in their own locations. A profile retained from an earlier build may also contain an old optional `runtime\science` environment or `python-install.log`; those are not the bundled runtime.

The optional managed QE environment and its WSL registration also remain after application uninstall. If you no longer need them, remove that Perfumer-owned distribution separately using Windows/WSL tools before deleting its profile files; other WSL distributions are independent.

## Troubleshooting

| Symptom | Action |
| --- | --- |
| The interface opens but chat does not work | Check the model name, endpoint, and API key in **Settings / LLM connection**; start your existing local LLM service separately. |
| Bundled scientific components are missing or fail their checks | Read `desktop.log`, confirm the installer came from the approved distribution, and reinstall the matching desktop build. The normal setup flow does not require a user Python installation or model path selection. |
| A model hash does not match | Do not substitute old weights. Obtain a corrected installer from the approved distributor. |
| Shell commands cannot start | Install Git for Windows and select its Git Bash executable. |
| QE cannot run | Resume or check the managed QE environment, or check your selected QE JSON, WSL distribution, executables, MPI, and pseudopotentials. File selection alone is not an execution check. |
| An optional path reports missing | Restore the file or select its new location, save, and restart Perfumer. |
| The local service exits or startup times out | Read `desktop.log` in the personal profile. Remove credentials and private content before sharing diagnostics. |

## Build the desktop installer from source

Building requires an authorized source checkout, Windows x64, Node.js 22.19 or newer with npm, and network access for build dependencies. The desktop package pins Electron **44.7.2** and electron-builder **26.15.3**, with an NSIS installer target. These are build dependencies; end users do not need to install them separately.

The ordinary Git source archive does not supply the private scientific bundle inputs. Prepare the portable runtime using `desktop/scripts/prepare-science-runtime.py`, including its package licenses and corresponding source archives, then set these build-only environment variables to your authorized local inputs:

| Variable | Build input |
| --- | --- |
| `PERFUMER_BUILD_PYTHON_DIR` | Prepared portable scientific Python runtime directory |
| `PERFUMER_BUILD_BAND_CHECKPOINT` | Band checkpoint file matching the pinned Perfumer-band model hash above |
| `PERFUMER_BUILD_MACE_MODEL` | Independent relaxation model file matching the pinned hash above |

Use your own absolute paths for these build inputs. Do not substitute a developer virtual environment or a directory containing personal data. The staged runtime is installed under `resources/perfumer/runtime/python`; model assets are installed under `resources/perfumer/models`. The desktop application selects those locations automatically.

From the repository root, once the authorized bundle inputs are prepared and the build variables are set:

```powershell
Set-Location agent/perfumer
npm ci --ignore-scripts
Set-Location ../../desktop
npm ci
npm run dist
```

`npm run dist` stages the application and bundled scientific components, then builds the installer without publishing it. The expected output, relative to the repository root, is:

```text
desktop/dist/Perfumer-Setup-1.5.1-win-x64.exe
```

The build script generates an installer from the pinned electron-builder templates, enables native Unicode NSIS extraction with zlib compression, and uses a temporary source junction to avoid compiler limits caused by a deep checkout path. It removes only that junction after building. The unused intermediate 7-Zip build archive retains the supported BCJ filter. `npm run check:installer` exercises Unicode extraction, destination-file preservation, and installer language selection. `npm run benchmark:installer` runs a diagnostic payload benchmark; measured extraction time excludes subsequent hash verification and does not replace a timed installation of the final product installer.

Include only the approved application, scientific runtime, and authorized model assets. Exclude personal profiles, credentials, private conversations, chat LLM weights, material corpora, and personal deployment files. Preserve the bundled license and notice files and required corresponding source archives.

Successful packaging alone does not establish that installation, shortcuts, embedded Python imports, scientific execution, upgrades, or uninstall work on a clean Windows machine. The prepared runtime's manifest records successful isolated/relocated import, dependency, and structure-inspection checks. See the accompanying [VALIDATION.md](VALIDATION.md) for checks against this installer. Clean Windows machine/VM validation is not included. Record checks against the exact installer before describing it as verified.

## Distribution and licensing

The scientific models are included in this private desktop package with the user's authorization. That authorization does not grant a public redistribution license. The package's `UNLICENSED` status does not grant permission to redistribute Perfumer's own code or installer; obtain the owner's authorization for distribution.

Third-party components, including Electron, portable Python, and the scientific Python packages, retain their own licenses and notices, including applicable GPL, LGPL, and MPL terms. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and the packaged license files. Preserve required notices and corresponding source materials when distributing an authorized installer. Perfumer's private licensing does not replace third-party license obligations.

The bundled Microsoft Visual C++ runtime has separate Microsoft terms. Its end-user license and verified source-package signature do not grant redistribution rights. Applicable Visual Studio license coverage must be established before external distribution; the private build does not make a public redistribution grant.

Chat LLMs and services, QE/MPI, pseudopotentials, and material libraries remain separate and have their own applicable terms. Neither bundling a scientific file nor matching its hash establishes unrestricted redistribution rights. Confirm the applicable permissions before distributing an installer or any additional asset bundle.
