Perfumer-Band：relative-12slot 可训练模型包（2026-11-02）

一、交付内容
这是原 periodic_hermitian_jointloss_20261029 模型针对清理后 JSONL 的适配代码包。
保留周期晶体消息传递、独立 query-to-atom attention、联合厄米谱头和结构辅助任务。
主模型 24,175,991 参数；结构辅助模块 131,713 参数；合计 24,307,704（约 24.31M）。
这里的 M 指参数个数，不是文件大小。代码包不包含训练完成的权重；验证中产生的临时权重未打包。
原实验、旧 checkpoint 和原始数据均未改写。旧 checkpoint 不能直接 resume 到此版本。

二、数据绑定
数据文件：D:\Zhiwei\20261102\merged_relative_12slot_clean_v1_20261102\merged_training_relative_12slot_v1_20261102.jsonl
SHA256：5fb3b5ccc68dc4beb6354bdef94eb17d35e9764547ea479a67362e15bfe59806
126,824 条全部保留：TRAIN 121,557；VAL 2,644；TEST 2,623。
金属 88,810；非金属 38,014。按约分后的组成族确定性划分，比例区间 96%/2%/2%。
同一组成族以及同输入的不同标签版本均不会跨 split；未隔离、平均或修补冲突标签。
特征统计、类别词表、能量 RMS 缩放仅拟合 TRAIN。能量 scale=3.8359598889040933 eV，无能量平移。
输入字段形状/类型目录由全部输入扫描得到，不使用留出集的数值统计、类别词表或标签。
prepared/ 已包含全量校验、行索引、split、特征 schema 和归一化；未包含 16.76GB 原数据副本或全量图缓存。

三、这次适配改变了什么
输入输出均使用 relative-12slot-v1，新接口拒绝旧版绝对序号 schema。
删除旧 absolute-rank encoder。新增任务类型与金属首个实际 K 点的周期 Fourier 条件编码。
agent 在 input 中明确指定 metal_fermi_window/fermi_zero 或 nonmetal_band_edge/shared_vbm_zero。
模型不自动判断金属类型，不读 occupied count、绝对能带序号、数值参考能量或 output 标签作为输入。
金属仍沿用首个实际 K 点选定的 6+6 槽位，全路径固定，不在路径断点重选。
非金属沿用原来的最高 6 个占据/最低 6 个空带，共用 VBM=0。
首 K 锚点仅是输入中的几何条件，不是能带序号；同一锚点下预测与查询排列、数量和分块无关。
所有实际 K 点、原通道顺序、能量零点和 mask 保留；不裁切、不插值、不逐 K 点换带或重新平移。
训练张量转换为 FP32，因此存在正常的浮点表示舍入；原 JSONL 及其数字文本保持不变。
厄米头输出 12 个有序本征值；这是隐变量谱模型，不宣称恢复真实 Kohn–Sham Hamiltonian。

四、本机使用（PowerShell，在解压目录打开终端）
已验证环境：Python 3.12.10，torch 2.6.0+cu124，numpy 2.2.6，ase 3.26.0。

  $py = 'D:\Zhiwei\perfumer2\.venv\Scripts\python.exe'

建议先构建全量周期图缓存以减少训练期间的解析和邻居图开销：
  & $py .\build_cache.py --prepared .\prepared --workers 6 --shard-records 128

缓存只在完成后启用；未构建时仍可直接从 JSONL 逐行训练。缓存构建失败的目录须保留或移走，
重新构建需要空 cache 目录，避免误把不完整缓存作为完成结果。

全新训练：
  .\Train.ps1
  或 & $py .\train.py --config .\configs\train_24m.json

续训：
  .\Train.ps1 -Resume

安全暂停：在对应 runs/relative24m 目录创建名为 PAUSE 的文件；当前更新结束后保存 latest.pt 并退出。
恢复前删除这个 PAUSE 文件，再执行 -Resume。也可 Ctrl+C；异常退出以最近一次成功 checkpoint 为准。
默认每 500 次更新保存 latest.pt，每轮全 VAL 后保存 latest.pt；best.pt 依据全权重复合验证目标选择。
训练日志 training.jsonl、validation.jsonl、status.json、config.json、model_summary.json 均在 run 目录。
模型、优化器、调度器、epoch/offset 和随机状态一起保存；CUDA 不承诺跨进程逐 bit 一致。

