# 多引擎 VFX 特效生产蓝图（Godot 4 Forward+/Mobile · Unity · UE5 · 2D/3D · 分项目记忆）

一套基于 **ComfyUI + Blender + Godot 4 / Unity / UE5** 的多专家 Agent 协同特效生产蓝图，覆盖**技能刀光、魔法阵与法术爆发、受击/弹道、烟火/流体模拟**四大品类，支持 **2D / 3D 切换**、**多引擎自选交付**、**Godot 确定性锁帧渲染 + 多模态视觉总监闭环打磨**，以及按 `projectId` 严格隔离的**演进式项目记忆**（越用越懂每个项目什么是“好结果”，跨项目零串味）。

- **主蓝图**：[`multi-engine-vfx-studio.bp`](multi-engine-vfx-studio.bp)
- **回归测试套件**：[`multi-engine-vfx-studio.bp-test.json`](multi-engine-vfx-studio.bp-test.json)

## 1. 整体架构（1 张主图 + 6 个子图 + 5 套专职角色 Skill）

```text
[左侧画布控制台：projectId / vfxId / brief / vfxCategory / dimension(2d|3d) / targetEngines / 占位工具路径]
  ├─▶ 读取 projects/<projectId>/memory/project-memory.json（按项目严格隔离，首次自动初始化）
  ├─▶ 阶段 0 · VFX Director Agent（需求拆解 → VfxSpec.json；关键规格缺失时 ask-when-needed 提问）
  ├─▶ 阶段 1 · stage1_texture_pipeline（ComfyUI 本地/云端 | 纯程序化 | 已有目录 → RGBA 通道打包与边缘黑框检测）
  ├─▶ 阶段 2 · stage2_blender_vfx_assets（3D 特化 UV 网格 / Mantaflow 烟火流体 Flipbook；纯 2D 非流体自动轻量化跳过）
  ├─▶ 阶段 3 · stage3_multi_engine_assemble（多引擎 TA 装配 Godot Forward+/Mobile · Unity URP/HDRP · UE5 Niagara）
  ├─▶ 阶段 4 · stage4_visual_qa_critic_loop（forRange 闭环：Godot 4 --import + --write-movie 锁帧渲染
  │                                          → 3x4 节奏拼图 + 性能指标 → 多模态 Critic 精准路由返工）
  ├─▶ 人工审阅门禁（human_review_gate）
  │     ├─ 通过 ─▶ 阶段 5 · stage5_export_delivery（按 targetEngines 打包各引擎独立交付目录 + delivery-manifest.json）
  │     │         ─▶ 阶段 6 · stage6_distill_memory（正样本强化：更新品类黄金参数基线、色板与好结果标杆）
  │     └─ 驳回 ─▶ 落盘 human-feedback.json（供下轮定向续修）
  │               ─▶ 阶段 6 · stage6_distill_memory（负样本免疫：沉淀反模式规则，并校准 Critic 漏检标准）
```

## 2. 5 套专职角色 Skill（随蓝图自包含，零配置生效）

| 角色 | Skill 文件 | 核心职责 |
| :--- | :--- | :--- |
| 特效总监 Director | [`skills/01-vfx-director/SKILL.md`](skills/01-vfx-director/SKILL.md) | 吸收当前项目记忆，拆解 `VfxSpec`（四品类路由、2D/3D 维度、四段节奏曲线、60/30/10 配色与多引擎性能预算） |
| 纹理与 Blender 专家 | [`skills/02-vfx-texture-blender/SKILL.md`](skills/02-vfx-texture-blender/SKILL.md) | ComfyUI 纯黑底/无缝提示词、RGBA 通道打包、刀光/法柱/弹道规范 UV 网格与 Mantaflow 烟火流体 Flipbook 烘焙 |
| 多引擎实时特效 TA | [`skills/03-multi-engine-vfx-ta/SKILL.md`](skills/03-multi-engine-vfx-ta/SKILL.md) | Godot 4 Forward+/Mobile `.gdshader` 与 `GPUParticles`（防黑屏/防视锥裁切/世界空间拖尾）、Unity URP/HDRP、UE5 Niagara 装配 |
| 多模态视觉总监 Critic | [`skills/04-vfx-visual-critic/SKILL.md`](skills/04-vfx-visual-critic/SKILL.md) | 零写权限纯审图 + 性能指标双审，精准路由 `pass / tune_godot / fix_shader / fix_mesh / fix_texture` |
| 项目记忆提炼专家 | [`skills/05-vfx-memory-distiller/SKILL.md`](skills/05-vfx-memory-distiller/SKILL.md) | 每次人工通过/驳回后按 `projectId` 隔离提炼正负样本、刷新品类黄金基线与反模式表，去重裁剪防上下文膨胀 |

