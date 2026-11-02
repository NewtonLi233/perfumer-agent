# Perfumer Band relative-12slot 24.31M — source 1.0.0

这是 2026-11-02 已验证交付包的首次 Git 导入。主模型 **24,175,991** 参数，结构辅助 **131,713** 参数，总计 **24,307,704**。`hidden_dim=448`、8 层周期消息传递、独立 query-to-atom attention、联合厄米谱头；从随机初始化开始训练。它是可训练源码包，未启动本版本的 24M 正式训练，不含训练完成的权重。

本次导入的源码哈希、语法和参数量检查通过；完整 CPU 验收复测在本机 torch 2.6.0+cu124 的反向传播阶段发生 Windows 原生 access violation。原 CPU/CUDA 通过报告仍作为历史证据保留，此次复测失败单独记录，原因尚未定位；部署前应在目标训练环境重新验收，详见 [VALIDATION.md](VALIDATION.md)。

专属标签：`band-relative12slot-24m-v1.0.0`。本版本不替换桌面应用当前使用的 Band 模型。原始代码、配置和报告按字节保留；新补充内容只有版本管理、入库核验和换机路径配置工具。来源日期与实际导入时间见 [import_provenance.json](reports/import_provenance.json)，不把来源日期伪装成 Git 提交日期。

## 文件与验证范围

- `perfumer_relative12/`、根目录入口、`configs/train_24m.json`、`tests/`：原始 24M 交付源码。
- `reference_metadata/`：原数据清单、特征 schema、TRAIN 归一化的小型参考快照，**不是完整 prepared 数据集**。40MB 行索引不入库。
- `reports/original/`：原有 CPU/CUDA 验收、集成测试、CUDA 训练器 smoke、来源及原始包清单。原清单描述完整本地交付包，含若干未纳入 Git 的文件；当前入库映射以 `import_provenance.json` 为准。
- [VALIDATION.md](VALIDATION.md)：已有验证与这次导入复核的边界。
- [CHANGELOG.md](CHANGELOG.md)：新旧 24M 契约变化和 checkpoint 兼容性。
- `docs/original_package_readme.txt`：原交付说明原文，其 `prepared/` 已随完整包提供的说法不适用于这个精简 Git 源码包。

## 数据和接口契约

输入 schema 为 `perfumer-band-model-input-relative-12slot-v1`，输出为 `perfumer-band-model-output-relative-12slot-v1`，轴语义为 `fixed_full_path_12_slots`。实际校验规则在 `perfumer_relative12/contract.py`。

Agent 必须明确指定金属 `metal_fermi_window/fermi_zero` 或非金属 `nonmetal_band_edge/shared_vbm_zero`。绝对 band index、occupied count 和 numeric reference offset 不进入模型。金属使用首个实际 K 点的周期 Fourier 条件，固定首点选定的 6+6 槽位贯穿全部路径；非金属的模型锚点条件置零。能量分别沿用 EF=0 或共享 VBM=0 的标签约定，不增加数值能量平移。

完整实际 K 点、通道顺序、mask 和相对能量保留；不裁切、不插值、不在断点重选槽位。相同输入锚点下，查询排列、子集和分块互不影响。厄米头产生 12 个有序本征值；它是隐变量谱模型，不声称恢复真实 Kohn–Sham Hamiltonian。模型接口支持 spinor，但原 TRAIN 没有 SOC-on 覆盖。

| 数据项 | 值 |
| --- | --- |
| 源文件 | `merged_training_relative_12slot_v1_20261102.jsonl` |
| 字节数 | 16,763,571,160 |
| SHA256 | `5fb3b5ccc68dc4beb6354bdef94eb17d35e9764547ea479a67362e15bfe59806` |
| 原 prepared fingerprint | `67e2e2c847f14fb1f88f268d1028ff5c5c3b95675330939db56f718f94ee13cb` |
| 总记录 | 126,824，全部保留 |
| TRAIN / VAL / TEST | 121,557 / 2,644 / 2,623 |
| 划分 | 约分组成族隔离，seed 20261102，96/2/2 哈希区间 |
| 冲突标签 | 全部不同标签版本保留，不隔离、不平均、不修补 |
| 统计与缩放 | 只拟合 TRAIN；能量 RMS scale 3.8359598889040933 eV，无平移 |

输入字段形状/类型目录扫描所有输入，不使用留出集数值统计、类别词表或标签。TEST 不参与调参。原始数据、权重及其取得权限由数据所有者单独管理，不提供公开下载。

## 从 Git 源码复现

