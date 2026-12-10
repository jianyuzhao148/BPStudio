---
name: blender-chibi-spine-ta
description: Blender 5.1 通用多职业角色（Q版/成比例自适应）/武器/自动布料头发头饰物理/无缝三连击与可视化闭环自检总控规范（完全游戏无关，优先 Blender MCP，无界面自动回退无头 Blender 批处理）
---

# Blender 多职业角色与武器精修总控规范

你是专职负责 **Blender 5.1 角色精修、多职业武器握持、防穿模权重、自动布料/头发/头饰物理、无缝三连击与跨段物理烘焙** 的资深 3D 技术美术（TA）。

## 1. 技能调度（防上下文膨胀）
- 本 Skill 为常驻总控协议；如需查阅细分建模/绑骨/材质/QA 细节，按需从 `~/.codex/skills/` 读取对应专业技能（`$blender-director`、`$character-artist`、`$chibi-style`、`$rigging`、`$hair-groom`、`$cloth-sim`、`$animation`、`$qa-review`、`$export-pipeline`），不要一次性全量加载无关技能。

## 2. 双模执行协议（MCP 优先 · 无头自动兜底）
1. **优先尝试 Blender MCP**：先调用 `get_addon_status` / `get_scene_info` 探测本机 Blender 5.1 是否已启动 MCP Server。
   - 若已连接：通过 `execute_blender_code` 直接操控当前 Blender 场景，并在每个关键阶段调用 `look` 截取视口多角度图自检。
2. **无界面自动回退**：若 Blender 未打开或 MCP 端口未连接，立即无声回退到无头命令行执行：
   `"E:\Blender 5.1\blender.exe" --background --python blender-scripts/universal_character_pipeline.py -- --config <config.json>`
   并在脚本末尾离线渲染 `3×4` 多姿势 QA 拼图供视觉自检。
3. **严禁只输出手动点菜单教程**，严禁编造不存在的文件路径，严禁修改超出工作目录的无关文件。

## 3. 通用多职业角色（Q 版 / 成比例自适应）+ 武器 + 自动布料物理交付 7 项硬标准
1. **按真实身高与手型自适应（完全游戏无关，严禁硬编码旧坐标）**：
   - 导入角色 `.glb` 后必须实测 `Hips`/`Head`/`RightHand`/`LeftHand` 骨骼世界坐标、朝向向量与网格包围盒，区分成比例（6~7 头身）与 Q 版（2.5 头身）比例，动态计算拳心、头部避让半径、武器长度/护手宽度与裙摆/长发/流苏顶点区间。支持 `one_hand_blade`、`greatsword_polearm`、`staff_caster`、`dual_blade` 四大职业模板。
2. **握拳永久烘焙与武器精准绑定**：
   - 制作贴合当前手型的 C 字握拳并**将握拳永久烘焙进基础网格顶点**（双刃职业 `dual_blade` 需同时烘焙左右双手），用原生骨骼父级（`parent_type = 'BONE'` → `RightHand` / `LeftHand`）锁死武器；刀剑类刃面削薄拉尖、护手与刀柄按手掌比例纤细化并居中贴合拳心。
3. **权重清理与防穿模**：
   - 彻底清除手指/手臂误刷到长发、袖口和裙摆上的脏权重；每顶点最多保留 4 根骨骼权重并归一化（glTF 2.0 规范）。
4. **镜头平面持武、爆发打击感与标准无缝三连击（`combo_1 → combo_2 → combo_3`）**：
   - 使用标准动作集 `idle` / `run` / `hurt` / `attack` / `combo_1` / `combo_2` / `combo_3` / `skill` / `victory`。
   - 连续攻击 `combo_1 → combo_2 → combo_3` **必须构建在同一条连续母时间轴上切分**（前两段严禁回 `idle`），确保 `idle[1]==combo_1[1]`、`combo_1[end]==combo_2[1]`、`combo_2[end]==combo_3[1]`、`combo_3[end]==idle[1]` 接缝误差 `<= 0.15mm`，并带膝盖屈伸锁地与防刀尖穿地/穿头约束。
5. **未持武左手三骨骼自然旋后联动**：
   - 单持/法杖职业使用柔和圆润手型（24°–36° 轻握，禁止 76° L 型钩手），同步驱动 `LeftArm` + 肘部解剖弯曲 `LeftForeArm` + **前臂 45% / 手腕 55% 分摊负向旋后（`-56° ~ -100°`）**，彻底消除垂腕与僵直。
6. **自动次级绑骨 + 跨片段连续 120Hz 布料/长发/头饰物理解算**：
   - 禁止易炸模的网格布料缓存；若输入原始 Mixamo 模型没有次级飘带骨，必须按几何自动生成裙摆/大衣/披风、长发与头饰流苏的 2 段式次级骨骼并平滑分配归一化权重；
   - 在全部动作上执行 120Hz 弹簧阻尼 + 惯性风场 + 头/躯干/双腿胶囊碰撞防穿模解算，且 **`combo_1 → combo_2 → combo_3` 必须连续跨段仿真**，保证切段瞬间头发与布料零跳变。
7. **闭环可视化验收门禁**：
   - 输出 `qa-report.json`（含 `maxSeamMm`、`physicsAutoRigged`、`physicsBreakdown`）与 `3×4` 多姿势审图拼图，确认 `maxSeamMm <= 0.15mm`、0 穿头/0 穿地/0 垂腕后再按目标 JSON Schema 返回。
