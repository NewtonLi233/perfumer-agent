# 相对 12 槽能带模型 · 15.68M 中心与相对谱分开监督版

模型输出金属参考中心 c 和相对谱 Z，最终能量为 Z+c。参考中心与相对谱获得独立监督，非金属沿用完整参考路径的共享 VBM。

模型为 352 宽、8 层。主模型 15,573,336 个参数，结构辅助 107,137 个，总计 **15,680,473**。Git 标签为 `band-relative12slot-centersplit-15.68m-v1.0.0`。

[训练配置](configs/train_center16m.json) 保留此实验的参数、损失、优化器和批次设置，使用组件内相对路径 `prepared/` 和 `data/`。完整训练运行 `python train.py --config configs/train_center16m.json`。推理运行 `python predict.py --checkpoint <checkpoint.pt> --input <request.json> --output <result.json> --device cpu`。共享的数据准备步骤见[版本对照](../README.md)。

[source_manifest.json](source_manifest.json) 记录源码校验值、数据指纹和训练配置来源。

## 训练样例

[metal_train.jsonl](examples/metal_train.jsonl) 是真实 TRAIN 记录 Dy₂Te₃，源行 35433。外层保留 `instruction`、`input`、`output` 三个字符串字段。目标数组按两个物理自旋、63 个 k 点和 12 个槽位排列。该记录在当前约化成分家族中唯一。

金属的监督中心 `c*` 取首 k 全部物理自旋及 12 槽的标签均值。`Z` 对应相对谱，`P=Z+c` 对应原参照下的预测。损失使用 `Huber((c-c*)/0.1)` 与有效点平均 `Huber((Z-(Y-c*))/0.1)`，两项权重各为 0.5。原始能量 MAE、shape、RMS 和 edge 项继续参与训练。旧材料偏差项及相对槽中心项的权重取 0。两项新监督在 1000 次成功更新内达到完整权重。

在本组件目录运行下列命令，可验证样例的哈希、TRAIN 归属、输出分解、两项损失及反向传播。示例使用 CPU 和随机初始化。

```sh
python examples/check_example.py
```

已保存的 [CPU 损失检查](reports/center_split_loss_acceptance_cpu.json) 和 [CUDA 梯度对照](reports/center_loss_cuda_parity.json) 记录了计算口径。
