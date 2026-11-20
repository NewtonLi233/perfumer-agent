# Perfumer

Perfumer is a Windows desktop workspace for materials calculations. Describe a task in Chinese or English, and its assistant loads crystal structures, relaxes them with the **Perfumer-relax model** and **Quantum ESPRESSO**, and predicts band structures and band gaps with the **Perfumer-band model**. The calculations run on your own computer; results stay in your personal folder.

**Current version: 1.6.1** · [Release notes](docs/RELEASE-1.6.1.md) · [Changelog](CHANGELOG.md) · [Download](https://github.com/NewtonLi233/perfumer-agent/releases/latest)

## What it does

- **Structures.** Upload CIF, POSCAR/CONTCAR, extended XYZ, XSF, Quantum ESPRESSO input or output, or JSON files, or look a material up on the Materials Project. Inspect symmetry and layers, cut monolayers, build supercells, stack two to four 2D layers into heterostructures, and generate substitution and strain candidates from a parent crystal.
- **Relaxation.** The Perfumer-relax model (a MACE machine-learning potential) pre-relaxes the structure, and Quantum ESPRESSO refines it with PBE. A run that does not converge is reported as such, never as a relaxed result.
- **Band prediction.** The Perfumer-band model (release 3.0.0) predicts the band structure along a high-symmetry path and reports the band gap, whether it is direct or indirect, and the bands and k points of the band edges. On 2,607 held-out test materials, the median error of the predicted band energies is 0.157 eV per material, and a prediction takes a median of 97 ms on two cores of an Intel Core i9-13900H CPU.
- **Workspace.** Each conversation shows its tool calls as a timeline; the Results panel shows the structure, the band plot and the calculation details, with downloads of the data and structures.
- **Optional online research.** Google Search (with your own Google API key) and reading public web pages. Both are off until you turn them on.

The Perfumer-band model predicts end to end: it takes the crystal structure and returns the band energies along the k path directly, with no DFT calculation in between. See [Models and scientific scope](MODELS.md).

## System requirements

- Windows 10 or 11, 64-bit (x64). There is no macOS or Linux desktop version.
- About 770 MB for the installer download and about 2.3 GB of disk space for the installed application. The optional Quantum ESPRESSO environment needs more.
- Free memory: about 0.75 GiB for a band prediction and 1.125 GiB for a relaxation, plus 5 % of the computer's memory as reserve.
- An account with a chat-model service that supports tool calls: OpenAI, Claude (Anthropic), DeepSeek, Shanghai AI Lab Sage-A1.5, or any OpenAI-compatible endpoint, including a model served on your own computer. Chat models are not included.
- For relaxation only: WSL 2 and the Quantum ESPRESSO environment that Perfumer installs for you (see below).

The Python runtime, the Perfumer-relax model and the Perfumer-band model are included in the installer. You do not need to install Python or download models.

## Install

1. Download `Perfumer-Setup-1.6.1-win-x64.exe` from the [latest release](https://github.com/NewtonLi233/perfumer-agent/releases/latest). If you want to check the file, compare its SHA256 with the one listed on the release page:

   ```powershell
   Get-FileHash .\Perfumer-Setup-1.6.1-win-x64.exe -Algorithm SHA256
   ```

2. Run the installer. It is not code-signed, so Windows may show **Windows protected your PC**; choose **More info → Run anyway**. The installer runs for your Windows user and does not ask for administrator rights. It lets you choose the folder and creates **Perfumer** shortcuts on the desktop and in the Start menu.
3. Open **Perfumer**. The first start prepares the scientific environment and can take a little longer.
4. A short **Getting started** guide opens with three steps: scientific tools, chat model and context, and a first task. You can skip it and return later through **File → Open getting started**.

To update, close Perfumer and run the newer installer. Your conversations, results and settings are kept.

## Set up

### Connect a chat model

The assistant needs a chat model to run tasks. Without one, the workspace opens but tasks cannot start.

1. Open **File → Settings** (or press **Ctrl+,**) and choose **Connection**.
2. Select your provider, enter the model ID and your API key. For a model on your own computer, choose **Custom / OpenAI-compatible** and enter its address.
3. Click **Test connection**, then **Save**.

### Optional: Quantum ESPRESSO for relaxation

Band prediction works without Quantum ESPRESSO; relaxation needs it.

1. Open **File → Dependencies & models** and choose **Install QE environment**.
2. If WSL 2 is not installed yet, Perfumer asks Windows to install it. This needs administrator permission and a restart; afterwards open Perfumer again and choose **Resume QE setup**.
3. Perfumer downloads a private Ubuntu environment, Quantum ESPRESSO 7.5 and the SSSP 1.3.0 pseudopotentials, then checks them with a real silicon calculation. You can keep working while it runs.

### Optional: Materials Project and web search

In **Settings → Research**, enter a [Materials Project API key](https://next-gen.materialsproject.org/api) and click **Test Materials Project**. Google Search and web page reading are configured on the same page; entering a key turns its service on.

## Try it

The start page offers three built-in examples:

- **WSe₂ – full workflow:** inspect a WSe₂ monolayer, relax it and predict its bands.
- **GaAs – band prediction:** predict and plot the bands of zinc-blende GaAs without relaxation.
- **GaAs+P – candidate design:** substitute P for As with ±2 % strain, generate up to six candidates and compare their band gaps.

Or write your own request, for example:

> Find mp-2815 (MoS₂) on the Materials Project and predict its band structure.

> Stack MoSe₂ on WSe₂ in AB stacking and plot the bands of the bilayer.

## Your data

Conversations, uploads, results and settings are stored in your personal folder, `%APPDATA%\Perfumer` by default (**File → Open personal data folder**). You can move it in **Settings**. The folder contains your API keys: do not share it or attach it to bug reports. Updating or uninstalling Perfumer keeps this folder.

To uninstall, use **Windows Settings → Apps → Installed apps → Perfumer → Uninstall**. To remove your data as well, delete the personal folder afterwards. The Quantum ESPRESSO environment is a separate WSL distribution and is removed with the WSL tools.

More details: [Desktop installation guide](DESKTOP-INSTALL.md).

## Scientific scope

- Quantum ESPRESSO relaxations are fixed-cell, non-spin-polarized PBE without spin-orbit coupling.
- The Perfumer-band model needs a cell with at least 12 valence electrons.
- Predicted gaps, candidate structures and suggested properties are estimates; they do not establish stability or synthesizability.

See [MODELS.md](MODELS.md) for the models, their training and their limits.

## For developers

The repository contains the application source (`agent/perfumer`), the Electron shell (`desktop`) and the band-model code (`band_package`, `band8-prediction`). Building the installer and running from source need inputs that are not in the repository; see [Build the desktop installer](DESKTOP-INSTALL.md#build-the-desktop-installer-from-source) and [Source installation](INSTALL.md). The regression tests run without those inputs:

```powershell
cd agent/perfumer
npm ci --ignore-scripts
npm run test:release
cd ../..
python agent/perfumer/scripts/test-science.py
node --test desktop/tests/*.test.mjs
```

## License

Perfumer is private software; access to this repository and to the installer does not grant a license to redistribute it. Third-party components keep their own licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
