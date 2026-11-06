# 相对 12 槽能带模型 · 8.89M

宽度 256 的八层联合厄米谱模型使用固定的 12 个相对槽位。训练使用平面内存映射缓存、批量损失、打包传输和可恢复的训练状态。

模型为 256 宽、8 层。主模型 8,805,431 个参数，结构辅助 82,561 个，总计 **8,887,992**。Git 标签为 `band-relative12slot-8.89m-v1.0.0`。

[训练配置](configs/train_889m.json) 保留此实验的参数、损失、优化器和批次设置，使用组件内相对路径 `prepared/` 和 `data/`。完整训练运行 `python train.py --config configs/train_889m.json`。推理运行 `python predict.py --checkpoint <checkpoint.pt> --input <request.json> --output <result.json> --device cpu`。共享的数据准备步骤见[版本对照](../README.md)。

[source_manifest.json](source_manifest.json) 记录源码校验值、数据指纹和训练配置来源。