若数据移动或换机器，不要直接复用旧路径/时间戳绑定。重新生成 prepared 并修改配置 prepared_dir：
  & $py .\prepare.py --source '新位置\merged_training_relative_12slot_v1_20261102.jsonl' --output .\prepared_relocated --workers 6 --expected-sha256 5fb3b5ccc68dc4beb6354bdef94eb17d35e9764547ea479a67362e15bfe59806
配置中相对路径以模型包根目录为基准；实际特征维度、能量缩放和无 SOC 轴列从 prepared 自动读取。
更换数据后请新建 run；禁止使用旧 schema、旧缓存或旧权重冒充本版本训练结果。

五、训练设置与评估边界
默认 200 epochs，无 early stopping；effective batch=32，microbatch<=16。
每个 microbatch 的 edges 上限 30,000，channel×K 上限 16,384；超大单个材料保持完整，不截断。
FP32、TF32 关闭；AdamW，峰值 LR 2e-4，最低 3e-6，warmup 1,000 更新，weight decay 1e-4，clip=1。
验证平台调度 factor=0.5、patience=8。可根据硬件实测调整 microbatch、worker 和缓存预算。
复合目标：材料平均 MAE/0.10eV + 0.25×shape-Huber + 0.10×log-RMS-Huber + 0.10×edge-Huber。
辅助谱项 warmup 1,000 更新；评估始终使用全权重，避免各 epoch 的验证目标因 warmup 不可比。
结构任务每 4 更新选最多 2 个不同组成族的 TRAIN 材料，权重 0.02。
训练仅评估 VAL，不使用 TEST 调参。TEST 保留在数据索引中；本包未声称任何训练后的泛化成绩。
本版 split/保留冲突策略与旧 run 不同，旧验证分数不能直接与此版比较。

六、预测
input_only.json 可以是新 schema 的裸 input 对象，或外层含 input 字符串的记录。
不需要 output、原 band index、occupied count 或数值参考零点。输入必须给出目标类型和真实自旋条件。

  & $py .\predict.py --checkpoint .\runs\relative24m\best.pt --input .\input_only.json --output .\prediction.json --device cuda

输出 [真实通道数, 全部 K 点数, 12]；预测文件的 mask 表示提供的预测有效，不是复用隐藏 GT 的 mask。
本次源数据没有提供 SOC-on 训练覆盖；代码支持 spinor 接口不等于已具备 SOC-on 预测能力。

七、验证与复现
reports/acceptance_cpu.json 和 acceptance_cuda.json：完整 24.31M 配置，真实金属/非金属 × 单/双通道样本，
源标签 FP32 一致性、输入隔离、厄米性、周期性、查询排列/子集/分块、全权重验证、梯度和 AdamW 更新。
reports/end_to_end.json：12 条真实记录的独立 fixture，准备/并行缓存/Windows worker/训练/续训/预测。
该集成测试用 64 宽、2 层小模型隔离训练器流程；24M 本体测试在上面两份报告中。
CPU 恢复训练的随机状态一致，权重与不中断训练在 2e-6 容差内一致；不宣称逐 bit 可重复。

  & $py .\tests\acceptance.py --device cpu --report .\reports\acceptance_cpu_rerun.json
  & $py .\tests\acceptance.py --device cuda --report .\reports\acceptance_cuda_rerun.json
  & $py .\tests\end_to_end.py --work-dir '任意新的临时测试目录' --report .\reports\end_to_end_rerun.json

reports/source_origin.json 记录旧源码来源和 SHA256；reports/package_manifest.json 记录本包绑定和文件哈希。
当前交付为适配后的可训练包，未启动 24M 正式训练。8–9M 本机训练由用户另行指定的新 ultra 聊天接手。
