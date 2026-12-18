# Blender 多专家 Agent 3D 生产蓝图（方案 A · 自选交付 · 分项目记忆）

一套面向 **Blender 4.x / 5.x** 的多 Agent 协同 3D 资产生产蓝图，把**文字/图片生 3D、建模重拓扑分件、绑骨动作、布料物理、视觉质检闭环、自选多格式交付、分项目长期演进记忆**收口到一张 Audit-First 白盒主蓝图中。

- **主蓝图**：[`blender-multi-agent-3d.bp`](blender-multi-agent-3d.bp)
- **回归测试套件**：[`blender-multi-agent-3d.bp-test.json`](blender-multi-agent-3d.bp-test.json)

## 1. 整体架构（1 张主图 + 6 个子图 + 6 位专职 Agent）

```text
[左侧画布参数：projectId / assetId / brief / genEngine / motionSource / physicsMode / deliveryFormats]
  ├─▶ 读取 projects/<projectId>/memory/project-memory.json（按项目严格隔离，首次自动初始化）
  ├─▶ 阶段 0 · Director Agent（需求拆解 → AssetSpec.json；缺关键信息时 ask-when-needed 提问）
  ├─▶ 阶段 1 · stage1_acquire_3d（Tripo 文生/单图/四视图 | Hunyuan3D 四视图 | 复用已有 GLB）
  ├─▶ 阶段 2 · stage2_model_retopo（Modeler Agent 拓扑/UV/分件 + 无头 Blender 建模 QA）
  ├─▶ 阶段 3 · stage3_rig_motion（自动绑骨 + Rig & Motion Agent 脏权重清理/动作重定向 + 绑骨 QA）
  ├─▶ 阶段 4 · stage4_cloth_physics_qa（forRange 闭环：Cloth & Physics Agent / blender-cloth 插件
  │                                      → 3x4 拼图渲染 → 多模态 Critic 精准路由调参或跨角色修复）
  ├─▶ 画布 3D 交互预览（model3d.preview）+ 人工审阅门禁（human_review_gate）
  │     ├─ 通过 ─▶ 阶段 5 · stage5_export_delivery（按所选格式批量导出交付物）
  │     │         ─▶ 阶段 6 · stage6_distill_memory（正样本强化：更新黄金参数基线与好结果范例）
  │     └─ 驳回 ─▶ 落盘 human-feedback.json（供下轮定向续修）
  │               ─▶ 阶段 6 · stage6_distill_memory（负样本免疫：沉淀避坑规则并校准 Critic 标准）
```

## 2. 6 位专职 Agent 与 Skill 分工

所有技能保存在 [`skills/`](skills/) 目录，蓝图运行时自动注入对应角色，也可直接导入 BP Studio 的全局 Skills 面板复用：

| 角色 | Skill 文件 | 核心职责 |
| :--- | :--- | :--- |
| 资产总监 Director | [`skills/01-asset-director/SKILL.md`](skills/01-asset-director/SKILL.md) | 吸收项目记忆，拆解 `AssetSpec` 契约、优化英文 3D 提示词、设定面数/分件/物理路线 |
| 建模与重拓扑专家 | [`skills/02-blender-modeler/SKILL.md`](skills/02-blender-modeler/SKILL.md) | 尺度归零、重拓扑、烘焙保真贴图、按 `Mesh_Body` / `Cloth_*` / `Hair_*` / `Prop_*` 分件与预留 Pin 组 |
| 绑骨与动作专家 | [`skills/03-blender-rig-motion/SKILL.md`](skills/03-blender-rig-motion/SKILL.md) | 骨骼规范化、清脏权重（≤4 骨归一化）、武器绑定、Mixamo/BVH/程序化动作与无缝修帧 |
| 布料解算与物理专家 | [`skills/04-blender-cloth-physics/SKILL.md`](skills/04-blender-cloth-physics/SKILL.md) | 游戏实时走「次级物理骨 + 胶囊碰撞 120Hz」；影视走「真实布料网格解算 + 碰撞体」 |
| 多模态视觉总监 Critic | [`skills/05-visual-qa-critic/SKILL.md`](skills/05-visual-qa-critic/SKILL.md) | 零写权限纯审图 + 数值双审，按项目审美标尺精准路由 `pass / tune_physics / fix_cloth / fix_rig / fix_model` |
| 项目记忆提炼专家 | [`skills/06-memory-distiller/SKILL.md`](skills/06-memory-distiller/SKILL.md) | 每次人工审批后提炼正负样本、刷新黄金参数基线、去重裁剪并写回当前项目记忆 |

