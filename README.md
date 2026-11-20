# Windows 1.5.2

Standalone Band training source: [relative-12slot 24.31M, source v1.0.0](band_models/relative12slot_24m/README.md). This separately versioned research package includes source, configuration and validation evidence; it does not replace the desktop model or include datasets/checkpoints. See the [Band source version index](band_models/README.md).

新版：普通材料、虚拟候选和弛豫后的预测统一使用 Perfumer-band model 标准输入。修复自动选择已算出电子数、但模型条件中没有传入该数值的问题；模型目标条件、晶体类别和来源随结果保存。对话直接报告模型结果及数值，完整参数放在结果详情中。保留右上方用量浮窗、书生 Sage-A1.5 接入及 256 次请求 / 800M 词元预算。详见 [1.5.2 发布说明](docs/RELEASE-1.5.2.md)。

本次发布 Windows x64 版本，macOS 暂缓发布。

新增：Perfumer-relax model 独立签名更新/本地导入及回退；可选 Google Search 与 Web fetch；从真实母结构生成替位/应变虚拟候选，并导出 JSON/CIF/POSCAR、预测能带与 CSV 筛选表。附件名称与会话标题分离。已修复会话文件越界、API 重定向、任务取消、数值上下文预算与语言切换竞态。

Google Search 使用单独配置的 Google API 密钥（默认搜索模型 `gemini-3.8-flash`）；Web fetch 不要求密钥。两者都可跳过，默认关闭。开启后可用于对话研究，当前请求要求离线时保持离线。真实上传结构优先；没有结构时通过已启用的联网功能查找、下载、解析实际结构，否则提示上传或配置联网。搜索摘要不能替代晶体坐标。虚拟候选与预测能带不能证明稳定性、可合成性或未计算的新性质。

本地文件工具限定当前会话；不再提供通用 shell。原始输出仍保留必要的技术来源，第三方许可证保留在 `THIRD_PARTY_NOTICES.md`。

---

# Perfumer

A local materials-science workspace for crystal structures, relaxation, and band prediction. Describe a task in English or Chinese, upload a CIF/POSCAR/JSON structure, and inspect the geometry, predicted bands, optimization traces, and downloadable results in one workspace.

Perfumer Desktop **1.5.2** packages this materials research application as a Windows app with a white interface, **Perfumer-relax model**, **Perfumer-band model**, and their scientific Python runtime included. This repository also contains the application source. Repository access and desktop distribution require the owner's authorization; existing third-party licenses and notices still apply.

## What it does

- **Structure workflows:** inspect crystal symmetry and bonded layers; prepare monolayers with vacuum; preserve uploaded geometry unless you explicitly request a transformation or relaxation.
- **Real calculations:** Perfumer-relax model pre-relaxation (MACE/FIRE; 100 fixed steps by default), followed by actual Quantum ESPRESSO/PBE refinement, then Perfumer-band model with the pinned Perfumer-band model checkpoint. Failed or unconverged QE runs cannot be presented as successful relaxation.
- **Input-only material library:** search formulas or MP IDs and explicitly load a candidate. Exact geometry matching can reuse the original full k path and known conditions, then run new model inference. Reference energy arrays are never reused as predictions.
- **Usable conversations:** staged attachments, short titles, archive/delete menus, persistent sidebar, per-turn response language, and one send/stop button. UI language is independent of response language.
- **Inspect and export:** light crystal/displacement views, spin-channel selection, unchanged raw prediction values, collapsible downloads, and result ZIP archives.
- **Automatic band setup:** ordinary requests need no band-index or `vb`/`fermi` questionnaire. The worker preserves a training-compatible source basis through verified relaxation lineage, or records a training-PAW estimate. Actual QE pseudopotential counts remain separate from model request counts and ranks. Advanced overrides remain available.
- **Internal electronic-state evidence:** a compact read-only metadata index retains 113,318 supported records from the newer 114,852-record fixed-index source to help choose the request automatically. It stores no reference spectra or crystal coordinates, has no separate settings/module, and falls back to estimated selection when a compatible unique decision is unavailable. Recorded fixed ranks retain their evidence type and do not become verified physical occupations.
- **LLM connections:** OpenAI, Claude / Anthropic, DeepSeek and Shanghai AI Lab Sage-A1.5 presets, plus custom OpenAI-compatible endpoints and existing local services. **Test connection** checks the entered endpoint and model before use. Chat LLM weights, including the 27B model, are not bundled.
- **Explicit web access:** web tools are registered only when the current user request asks for online access. Results include actual sources; authenticated structure downloads still require the appropriate credentials.

## Windows desktop installer

Obtain `Perfumer-Setup-1.5.2-win-x64.exe` from the approved distributor when the release is available. It installs for your Windows user, creates desktop and Start menu shortcuts, and opens as `Perfumer.exe`. Electron supplies the UI runtime; the included Python **3.12.10**, CPU PyTorch **2.5.1+cpu**, and scientific models are configured automatically. No separate Python installation or scientific model download/path selection is needed.

Perfumer opens the workspace directly. Open **File → Dependencies & models…** for **Verify included models**, **Check scientific runtime**, optional managed QE setup, or advanced Git Bash, material-library, and QE paths. The optional QE setup downloads its own WSL 2 environment, QE 7.5 binary packages, and verified SSSP pseudopotentials; Windows WSL prerequisites may require administrator permission and a restart. Configure your existing chat service in **Settings / LLM connection** and use **Test connection**. New context settings use 128K Auto with capacity detection and an editable manual budget.

The installer shows extraction progress and initially uses Chinese on Chinese-language Windows systems, English elsewhere; a language selector allows an override. The installer is unsigned. See [VALIDATION.md](VALIDATION.md) for source checks and each build's delivery-directory acceptance report for installer and complete-workflow evidence; source regression does not replace package acceptance. Clean Windows machine/VM validation is not included. See [Desktop installation](DESKTOP-INSTALL.md) for installation, retained personal data, and build instructions.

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

> Predict and plot the bands of built-in Al directly. Skip relaxation.

> Relax the built-in WSe2 monolayer for 100 fixed AI steps, complete QE refinement, and predict its bands.

> Search the local material library for Dy2H6O6 and show the available candidates.

> Read the official Materials Project API documentation online and cite the source.

## Data and reproducibility

User conversations, uploads, credentials, logs, workspaces, and local deployment paths are excluded from Git and the installer. The desktop edition keeps its personal profile under `%APPDATA%\Perfumer` and retains it during updates and uninstall. Source installations use `data/` unless `PERFUMER_DATA_DIR` selects another location. Conversation export/import is documented in [Memory and migration](docs/MEMORY.md).

Predicted energies remain the raw model output: an automatic or explicit `vb` choice supplies a reference convention and does **not** force the predicted VBM to zero. Automatic rank/reference selection is recorded as an estimate where evidence is incomplete; it does not independently verify occupations, a physical gap or metallicity. Plot interpolation does not alter samples, gaps, CSV, or JSON. QE uses fixed-cell, non-spin-polarized PBE without explicit SOC. ML bands are predictions, not QE/DFT band calculations. See [scientific scope](docs/MODELS.md) and [validation](docs/VALIDATION.md).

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
