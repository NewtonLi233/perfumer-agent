# 发布验证

本次对独立、无用户数据的发布目录执行了以下验证：

- 从 lockfile 执行 `npm ci` 成功。
- 11 组 Node 发布回归脚本通过，覆盖能带原始点保持、上下文预算、跨模型记忆、便携导入导出、会话永久删除、界面语言和日志展示、原子位移摘要。
- Python 原子运动测试 13 项通过；原始能带值与导出精度测试 8 项通过。
- 从发布目录严格加载能带检查点并对默认 GeSi 进行实际 CPU 推理成功，输出 12 条带。
- Windows 启动、重复启动复用、健康检查和停止脚本通过；隔离数据目录首次启动会话列表为空。
- 科学模型 SHA-256 与当前工作站文件一致；发布清单排除会话、工作区、密钥、本机配置、虚拟环境和日志。

测试环境为 Windows、Node.js 24.19.0、Python 3.12.10 和 CPU Torch 2.5.1。Node 依赖最低要求为 22.19.0。Python 科学测试复用了工作站中已安装的依赖；本次没有在第二台机器重新安装整个 Python / QE 环境。

此发布验证没有重新发起真实 LLM 或 QE 计算；QE 实际调用流程沿用当前工作站版本。模拟 QE 的解析与错误处理测试不等同于一次真实 DFT 计算。新机器应按安装说明配置 QE 和赝势后，先对小结构检查输入、输出及收敛证据。

运行方法：

```powershell
cd agent/perfumer
npm run test:release
..\..\.venv\Scripts\python.exe scripts/test-atomic-motion.py
..\..\.venv\Scripts\python.exe scripts/test-band-smoothing.py
```

主回归入口使用隔离临时数据。其余 `test-*.mjs` 是开发辅助脚本，单独运行前应查看各脚本的环境要求并设置独立 `PERFUMER_DATA_DIR`，不要针对真实用户数据目录运行开发测试。
