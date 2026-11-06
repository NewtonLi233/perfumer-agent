# Band 模型源码版本

下表按模型演进顺序列出发布源码。参数总数包含结构辅助目标。

| 版本 | 参数总数 | 输入与参考能量 | Git 标签 |
| --- | ---: | --- | --- |
| [新 agent v2.0](../band_package/v2/README.md) | 24,305,784 | 每个物理通道提供连续 12 个绝对能量秩，网络按请求的 EF 或 VBM 约定学习能量 | 源码与 step 367308 权重的指纹绑定 |
| [初版 relative12slot 24.31M](relative12slot_24m/README.md) | 24,307,704 | 结构及物理条件预测固定 6+6 相对槽位，绝对秩从输入中移除 | `band-relative12slot-24m-v1.0.0` |
| [8.89M](relative12slot_889m_20261102/README.md) | 8,887,992 | 宽度 256，加入生产训练的数据缓存和批量计算 | `band-relative12slot-8.89m-v1.0.0` |
| [13.19M](relative12slot_1319m_20261102/README.md) | 13,192,312 | 宽度 320，沿用相对槽位目标 | `band-relative12slot-13.19m-v1.0.0` |
| [15.68M 参考对齐版](relative12slot_refalign_16m_20261103/README.md) | 15,680,473 | 宽度 352，共享 VBM 对齐、金属可学习偏移和材料偏差监督 | `band-relative12slot-refalign-15.68m-v1.0.0` |
| [15.68M 中心与相对谱分开监督版](relative12slot_centersplit_16m_20261105/README.md) | 15,680,473 | 同规模，把金属参考中心和相对谱分开监督 | `band-relative12slot-centersplit-15.68m-v1.0.0` |

最新版附有[一条真实 TRAIN JSONL 样例](relative12slot_centersplit_16m_20261105/examples/metal_train.jsonl)和[可在 CPU 运行的损失示例](relative12slot_centersplit_16m_20261105/examples/check_example.py)。

## 复现方式

四个生产版本各自包含对应的模型、训练、推理和数据处理源码。每版 `source_manifest.json` 给出导入文件的 SHA256 和源实验名称。训练权重与完整数据集由项目的模型和数据存储管理。

在所选组件目录中使用 Python 3.12，安装 `requirements.txt` 的依赖。完整训练数据使用 `data/merged_training_relative_12slot_v1_20261102.jsonl`。准备步骤如下。

```sh
python -m perfumer_relative12.prepare --source data/merged_training_relative_12slot_v1_20261102.jsonl --output prepared --seed 20261102 --expected-sha256 5fb3b5ccc68dc4beb6354bdef94eb17d35e9764547ea479a67362e15bfe59806
python -m perfumer_relative12.build_cache --prepared prepared
python -m perfumer_relative12.flat_cache --prepared prepared
```

数据按约化成分家族分成 TRAIN 121,557、VAL 2,644、TEST 2,623 条。每版 README 给出对应的训练配置。可在仓库根目录运行 `python band_models/verify_training_snapshots.py` 核对源码清单。
