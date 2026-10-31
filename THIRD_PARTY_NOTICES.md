# Third-party notices

Perfumer's product labels do not replace the identities or licenses of its underlying components.

The unchanged browser bundles in `agent/perfumer/web/lib` retain their original headers. License texts and upstream notices are provided under `licenses/`.

| Component | Upstream | License / notes |
| --- | --- | --- |
| 3Dmol.js | https://github.com/3dmol/3Dmol.js | BSD-3-Clause; contains additional upstream components identified in its license |
| Apache ECharts | https://github.com/apache/echarts | Apache-2.0 and included notices |
| Marked | https://github.com/markedjs/marked | MIT |
| DOMPurify | https://github.com/cure53/DOMPurify | Apache-2.0 / MPL-2.0 dual licensing |
| pi-agent-core / pi-ai | package metadata in `package-lock.json` | Installed by npm; upstream package licenses apply |
| MACE, ASE, PyTorch, NumPy, SciPy, spglib, h5py and dependencies | Bundled Python package metadata | Included in the authorized desktop installer; installed separately for source use. Upstream licenses and notices apply. |
| Quantum ESPRESSO / MPI | https://www.quantum-espresso.org | Installed separately; not bundled |
| SSSP pseudopotentials | https://sssp.materialscloud.org/ | Downloaded separately with corresponding provenance and licenses |
| Assumed MP-style PAW selection metadata | pymatgen v2025.6.14 MPRelaxSet configuration; VASP public valence tables | pymatgen MIT notice in `licenses/pymatgen-MIT.txt`; factual valence counts only, no POTCAR files. Used as an unverified input-selection prior, not an actual training-pseudopotential claim. Source URLs and snapshot hashes are recorded in `band_valence_defaults.json`. |
| User-selected LLM | User-configured provider or local runtime | Not bundled; model/provider terms apply |

Scientific checkpoints are the owner's existing supplied files. They are included in the private desktop package with the user's authorization and remain outside Git. This release makes no new claim about their training-data rights or public redistribution license. No license is granted here for Perfumer's own source code beyond permissions separately given by the owner. `UNLICENSED` in package metadata applies to Perfumer's own code, not to third-party software or the rights granted by its licenses.

## Windows desktop distribution

The desktop edition bundles Electron 44.7.2 (MIT), including Node.js, Chromium and their third-party components. The installed directory retains `LICENSE.electron.txt` and `LICENSES.chromium.html`. The build uses electron-builder 26.15.3 (MIT) and NSIS 3.0.4.1; build dependencies are not application runtime dependencies.

The packaged application contains `resources/perfumer/NODE-DEPENDENCIES.json`, an inventory of the locked runtime npm packages and their declared licenses, and preserves their package license files. The inspected runtime dependencies declare MIT, Apache-2.0, BSD-3-Clause, ISC, 0BSD or Unlicense. Existing browser-library notices under `licenses/` remain included. `PACKAGED-FILES.json` records the staged runtime file hashes.

The installer includes portable CPython **3.12.10** and the scientific packages listed below. The prepared runtime contains 48 installed Python distributions, including transitive dependencies. The complete version and declared-license inventory is at `resources/perfumer/runtime/python/licenses/PACKAGE-LICENSE-INVENTORY.json`; the runtime manifest is `resources/perfumer/runtime/python/runtime.json`.

| Scientific package | Bundled version |
| --- | --- |
| PyTorch | 2.5.1+cpu |
| mace-torch | 0.3.16 |
| e3nn | 0.4.4 |
| ASE | 3.29.0 |
| NumPy | 2.5.4 |
| SciPy | 1.18.1 |
| spglib | 2.7.0 |
| h5py | 3.16.0 |

CPython's `LICENSE.txt`, its published SPDX metadata, and package metadata/license files are retained in the installed runtime. Package source files and native dependencies may carry additional notices; the inventory supplements those files and does not replace them. The CPython download was compared with the SHA256 published in its SPDX document; this check is not a Sigstore signature verification.

The scientific runtime also includes the Microsoft Visual C++ x64 Minimum Runtime DLL family from the official **14.51.36247.0** redistributable. The source package's Windows Authenticode signature was checked as valid for Microsoft Corporation; its SHA256 and individual DLL provenance are recorded in `resources/perfumer/runtime/python/licenses/MICROSOFT-VC-RUNTIME.json`. The DLLs, including `msvcp140.dll` and the matching `vcruntime140` components, are placed beside `python.exe`. They were extracted from the redistributable without running its installer. The official end-user license document and a plain-text copy are retained under `resources/perfumer/runtime/python/licenses/microsoft-vc-runtime/`.

