# 相对 12 槽能带模型 · 15.68M 参考对齐版

宽度增至 352。非金属按完整参考路径上各物理自旋的第 6 槽最高值对齐 VBM。金属用首 k 全谱均值固定内部零点，再学习一个跨自旋共享的偏移。材料平均偏差和相对槽中心两项 Huber 损失各取 0.1 权重。

模型为 352 宽、8 层。主模型 15,573,336 个参数，结构辅助 107,137 个，总计 **15,680,473**。Git 标签为 `band-relative12slot-refalign-15.68m-v1.0.0`。

[训练配置](configs/train_ref16m.json) 保留此实验的参数、损失、优化器和批次设置，使用组件内相对路径 `prepared/` 和 `data/`。完整训练运行 `python train.py --config configs/train_ref16m.json`。推理运行 `python predict.py --checkpoint <checkpoint.pt> --input <request.json> --output <result.json> --device cpu`。共享的数据准备步骤见[版本对照](../README.md)。

[source_manifest.json](source_manifest.json) 记录源码校验值、数据指纹和训练配置来源。
