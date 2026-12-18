# 技能特效总管统筹蓝图（Skill VFX Executive Producer）

面向「**一句粗糙提示词 → 专业全案拆解 → 4 大专家蓝图编排 → 合体实时预览与离线总览仪表盘**」的总控蓝图。

## 编排架构（使用原生 `bp.callBlueprint` / `flow.call-blueprint`）

1. **阶段 0 · 总管技术美术总监拆解（`executive_producer_agent`）**
   - 把粗糙需求（默认示例：*“人物动作为上身w形左腿伸直 右腿膝盖弯曲90度 膝盖向前顶一点 人物存在龙卷风之中”*）同时拆解为：
     - 完整 Markdown 制作说明书（素材表、动作扩写中/英提示词、由内向外 5 层特效结构、Unity/UE 模型/贴图/动作清单与前景防遮挡红线）；
     - 跨专家共享空间与时间标尺契约（`scene-contract.json`）及各专家结构化工单。
   - **前置策划确认门禁（`plan_review_gate`）**：先由人类核对拆解方案，确认通过后再派发下游专家，避免拆偏浪费 GPU 与 Token。
2. **阶段 1 · 双链路并发编排（`bp.parallel`）**
   - **链路 A（串行依赖）**：
     - 专家 1A：[blender-multi-agent-3d.bp](../blender-multi-agent-3d/blender-multi-agent-3d.bp)（`pipelineStage=rig_only`：建模物理分件与绑骨）
     - 专家 2：[blender-3d-motion-studio.bp](../blender-3d-motion-studio/blender-3d-motion-studio.bp)（`poseMode=aerial`：起飞 / 空中 W 形定姿循环 / 落地收势）
     - 专家 1B：[blender-multi-agent-3d.bp](../blender-multi-agent-3d/blender-multi-agent-3d.bp)（`pipelineStage=physics_only` + `windForceJson`：强上升龙卷风吹拂头发/衣摆/飘带物理烘焙）
   - **链路 B（并发扇出，单层失败隔离）**：
     - 专家 3：[multi-engine-vfx-studio.bp](../multi-engine-vfx-studio/multi-engine-vfx-studio.bp)（按层 `bp.forEach` 2 路并发，每层独立 `stageSlot` 互不覆盖，覆盖漏斗/螺旋风带/月牙风刃/地面风圈/上升气流/碎石/8 类语义贴图）
3. **阶段 2 · 合体合成与联合视觉质检**
   - 专家 4：[skill-scene-compositor.bp](../skill-scene-compositor/skill-scene-compositor.bp)（装配人物 + 5 层特效至 Godot 4 实时舞台、前景风带透明衰减 `<= 0.45`、联合视觉 Critic 审图，并导出 Unity C# 与 UE5 Python 一键合体脚本）
4. **阶段 3 & 4 · 制作总览仪表盘与终态审阅**
   - 确定性脚本 `scripts/build_production_overview.py` 汇总全部 4 个专家产物，生成自包含交互式暗色总览页面 `overview/index.html` 与画布内嵌表格预览，在终态门禁统一审阅交付。

## 诊断与回归测试

```sh
bp diagnose examples/blueprints/skill-vfx-producer/skill-vfx-producer.bp --plugin-dir examples/plugins --strict --json
bp inspect examples/blueprints/skill-vfx-producer/skill-vfx-producer.bp --plugin-dir examples/plugins --json
bp test examples/blueprints/skill-vfx-producer/skill-vfx-producer.bp-test.json --json
```
