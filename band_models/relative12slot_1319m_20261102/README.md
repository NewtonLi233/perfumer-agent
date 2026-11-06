# 相对 12 槽能带模型 · 13.19M

宽度从 256 增至 320，沿用固定 6+6 槽位、八层消息传递和相同的能谱损失。

模型为 320 宽、8 层。主模型 13,093,367 个参数，结构辅助 98,945 个，总计 **13,192,312**。Git 标签为 `band-relative12slot-13.19m-v1.0.0`。

[训练配置](configs/train_1319m.json) 保留此实验的参数、损失、优化器和批次设置，使用组件内相对路径 `prepared/` 和 `data/`。完整训练运行 `python train.py --config configs/train_1319m.json`。推理运行 `python predict.py --checkpoint <checkpoint.pt> --input <request.json> --output <result.json> --device cpu`。共享的数据准备步骤见[版本对照](../README.md)。

[source_manifest.json](source_manifest.json) 记录源码校验值、数据指纹和训练配置来源。