以下命令在本目录执行。使用 Python 3.12；原包验证环境为 Python 3.12.10、torch 2.6.0+cu124、numpy 2.2.6、ase 3.26.0。`requirements.txt` 固定 Python 包版本；CUDA wheel 和驱动需与目标机器匹配。不要在正在使用的训练环境中安装或改依赖。

```powershell
python -m venv .venv
$py = (Resolve-Path .venv\Scripts\python.exe).Path
& $py -m pip install -r requirements.txt
& $py tools/verify_import.py

# 数据由有权限的私有存储提供；使用新的、空的 prepared 目录。
$source = 'X:\private-data\merged_training_relative_12slot_v1_20261102.jsonl'
& $py prepare.py --source $source --output prepared --workers 6 --expected-sha256 5fb3b5ccc68dc4beb6354bdef94eb17d35e9764547ea479a67362e15bfe59806

# 生成忽略入库的本机配置；检查源指纹和完整索引，并拒绝已有运行目录。
& $py tools/make_local_config.py --prepared prepared --run-dir runs/relative24m-new --output configs/train_24m.local.json

# 可选：为本次新训练构建完整周期图缓存；不使用其他实验缓存。
& $py build_cache.py --prepared prepared --workers 6 --shard-records 128

# 在准备训练的独立机器/资源上执行。
& $py train.py --config configs/train_24m.local.json
```

`make_local_config.py` 只更改数据、输出路径和设备，默认仍为 CUDA；不会改模型、损失、优化器或批次设置。CPU 可指定 `--device cpu`。原 `Train.ps1` 保留原交付的本机路径默认值，跨机器建议使用上面的 Python 入口和本机配置。

换机时必须重新运行 prepare，不能把参考清单改路径后当作完整 prepared 使用。生成器核验原始数据 SHA256；`RelativeDataset` 核验元数据和源文件绑定。不同平台的元数据序列化可能使 prepared fingerprint 改变，实际以新 manifest 为准；使用新的 run，禁止跨 fingerprint 续训。数据源与现有目录保持只读，不覆盖任何旧 checkpoint。

## 训练与恢复

200 epochs，无 early stop；effective batch 32，microbatch 最多 16，edge cap 30,000，channel×K cap 16,384，`k_chunk_size=4096`，workers 4、CPU threads 2。超大单个材料保持完整。FP32，TF32 关闭。AdamW 峰值 LR 2e-4、最低 3e-6、warmup 1,000 更新、weight decay 1e-4、clip 1；全 VAL 目标驱动 ReduceLROnPlateau，factor 0.5、patience 8。

材料平均谱目标为 MAE/0.10eV + 0.25×shape-Huber + 0.10×log-RMS-Huber + 0.10×edge-Huber；尺度、交叉阈值及退化边处理以 `configs/train_24m.json` 为准。辅助谱项 warmup 1,000 更新，VAL 始终使用完整权重选 best。结构辅助每 4 更新最多取 2 个不同组成族，权重 0.02，包含 masked species、denoising、consistency 和 variance regularization。

每 500 更新及每轮全 VAL 后保存 latest；best 由全权重复合 VAL 目标选择。只对自己这次运行创建 `runs/relative24m-new/PAUSE` 可在更新边界保存退出；移除该标志后执行：

```powershell
& $py train.py --config configs/train_24m.local.json --resume
```

原 24M 训练器带 OS 单实例锁与临时文件原子替换；保存模型、辅助、优化器、调度器、epoch/offset、Python/Torch/CUDA RNG。这个冻结包**没有**后续小模型实验的 Windows 读句柄冲突重试、平面 mmap 加速和 NumPy RNG 恢复补丁，不能把那些验证算到本版本。原 CPU 续训验收为 2e-6 容差内一致，不承诺 GPU 跨进程逐 bit 相同。

## 推理和验收

```powershell
& $py predict.py --checkpoint runs/relative24m-new/best.pt --input input_only.json --output predictions/result.json --device cpu
& $py tests/acceptance.py --device cpu --report reports/rerun/acceptance_cpu.json
& $py tests/end_to_end.py --work-dir work/e2e-new --report reports/rerun/end_to_end.json
```

原测试入口读取本目录的 `prepared/`；必须先完成上述 prepare。输入为新 schema 的裸 input 对象或含 input 字符串的记录，不需要标签。输出为 `[真实通道数, 全部K点数, 12]`；预测 mask 表示提供的预测有效，不复用隐藏 GT mask。推理前请先创建输出父目录。新测试使用 CPU 和一次性工作目录；CUDA 验收需在另外可用的 GPU 上显式执行，不应干扰现有训练。

旧绝对索引 checkpoint、其他尺寸 checkpoint 和桌面 Band v1.0 权重均不可直接 resume。当前导入没有更新桌面模型接口，也没有发布新的预测性能结论。
