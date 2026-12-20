# 单张照片 → 骨架确认 → 蒙皮 GLB（示例骨架）

[`photo-to-rigged-glb.bp`](photo-to-rigged-glb.bp) 是一个最小编排示例，演示如何用 BP Studio 将单图 3D 建模（Stable Fast 3D）与自动绑骨/蒙皮（UniRig）拆成带人工核查闸门（`bp.pause`）的三段流程：

1. 读取单张输入照片 `photo.png`，生成带贴图的网格；
2. 预测骨架 FBX 并在人工闸门暂停，允许先在 Blender 中检查或修正骨架；
3. 审核通过后计算蒙皮权重并导出最终 GLB，驳回则保留骨架并终止。

## 使用说明

本目录仅提供 `.bp` 编排模板，**不包含**外置推理脚本 `pipeline.py` 与默认素材 `photo.png`。实际运行前需在同目录提供支持 `mesh` / `skeleton` / `skin` / `export` 四个子命令的 `pipeline.py`（分别封装你的 Stable Fast 3D 与 UniRig 环境）以及输入照片。
