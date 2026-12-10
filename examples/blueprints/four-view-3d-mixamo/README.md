# 通用多职业 3D 角色 → 自动布料物理与闭环打磨 → Spine 4.1 资产工作流

本目录提供一套**完全游戏无关、单配置驱动、多职业多体型自适应、内置自动布料/头发/头饰物理与视觉评审闭环**的 3D → Spine 4.1 标准角色资产工作流：

- **通用多职业主蓝图（推荐量产）**：[`universal-character-to-spine.bp.js`](universal-character-to-spine.bp.js)
- **历史单角色演示蓝图（兼容保留）**：[`character-to-spine-pipeline.bp.js`](character-to-spine-pipeline.bp.js)

```text
character-spec.json + templates/weapon-presets.json
  └─▶ 阶段 1 · 四视图纯白底 1024² 对齐 + Comfy Cloud Tripo 3.1 角色绑骨 & 主/副手武器建模
        └─▶ 阶段 2 · 闭环视觉优化（auto-loop：Blender 自适应精修 + 自动布料/头发/头饰 120Hz 物理 + 3×4 审图拼图
                     → 多模态视觉评审员 Critic 打分出补丁 → 数值调参 或 升级 TA Agent 修模
                     → 直到 maxSeamMm <= 0.15mm 且评审通过提前收敛）
              └─▶ 阶段 3 · 画布 3D 预览 + 人工核查门禁（驳回自动写入 human-feedback.json 续跑）
                    └─▶ 阶段 4 · 标准 Spine 4.1 原生导出（2D 扁平描边 / 单页 ≤4096² / 原生缩放子骨骼 / 多职业方向 VFX）
                          └─▶ 阶段 5 · 画布实时播放 + 人工终审 + 写出标准 Spine 4.1 资产与清单
```

---

## 一、完全游戏无关的设计边界

- **只关心标准角色资产**：输出自包含的 `<characterId>.json`、`<characterId>.atlas`、`<characterId>.png` 与 `delivery-manifest.json`，不绑定任何特定游戏目录、工程结构或专属事件。
- **标准通用动作命名**：内置 `idle`、`run`、`hurt`、`attack`、`combo_1`、`combo_2`、`combo_3`、`skill`、`victory` 9 套标准动作；任何下游项目都可在角色规格单里通过 `animations` / `events` 按需重命名或增减事件，无需修改蓝图。

---

## 二、支持的多职业、多体型与自动布料物理

全部预设收敛在单一真源 [`templates/weapon-presets.json`](templates/weapon-presets.json)：

| 职业模板 (`weaponClass`) | 武器与握持 | 动作与无缝三连击 (`combo_1→combo_2→combo_3`) | 内置 Spine VFX 预设 (`vfxPreset`) |
|---|---|---|---|
| `one_hand_blade` | 单手刀/剑 + 自然旋后柔和左手 | 疾风横斩 → 反手挑斩 → 凌空 360° 旋劈 | `blade_combo`（横斩/挑斩/竖劈 + 冲击波 + 落樱） |
| `greatsword_polearm` | 双手重剑 / 长枪 / 长戟 | 重型横扫 → 突刺上挑 → 破阵重劈 | `greatsword_polearm`（大弧横扫 + 突刺 + 震地裂隙） |
| `staff_caster` | 法杖 / 仙扇 / 远程法器 | 符文挥扫 → 托天引雷 → 凌空旋咏陨落 | `arcane_mage`（杖尖星芒 + 浮空法球 + 施法法阵） |
| `dual_blade` | 双刀 / 双匕（左右手均握拳绑武） | 交叉剪斩 → 凌空双牙挑斩 → 360° 双刃旋风 | `dual_assassin`（双刃辉光 + 交叉 X 斩 + 旋风终结） |

- **体型自适应 (`bodyType`)**：支持 `chibi`（2.5 头身）、`adult`（6~7 头身）及 `auto`（根据 REST 骨骼实测头身比自动判定）。
- **自动布料 / 头发 / 头饰物理解算 (`physics`)**：
  - 即使输入是**全新刚绑完 Mixamo 骨的原始 `.glb`（没有任何次级飘带骨）**，[`universal_character_pipeline.py`](blender-scripts/universal_character_pipeline.py) 也会在 REST 姿态下按真实几何自动检测**长发（后发/侧发）、头饰流苏、裙摆/大衣/披风布料**，自动生成 2 段式物理骨骼链并平滑写入 glTF 4 权重归一化蒙皮；
  - 随后在全部动作上运行 **120Hz 弹簧阻尼 + 惯性/风场 + 头部/躯干/双腿胶囊防穿模解算**，并在 `combo_1 → combo_2 → combo_3` 三连击间保持跨段连续无跳变；
  - 可在规格单中配置 `physics: { enabled, autoRigClothHairHeadpiece, strength }`，也可在闭环评审中由 AI 通过 `physicsStrengthMul` 自动微调摆动幅度。

---

## 三、初版效果差 → 自动化闭环精修机制

在 `universal-character-to-spine.bp.js` 的阶段 2（`polishMode = "auto-loop"`）中，通过 BP Studio 原生 `bp.forRange` + `bp.setLoopState` + `bp.break` 实现 **四层闭环优化**：

1. **硬指标门禁 + 审图拼图**：每次烘焙自动输出 `qa-report.json`（校验 `idle → combo_1 → combo_2 → combo_3 → idle` 接缝误差 `<= 0.15mm`、布料/头发/头饰物理链统计）并纯 Blender 渲染 `3×4` 多姿势审图拼图 `qa-contact-sheet.png`。
2. **多模态视觉评审员（Critic）**：看图 + 读报告逐项打分，路由到：
   - `"pass"`：达标，`bp.break()` 提前收敛；
   - `"tune_params"`：90% 常见手感/比例/穿模/布料幅度问题，直接下发安全参数补丁（`weaponScaleMul` / `leftSupinateOffsetDeg` / `leftElbowOffsetDeg` / `lungeMul` / `leapMul` / `headClearanceMul` / `floorMarginMul` / `physicsStrengthMul`）秒级重烘；
   - `"ta_mesh_fix"`：仅网格粘连/权重破损时才升级派发 `agent-blender-ta` 定点修模。
3. **跨轮次人工反馈记忆**：在任意 `bp.pause` 闸门点「驳回」并填写自然语言意见，自动写入 `<outputRoot>/human-feedback.json`，下次重跑自动接着上轮参数继续打磨。

---

## 四、3 分钟接入一个全新角色

1. 复制 [`templates/character-spec.example.json`](templates/character-spec.example.json) 为 `templates/<你的角色ID>.json`；
2. 填写 `characterId`、`bodyType`（`auto` / `chibi` / `adult`）、`weaponClass`、`vfxTheme`、四视图或已有 `existingRiggedGlb` 路径（需要适配特定项目动作名或事件时可按需附加 `animations` / `events`）；
3. 在 BP Studio 打开 [`universal-character-to-spine.bp.js`](universal-character-to-spine.bp.js)，将最左侧「角色规格单路径」改为你的 JSON 路径即可运行。
