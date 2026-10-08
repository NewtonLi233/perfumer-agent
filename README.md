# Perfumer Agent

**用自然语言完成晶体结构处理、结构弛豫与能带预测的本地材料计算助手。**

[English introduction](README.en.md) · [下载与安装](docs/INSTALL.md) · [模型与计算方法](docs/MODELS.md) · [版本变化](CHANGELOG.md)

Perfumer 将对话式 LLM、结构处理工具、Perfumer relax model、真实的 Quantum ESPRESSO（QE）计算和 Perfumer band model 连接起来，在浏览器内展示结构、原子移动、能带与可下载结果。LLM 负责理解任务和调用工具；科学模型与 QE 负责计算。

本仓库为 **Private / 私有仓库**，只有仓库拥有者及获授权的协作者可以访问。此版本不附加新的开源授权。

## 这个版本可以做什么

- **结构处理：** 导入 CIF / JSON 等结构，展开晶体对称性；按要求提取完整单层并设置真空层，保留处理前后的来源信息。
- **两阶段弛豫：** Perfumer relax model 默认完成 100 个 AI 优化步，即使提前收敛也跑满；随后调用真实 QE `pw.x` 完成传统 DFT 弛豫。QE 缺失或失败会明确报错。
- **能带预测：** Perfumer band model 预测能带及相关分析。图中的平滑连接穿过原始预测点，不修改预测值、带隙或导出的原始数据。
- **原子移动：** 比较弛豫前后的逐原子位移、方向、最大值与 RMS，区分 AI、QE 和总变化，并展示实际记录的运动趋势。
- **可下载结果：** 在回答中附上结构 CIF / POSCAR / JSON、原子位移表、轨迹、QE 输入输出和原始能带数据等文件链接。
- **记忆与上下文：** 会话记忆、笔记、历史检索、上下文长度设置、导入导出与换机迁移。记忆由应用管理，可切换兼容的 LLM；上下文上限仍受提供商和模型约束。
- **界面与会话：** 可选中文或英文界面；回答跟随用户提问语言；完整标题、折叠计算日志、会话归档与删除。
- **界面体验：** 浅色 / 深色主题（默认跟随系统，可手动切换）；窄屏下侧栏变为抽屉，平板与手机可用；结果面板提供带隙 / VBM / CBM 概览、VBM / CBM 参考线、元素图例与晶格表、原始数据的复制与下载；对话框支持 Esc 与点击遮罩关闭。

## 下载

登录有权限的 GitHub 账户，打开 [v1.1.0 Release](https://github.com/NewtonLi233/perfumer-agent/releases/tag/v1.1.0)。

| 文件 | 用途 |
| --- | --- |
| `perfumer-agent-v1.1.0.zip` | 推荐：应用源码、默认示例、安装脚本和科学模型权重 |
| `SHA256SUMS.txt` | 下载文件完整性校验 |
| `perfumer-agent-v1.1.0-source.zip` | 完整目录结构的源码包，不含模型权重，供开发使用 |
| GitHub 自动生成的 Source code / 仓库 Download ZIP | GitHub 生成的仓库快照，不是可部署完整包；普通使用请下载上面的完整包 |

完整包不含 Node.js、Python 环境、LLM 权重、QE 可执行文件与赝势，需要按 [安装说明](docs/INSTALL.md) 配置。它不是免安装的独立 Windows 程序。此次浏览器发布将应用源码按目录保存在 Release ZIP 内，仓库首页保留介绍和安装文档。

## 快速开始（Windows）

1. 下载完整包并解压到普通本地目录，例如 `C:\Perfumer`；保留包内目录层级。
2. 安装 Node.js 22.19 或更新版本、Python 3.12、Git for Windows。运行 `Install-Perfumer.cmd` 安装应用依赖。
3. 双击 `Start-Perfumer.cmd`，打开 `http://127.0.0.1:8261`，在设置中填写你自己的兼容 API 地址、模型名称与密钥。
4. 配置 QE 和赝势后再运行完整的弛豫流程。详细命令、配置字段及故障排查见 [安装说明](docs/INSTALL.md)。

示例请求：

> 请把我上传的 WSe2 CIF 转换成单层，保留 20 Å 真空层，完成 100 步 AI 弛豫和 QE 弛豫，再预测能带，并提供所有结果文件。

> Relax the built-in GeSi structure and predict its band structure. Explain the atomic displacement directions and provide the downloadable files.

## 发布内容与数据

仅保留 `Al.json`、`Si.json`、`GeSi.json` 和历史演示 `GeSi.showcase.json`。历史演示用于界面展示，不代表本次运行完成了 QE。首次启动没有真实聊天记录。

真实对话、上传文件、计算工作区、记忆、API 密钥、本机配置和日志均不在发布包内。应用运行后生成的数据默认位于 `agent/perfumer`；可通过 `PERFUMER_DATA_DIR` 指定独立目录。迁移方法见 [记忆与迁移](docs/MEMORY.md)。

## 计算适用范围

当前 QE 流程是固定晶胞、非自旋极化的 PBE 弛豫，不包含 SOC；ML 预测能带不等同于 QE/DFT 能带。平滑图线只改善连接显示，不增加预测信息。用于研究时请保留原始输出，并按目标材料单独验证参数与结果。详见 [模型与计算方法](docs/MODELS.md)。

默认只监听本机回环地址。此版本面向单用户本地工作站，未实现面向公网的账户认证与多租户隔离，不应直接暴露到公网。

## 开发与验证

```powershell
cd agent/perfumer
npm ci
npm run test:release
```

Python 科学回归测试命令见 [验证说明](docs/VALIDATION.md)。

### 前端开发

前端位于 `agent/perfumer/web/`：`index.html` 包含页面结构与应用脚本，`app.css` 定义主题颜色变量（浅色与深色）和布局，`ui-language.js`、`band-display.js`、`memory.js`、`motion.js` 为独立模块；`lib/` 为自带的第三方库。只做界面开发时不需要 Python 环境和模型权重：安装 Node.js 22.19+ 后在任意平台运行

```bash
cd agent/perfumer && npm ci
PERFUMER_DATA_DIR=/path/to/scratch PERFUMER_HOST=127.0.0.1 node src/server.mjs
```

即可在 `http://127.0.0.1:8261` 预览页面与历史示例；实际调用工具仍需完整安装。请始终使用独立的 `PERFUMER_DATA_DIR`，避免把测试会话写入程序目录。界面测试（`scripts/test-ui-*.mjs`）在无浏览器的轻量 DOM 中运行真实的内嵌脚本，修改 `index.html` 时需保留其中的区段注释标记与元素 id。第三方组件保留其原有许可与署名，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
