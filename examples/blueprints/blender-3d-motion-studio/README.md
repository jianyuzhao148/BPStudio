# Blender 5.x 3D 动作生产蓝图（文生动作 + Mixamo 库改造 · 自选引擎骨架 · 分项目演进记忆）

一套专职 **3D 角色动作批量生产与精修** 的 BP Studio 白盒蓝图，深度适配 **Blender 5.0 / 5.1+（Slotted Actions / Channelbag API）**，支持 **本地 ComfyUI（HY-Motion 1.0）+ Cloud ComfyUI 文生动作** 与 **Mixamo / 自有动作库改造**，在画布左侧可直接选择 **目标交付引擎/格式** 与 **目标骨架规范**，并按 `projectId` 严格隔离演进记忆，让 Agent 越用越懂每个项目的动作手感与审美标尺。

- **主蓝图**：[`blender-3d-motion-studio.bp`](blender-3d-motion-studio.bp)
- **多分支 Mock 回归套件**：[`blender-3d-motion-studio.bp-test.json`](blender-3d-motion-studio.bp-test.json)

---

## 1. 整体架构（1 张主图 + 5 个子图 + 4 套专职 Skill + 3 个确定性 Blender 5.x 脚本）

```text
[画布左侧控制台：projectId / batchId / brief / motionSource / comfyBackend / deliveryFormats / targetSkeleton / rootMotionMode / ...]
  ├─▶ 读取 projects/<projectId>/memory/motion-memory.json（按项目严格隔离，首次自动初始化）
  ├─▶ 扫描 Mixamo / 自有动作库目录（fbx / glb / bvh）
  ├─▶ 阶段 0 · Motion Director Agent（吸收本项目记忆 → 输出 MotionSheet.json；信息不足时 ask-when-needed 提问）
  ├─▶ 阶段 1 · stage1_acquire_motions（forEach 容错批量采集，支持一键「仅重跑失败项」：
  │              Local ComfyUI HY-Motion 1.0 | Cloud ComfyUI | Mixamo 动作库匹配 | 程序化兜底）
  ├─▶ 阶段 2 · stage2_retarget_and_pack（确定性无头 Blender 5.x 脚本：骨架对齐/重命名、腿长缩放、
  │              Root Motion、四元数平滑、循环首尾对齐、NLA 多轨打包）
  ├─▶ 阶段 3 · stage3_motion_qa_loop（forRange 有限轮闭环：
  │              无头 Blender 5.x 计算脚滑/穿地/角速度/循环缝 + 渲染 4×3 多视角关键帧拼图
  │              → 零写权限 Motion Critic 精准路由 pass / tune_retarget / fix_pose_timing / fix_rig_weights / regen_motion）
  ├─▶ 可选次级物理（secondaryPhysics = blender_cloth 时自动接 blender.cloth-sim）
  ├─▶ 画布 3D 实时交互预览（model3d.preview 360° 切动作播放）+ 人工审阅门禁（human_review_gate）
  │     ├─ 通过 ─▶ 阶段 4 · stage4_export_delivery（按所选引擎与格式批量导出）
  │     │         ─▶ 阶段 5 · stage5_distill_memory（正样本强化：升级本项目黄金参数与好范例）
  │     └─ 驳回 ─▶ 落盘 human-feedback.json（供下轮定向续修）
  │               ─▶ 阶段 5 · stage5_distill_memory（负样本免疫：写反模式并校准 Critic 标准）
```

---

## 2. 画布可选参数（目标引擎、骨架与动作源自由组合）

