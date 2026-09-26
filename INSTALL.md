# 下载与安装 / Download and installation

## 1. 获取发布包

先登录获授权的 GitHub 账户，再到 [v1.1.0 Release](https://github.com/NewtonLi233/perfumer-agent/releases/tag/v1.1.0) 下载 `perfumer-agent-v1.1.0.zip` 和 `SHA256SUMS.txt`。私有链接对未登录或无权限的账户可能返回 404。

PowerShell 校验：

```powershell
Get-FileHash .\perfumer-agent-v1.1.0.zip -Algorithm SHA256
```

将结果与 `SHA256SUMS.txt` 比较。解压后，项目根目录应直接包含 `Start-Perfumer.cmd`、`agent`、`band8-prediction`、`band_package`、`band_overfit` 与 `relax_package`。不要只移动 `agent/perfumer`。

`MODEL_MANIFEST.json` 记录四个科学模型文件的路径、大小与 SHA-256。开发者请下载专门的 `perfumer-agent-v1.1.0-source.zip` 获得完整源码目录，再从同版本完整包复制清单中的四个权重文件到相同相对路径。GitHub 自动生成的 Source code ZIP 只是仓库首页文件快照，不是完整应用包。

## 2. Windows 依赖

安装 [Node.js](https://nodejs.org/en/download) 22 或更新版本、[Python](https://www.python.org/downloads/) 3.12（64 位）和 [Git for Windows](https://git-scm.com/download/win)。Git Bash 供 Agent 的 shell 工具使用。重新打开终端后确认 `node --version`、`npm --version` 和 `py -3.12 --version` 可用。

在项目根目录双击 `Install-Perfumer.cmd`。该脚本会创建 `.venv`、从官方 PyTorch 源安装 CPU 版 Torch、安装 Python 包并运行 `npm ci`。已有配置不会被覆盖；首次安装仅复制无密钥的配置模板。

需要网络、若干 GB 空间。CPU 可以执行科学模型推理；实际内存与耗时取决于结构规模。27B 级本地 LLM 的内存需求另行计算，本包不附带该 LLM，远程兼容 API 也可以使用。

手动安装等价命令：

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install --upgrade pip
.\.venv\Scripts\python.exe -m pip install torch==2.5.1 --index-url https://download.pytorch.org/whl/cpu
.\.venv\Scripts\python.exe -m pip install -r agent/perfumer/requirements.txt
cd agent/perfumer
npm ci
Copy-Item config.example.json config.json
```

最后一步只适用于没有 `config.json` 的新安装。Torch 安装选项来自 [PyTorch 官方版本说明](https://pytorch.org/get-started/previous-versions/)。`requirements-reference.txt` 是原工作站的完整版本快照，供诊断对照；不保证适用于所有操作系统。

## 3. 启动与 LLM 设置

双击 `Start-Perfumer.cmd`。脚本会后台启动本地 Node 服务并打开 `http://127.0.0.1:8261`；重复点击会复用已启动的 Perfumer 服务。服务日志在项目根目录 `logs/`。在网页 Settings 中关闭内置模型选项，填写：

| 设置 | 内容 |
| --- | --- |
| API base URL | 提供商的兼容 API 根地址，通常以 `/v1` 结尾；不要填到 `/chat/completions` |
| Model | 提供商实际提供的模型 ID，必须支持工具调用和流式回复 |
| API key | 对应提供商的密钥；只保存在你本机，不提交 GitHub |
| Context length | 不超过模型和服务端实际支持的上下文长度；默认 16384 |
| Max output tokens | 给本次回答预留的输出预算 |

应用会压缩历史并保留结构化记忆，但不能扩大模型本身的上下文。远程 API 的 `context_length` 是应用预算，不会修改提供商的服务配置。

**使用自己的 Ollama：** 安装 [Ollama](https://ollama.com/download)，下载你选择的、支持工具调用的模型并启动服务。在应用中配置 `http://127.0.0.1:11434/v1` 和 `ollama list` 中的准确模型名。参见 [Ollama 官方兼容接口说明](https://docs.ollama.com/api/openai-compatibility)。上下文长度也需要在 Ollama 的模型/服务设置中配置。

原工作站的“内置模型”模式依赖端口 8262 上的 Ollama 服务及 `perfumer-qwen3.8:27b-q4` 这个本地别名。它不是本包附带的模型，也不是通用下载名称；新安装建议用自定义 API 模式接入你自己的模型。启动脚本不会自动下载数十 GB 的 LLM，也不会自动启动未配置的 Ollama。

可在项目根目录运行 `Create-Desktop-Shortcut.ps1` 创建桌面启动快捷方式。停止应用前先在网页取消正在进行的计算，再运行 `Stop-Perfumer.cmd`；停止脚本会拒绝中断仍在运行的任务。

## 4. Quantum ESPRESSO 与赝势

完整弛豫流程需要 QE；仅有 AI 模型无法完成 QE 阶段。

Windows 使用 WSL2 中的 Linux QE。按 [Microsoft WSL 安装说明](https://learn.microsoft.com/windows/wsl/install) 安装并完成 Ubuntu 初始化。按 [QE 官方安装指南](https://www.quantum-espresso.org/Doc/user_guide/node7.html) 安装 QE、兼容的 MPI 和 Python 3。原工作站验证过 QE 7.4.1；不同版本应自行验证数值与输出兼容性。

请在 WSL 中确认 `pw.x`、`mpirun` 与 `python3` 的真实位置；如果是自编译 QE，需要同时配置对应的 MPI 可执行文件和动态库目录。不要把示例中的路径当成你的已安装路径。

从 [Materials Cloud SSSP](https://sssp.materialscloud.org/) 获取 **SSSP 1.3.0 PBE efficiency** 的 JSON 元数据及相匹配的赝势文件，解压到本地目录。元数据与赝势必须属于同一套版本；程序会校验文件名、MD5，并使用推荐的波函数/电荷密度截断能。赝势未包含在本包中。

复制 `agent/perfumer/qe-config.example.json` 为同目录下的 `qe-config.json`，编辑：

- `wsl_distribution`：`wsl -l -q` 显示的发行版名称。
- `pw_executable` / `mpi_executable`：WSL 内的绝对路径，例如 `/usr/bin/pw.x`、`/usr/bin/mpirun`，以实际安装为准。
- `library_paths`：WSL 内额外动态库目录；系统安装通常可留空。
- `pseudo_metadata` / `pseudo_directory`：运行应用的 Windows Python 能读到的绝对路径，例如 `C:/Perfumer/sssp/...`；这里不是 WSL 路径。
- `mpi_ranks`：根据机器 CPU 资源设置；`timeout_seconds` 应大于 20。
- 其余收敛参数按研究对象调整。`soc` 必须为 `false`；当前实现不支持切换为 SOC 计算。

项目和计算数据应在可通过 `/mnt/<drive>` 访问的本地 Windows 磁盘，不支持把 QE 工作区放在 UNC 网络共享路径。

AI 的“100 步”与 QE 的 `nstep` 不同：AI 默认强制跑满 100 个优化步，QE 的 100 是离子步数上限，收敛后会提前结束。中途错误、取消或非有限值会终止计算，不会伪造剩余步数。

QE 使用固定晶胞、非自旋极化 PBE；自旋、SOC、变胞、专门的相关电子方法不在此版本流程中。二维材料的几何和真空要求会检查，带结构路径使用面内 k 点。

## 5. Linux（手动部署）

目录层级和权重路径保持不变。安装 Node.js 22.19+、Python 3.12、Bash、QE 与 MPI，然后：

```bash
python3.12 -m venv .venv
.venv/bin/python -m pip install torch==2.5.1 --index-url https://download.pytorch.org/whl/cpu
.venv/bin/python -m pip install -r agent/perfumer/requirements.txt
cd agent/perfumer
npm ci
cp config.example.json config.json
cp qe-config.example.json qe-config.json
# 编辑两个配置文件；Linux 的赝势路径也要改成 Linux 绝对路径。
PERFUMER_PYTHON="$(pwd)/../../.venv/bin/python" PERFUMER_HOST=127.0.0.1 node src/server.mjs
```

Linux 的 QE helper 直接在本机运行，忽略 WSL 发行版字段。Windows 是本次发布的主要本地验证环境，Linux 路径由代码支持但没有在本次发布中做完整 QE 端到端验证。macOS 的 QE 运行方式未验证。

## 6. 常见问题

| 现象 | 排查 |
| --- | --- |
| 无法下载 / 404 | 登录获授权账户；私有仓库没有匿名下载 |
| 首次界面显示模型未连接 | 配置自己的兼容 API；完整包不含 LLM |
| 模型文件不存在 | 下载完整 Release ZIP，保持根目录层级，并核对 `MODEL_MANIFEST.json` |
| 缺少 `qe-config.json` / 赝势错误 | 按第 4 节安装、配置；不会自动降级成假的 QE 结果 |
| 工具调用失败 | 确认模型支持工具调用、API 路径正确、Git Bash 可用 |
| 上下文超限 | 降低应用上下文预算，检查服务端实际限制和输出预算 |
| 端口 8261 被占用 | 检查原服务；或用 `PERFUMER_PORT` 设置另一个端口 |

The release contains source and scientific weights, not installed runtimes. On a new machine: install dependencies, configure an OpenAI-compatible tool-calling LLM, configure QE and matching SSSP pseudopotentials, then start the loopback web server. Never copy another user's API key or conversation directory into a distributable package.