These Microsoft binaries remain subject to Microsoft terms. This is a private build; neither a valid Microsoft signature nor the redistributable end-user license establishes permission to redistribute the DLLs. Microsoft limits redistribution to licensed Visual Studio users under the applicable software license terms. Applicable Visual Studio license coverage must be established before external distribution; this package makes no public redistribution grant. See [Microsoft's redistribution documentation](https://learn.microsoft.com/en-us/cpp/windows/redistributing-visual-cpp-files?view=msvc-170). Because the DLLs are bundled beside Python, their servicing requires an updated Perfumer package.

The runtime includes dependencies with copyleft terms: ASE declares LGPL-2.1-or-later; matscipy includes an LGPL license; python-hostlist declares GPL2+; orjson declares MPL-2.0 AND (Apache-2.0 OR MIT); tqdm declares MPL-2.0 AND MIT. Corresponding upstream source archives for ASE 3.29.0, matscipy 1.3.1, python-hostlist 2.3.0, orjson 3.13.0, and tqdm 4.70.1 are included under `resources/perfumer/runtime/python/third-party-source/`, together with `SOURCE-MANIFEST.json` and upstream metadata recording their source URLs and SHA256 hashes. Preserve all applicable notices and source materials.

Matplotlib and Pillow include FreeType code. This distribution uses FreeType under the FreeType License (FTL) and acknowledges the [FreeType Project](https://freetype.org). The retained FreeType license credits:

> Copyright 1996-2002, 2006 by David Turner, Robert Wilhelm, and Werner Lemberg

The full FTL text is retained in `resources/perfumer/runtime/python/Lib/site-packages/pillow-12.3.0.dist-info/licenses/LICENSE`; Matplotlib's own retained `LICENSE` identifies its FreeType component and the FTL option. NumPy and SciPy also retain GCC runtime notices under GPL-3.0-or-later WITH GCC-exception-3.1, including the full exception text. These native-component notices remain part of their package license files.

The installed scientific libraries, their metadata, and source archives remain accessible outside the application ASAR. This inventory records the shipped components and declared terms; it is not a conclusion about application-license compatibility or permission for unrestricted public redistribution. Private packaging authorization does not replace third-party obligations.

**Perfumer-relax model** and **Perfumer-band model** are product labels for the included scientific assets. The relaxation model remains independent. Band 2.0 uses its checkpoint-matched periodic Hermitian network, schema and normalization; its source fingerprints are retained in model provenance. `resources/perfumer/SCIENCE-BUNDLE.json` records the selected bundle, and [DESKTOP-INSTALL.md](DESKTOP-INSTALL.md) records the pinned scientific hashes. Renaming or bundling an asset does not change its rights or provenance.

Git Bash, Ollama, chat LLM weights (including the 27B model), private material corpora, WSL, QE/MPI, and pseudopotentials are not included in the installer. User-selected services and assets retain their separate terms. Provider presets and **Test connection** do not grant a provider account, model access, or API credits. No signing certificate or public redistribution permission for private scientific assets is implied.

The optional managed QE setup downloads Ubuntu Base 24.04.5, micromamba 2.9.0, a pinned conda-forge QE 7.5 dependency environment, and SSSP 1.3.0 PBE efficiency pseudopotentials separately. These downloads retain their own package licenses and source/provenance records. Setup retains SSSP's license and README, package license files, and download notices in the managed environment. This download feature does not change their licenses or grant unrestricted redistribution of a combined Linux image or pseudopotential bundle.

## About-page artwork

At the user's request, the private desktop build includes the Arknights **Perfumer / 调香师 — Species Plantarum / 植物种志** illustration as a subdued background on its About page. The original image is unchanged; CSS applies grayscale, opacity and a white overlay. The illustration was retrieved on 2026-10-16 from the [BWiki character page](https://wiki.biligame.com/arknights/%E8%B0%83%E9%A6%99%E5%B8%88). Its source URL and SHA256 are recorded in `desktop/assets/ARTWORK-NOTICE.json` inside the application.

Arknights artwork belongs to Hypergryph / Yostar and its respective rights holders. Perfumer is independent of Arknights; no affiliation or endorsement is implied. This repository does not grant a redistribution license for that artwork. No AI-generated illustration is used.

## About-page institutional identifiers

At the user's request, About names the Institute of Advanced Energy (IAE), Kyoto University, and the College of Computer Science, Sichuan University, as the development units. The IAE mark and Sichuan University logotype were obtained from their official institutional websites on 2026-10-16. The university logotype is paired with the college name; it is not a separate college emblem. Source URLs and SHA256 hashes are retained in `desktop/assets/INSTITUTION-NOTICE.json`.

The source images are unchanged. CSS renders the transparent white Sichuan University logotype in black for the light interface. Institutional names and marks remain the property of their respective owners; this repository grants no license to those marks or claim of institutional endorsement. No AI-generated image is used.


## Token accounting (1.4.0-rc.1)

js-tiktoken 1.0.21 (MIT) supplies local o200k_base/cl100k_base tokenizer data for recognized model families. Its package license is bundled under the runtime node_modules directory and listed in NODE-DEPENDENCIES.json. Unknown model families use a conservative local estimate. No prompt is sent to a tokenizer service.