| 参数 | 可选值 | 说明 |
| :--- | :--- | :--- |
| `projectId` | 任意项目 slug（如 `proj_wuxia`、`proj_cyber`） | **分项目记忆隔离键**，读写 `projects/<projectId>/memory/motion-memory.json` |
| `motionSource` | `auto` / `hybrid` / `library_retarget` / `video_to_motion` / `text_to_motion` / `procedural` | `auto`（默认）：有参考视频优先提取 → 否则自动检索动捕库 → 缺项退回程序化（不强依赖 ComfyUI） |
| `libraryDir` | 目录路径（支持逗号分隔多目录，默认 `inputs/motion-library`） | 由 `scripts/motion_library_index.py` 递归索引并自动合并 `inputs/video-mocap-cache` 与同级 `four-view-3d-mixamo/mixamo-animations*` |
| `referenceVideoPath` | `.mp4`/`.mov`/`.avi`/`.mkv` 或 `.bvh`/`.fbx`/`.glb`/`.npz`/`.pt` | 留空跳过；视频经 `scripts/video_to_bvh.py` 提取为 Mixamo 22 骨 BVH 并缓存入库 |
| `videoMocapBackend` | `auto` / `rtmw3d` / `mediapipe` / `smpl_npz` / `custom_cmd` | `rtmw3d` 为免注册纯 ONNX 方案（`pip install --no-deps rtmlib`）；`smpl_npz` 支持 GVHMR/WHAM/AMASS 输出；`custom_cmd` 可对接任意外部 CLI |
| `comfyBackend` | `local` / `cloud` / `off` | 直连本机 GPU 的 ComfyUI（默认内嵌 HY-Motion 1.0 节点图）、Comfy Cloud 或关闭 |
| `deliveryFormats` | 逗号多选：`ue5_fbx`, `ue5_anim_only`, `unity_fbx`, `glb`, `bvh`, `blend` | `ue5_anim_only` 会按每条 NLA 自动拆出独立纯骨骼动画 FBX |
| `targetSkeleton` | `auto` / `mixamo` / `ue5_mannequin` / `unity_humanoid` / `custom_map` | `auto` 保留原骨架；`custom_map` 读取 `inputs/skeleton-map.json` |
| `rootMotionMode` | `auto` / `in_place` / `root_motion` | `auto` 对循环动作原地归零，对突进/连击提取根位移到 `root` 骨 |
| `secondaryPhysics` | `off` / `blender_cloth` / `none` | `none` 零改动跳过全部次级物理；`blender_cloth` 在交付前自动烘焙布料与头发物理 |

> 若还需要导出 2D Spine 4.1，可直接在桌面端将本蓝图输出的 `finalModel`（`.glb`）接入 `spine.export-from-3d`。

---

## 3. 4 套专职 Agent Skill（已针对 Blender 5.1.2 实测踩坑精炼）

所有技能存放在 [`skills/`](skills/) 目录，蓝图通过 `bp.readText` 自动随工作区注入（零外部配置依赖），也可单独导入 BP Studio 全局 Skills 面板跨蓝图复用：

| 角色 | Skill 文件 | 核心职责 |
| :--- | :--- | :--- |
| 动作导演 | [`skills/01-motion-director/SKILL.md`](skills/01-motion-director/SKILL.md) | 吸收项目记忆，拆解 `MotionSheet`、HY-Motion 英文提示词、Mixamo 库改造方案与质检红线 |
| Blender 5.x 动作 TA | [`skills/02-blender5-motion-ta/SKILL.md`](skills/02-blender5-motion-ta/SKILL.md) | 严格遵守 **Blender 5.x Slotted Actions / Channelbag API**、实测防崩溃的 `action_slot_handle = slot.handle` 绑定、`use_nla=False` 单轨隔离与无头 `bpy.data` 规范 |
| 多模态动作 Critic | [`skills/03-motion-qa-critic/SKILL.md`](skills/03-motion-qa-critic/SKILL.md) | 零写权限纯审图 + 数值双审（脚滑、穿地、角速度尖峰、循环接缝），按项目标尺精准路由 |
| 分项目记忆专家 | [`skills/04-motion-memory-distiller/SKILL.md`](skills/04-motion-memory-distiller/SKILL.md) | 每次人审后严格按 `projectId` 提炼正负样本、升级黄金基线，若 Critic 漏检则自动抬高其审查标准 |

---

## 4. 分项目演进式记忆（越用越聪明、跨项目零串味）

```text
projects/
├── proj_wuxia/
│   ├── memory/motion-memory.json   # 武侠项目：低重心起手、2 帧发力顿帧、HY-Motion 有效风格词与 UE5 黄金参数
│   └── runs/spear_combo_v1/        # 01_retarget / 02_qa / 03_delivery / human-feedback.json
└── proj_cyber/
    ├── memory/motion-memory.json   # 科幻项目：战术跑上身锁稳衰减规则、Unity 锁脚容差与反模式（与武侠完全隔离）
    └── runs/cyber_locomotion_v1/
```

---

## 5. 本地校验、排版与零成本回归测试

从仓库根目录运行：

```sh
# 1. 严格静态体检（零错误、零告警）
bp diagnose examples/blueprints/blender-3d-motion-studio/blender-3d-motion-studio.bp --plugin-dir examples/plugins --no-default-plugins --strict --json

# 2. 自动更新主图与 5 个子图画布坐标
bp layout examples/blueprints/blender-3d-motion-studio/blender-3d-motion-studio.bp --plugin-dir examples/plugins --no-default-plugins --write

# 3. 零成本 Mock 多分支测试（覆盖本地/云端 ComfyUI、Mixamo 库改造、分项目正负记忆隔离、门禁阻断、局部重跑）
bp test examples/blueprints/blender-3d-motion-studio/blender-3d-motion-studio.bp-test.json --no-default-plugins --json
```