## 3. 分项目演进式记忆（越用越聪明、跨项目零串味）

所有运行文件与记忆严格按 `projectId` 隔离在 `projects/<projectId>/` 下：

```text
projects/
├── proj_wuxia/
│   ├── memory/project-memory.json   # 武侠项目专属审美、丝绸裙摆黄金参数、好范例与避坑规则
│   └── runs/<assetId>/              # 01_model / 02_rig / 03_physics / 04_delivery
└── proj_scifi/
    ├── memory/project-memory.json   # 科幻项目专属重装披风参数与肩甲防穿模反模式（互不污染）
    └── runs/<assetId>/
```

- **正样本强化（点「通过」）**：高分 `tuning` 参数自动沉淀为 `goldenPresets.physics`，同项目下一个角色第 1 轮直接站在最佳起跑线上；人类夸奖备注进入 `goodExamples` 与 `stylePreferences`。
- **负样本免疫（点「驳回」）**：人类批注与缺陷根因写入 `antiPatterns` 与对应角色的 `roleLessons`；如果 Critic 漏检了人类发现的问题，还会同步更新 `roleLessons.critic` 抬高审查标准。
- **白盒可控**：`project-memory.json` 是纯结构化 JSON，随时可人工查看、微调或纳入项目 Git 仓库共享。

## 4. 可自选参数与交付格式

- **生成引擎 (`genEngine`)**：`tripo_text`（纯文字） / `tripo_image`（单图 `inputs/reference.png`） / `tripo_4view`（四视图 `inputs/views/{front,back,left,right}.png`） / `hunyuan_4view`（本地 Hunyuan3D 2.0 四视图） / `existing_glb`（复用现成模型）。
- **动作来源 (`motionSource`)**：`mixamo_dir` / `video` / `procedural`。
- **物理模式 (`physicsMode`)**：`auto`（按交付格式自动选实时物理骨或真实布料网格） / `realtime_bones` / `cloth_bake`（首轮直调 `blender.cloth-sim` 插件） / `off`。
- **最终交付格式 (`deliveryFormats`，支持逗号多选)**：
  - `glb`：glTF 2.0 Binary（Web / Godot / 通用实时）
  - `fbx_ue`：Unreal Engine 5 FBX（Z-Up、无叶骨、烘焙动画）
  - `fbx_unity`：Unity Humanoid FBX（Y-Up、Unit Scale）
  - `abc`：Alembic `.abc`（影视高精布料与动画缓存）
  - `usd`：Universal Scene Description `.usdc`
  - `blend`：打包完整贴图的 `.blend` 工程源文件
  - `turntable`：8 视角正交转盘渲染预览图
  - *(若还需要导出 2D Spine 4.1，可在 BP Studio 桌面端直接把本蓝图输出的 `finalModel` 接入 `spine.export-from-3d`。)*

## 5. 静态校验与零成本回归验证

从仓库根目录运行：

```sh
# 1. 严格静态体检（零错误、零告警）
bp diagnose examples/blueprints/blender-multi-agent-3d/blender-multi-agent-3d.bp --plugin-dir examples/plugins --no-default-plugins --strict --json

# 2. 自动更新画布与 6 个子图排版
bp layout examples/blueprints/blender-multi-agent-3d/blender-multi-agent-3d.bp --plugin-dir examples/plugins --no-default-plugins --write

# 3. 零成本 Mock 多分支测试（覆盖项目隔离、正负样本记忆写回、无策略阻断、局部重跑）
bp test examples/blueprints/blender-multi-agent-3d/blender-multi-agent-3d.bp-test.json --no-default-plugins --json
```