## 3. 分项目演进记忆（越用越聪明，跨项目零串味）

每个项目拥有完全独立的记忆与运行目录：

```text
projects/
├── proj_wuxia/
│   ├── memory/project-memory.json   # 武侠项目：暗红白金刀光色板、slash_3d 黄金发光参数、好范例与避坑规则
│   └── runs/<vfxId>/                # 01_textures / 02_blender / 03_engines / 04_qa / 05_delivery
└── proj_scifi/
    ├── memory/project-memory.json   # 科幻项目：等离子烟火 6x6 Flipbook 参数、软粒子深度与 UE5 Niagara 规范
    └── runs/<vfxId>/
```

- **正样本强化（点「通过」）**：高分 `tuning` 参数按 `<vfxCategory>_<dimension>`（如 `slash_3d`、`fire_smoke_fluid_3d`）沉淀进 `goldenPresets`，下次同项目同品类第 1 轮就站在最高分起跑线；人类好评写入 `goodExamples` 与 `stylePreferences`。
- **负样本免疫（点「驳回」）**：人类批注与根因沉淀进 `antiPatterns` 和责任角色的 `roleLessons`；若 Critic 漏检了人类发现的缺陷，强制写入 `roleLessons.critic` 抬高审查标准，且驳回绝不污染既有 `goldenPresets`。

## 4. 画布常用参数与占位路径

打开蓝图后，直接双击左侧参数节点即可修改（无需改代码）：

- **`vfxCategory`**：`auto` / `slash`（刀光）/ `magic_circle_burst`（魔法阵与法术爆发）/ `impact_projectile`（受击与弹道）/ `fire_smoke_fluid`（烟火与流体模拟）
- **`dimension`**：`3d` / `2d` / `auto`
- **`targetEngines`**（逗号多选）：`godot_forward_plus`、`godot_mobile`、`unity_urp`、`unity_hdrp`、`ue5_niagara`
- **`textureSource`**：`comfy_local`（本机 ComfyUI）/ `comfy_cloud`（云端 ComfyUI）/ `procedural_only`（零外部生图纯程序化快速起步）/ `existing_dir`（复用已有贴图目录）
- **工具路径占位（在画布替换为本机绝对路径即可）**：
  - `godotExe`：默认 `"godot"`（如改为 `D:/Tools/Godot_v4.4/Godot_v4.4_win64.exe`）
  - `blenderExe`：默认 `"blender"`（如改为 `E:/Blender 5.1/blender.exe`）
  - `unityExe` / `unrealExe`：默认留空（仅需本机 BatchMode / Editor-Cmd 自动构建时填写）
  - `pythonExe`：默认 `"python"`

## 5. 静态体检、自动排版与零成本回归测试

从仓库根目录运行：

```sh
# 1. 严格静态诊断（零错误、零告警）
bp diagnose examples/blueprints/multi-engine-vfx-studio/multi-engine-vfx-studio.bp --plugin-dir examples/plugins --no-default-plugins --strict --json

# 2. 自动排版主图与全部 6 个子图
bp layout examples/blueprints/multi-engine-vfx-studio/multi-engine-vfx-studio.bp --plugin-dir examples/plugins --no-default-plugins --write

# 3. 零成本 Mock 多分支测试（覆盖 3D 刀光、2D 法阵驳回、3D 烟火全引擎、门禁阻断与局部重跑）
bp test examples/blueprints/multi-engine-vfx-studio/multi-engine-vfx-studio.bp-test.json --no-default-plugins --json
```
