# 通用多职业 3D 角色 → 自动布料物理与闭环打磨 → Spine 4.1 工作流

本目录提供一套**零外部 JSON、完全游戏无关、直接在 BP Studio 画布操作**的多职业 3D → Spine 4.1 标准角色资产工作流：

- **通用多职业主蓝图（推荐）**：[`universal-character-to-spine.bp.js`](universal-character-to-spine.bp.js)
- **历史单角色演示蓝图（兼容保留）**：[`character-to-spine-pipeline.bp.js`](character-to-spine-pipeline.bp.js)

```text
直接在蓝图左侧填参数（无需任何 JSON 文件）
  └─▶ 阶段 1 · 自动判断：已有 .glb 直接复用；留空则点选四视图/武器图走 Tripo 3.1 建模绑骨
        └─▶ 阶段 2 · 自动清理脏权重 + 自动生成布料/头发/头饰物理骨 + 120Hz 连续物理解算
                     + 3×4 审图拼图 → 多模态视觉评审 Critic 自动调参或升级 TA 修模闭环
              └─▶ 阶段 3 · 画布 3D 实时预览 + 人工核查（驳回写意见自动续跑）
                    └─▶ 阶段 4 · 导出标准单页 Spine 4.1（原生缩放骨 + 多职业方向特效）
                          └─▶ 阶段 5 · 画布实时播放 + 人工终审
```

## 直接在 BP Studio 里使用（不需要准备任何 JSON）

1. 打开 [`universal-character-to-spine.bp.js`](universal-character-to-spine.bp.js)。
2. 直接修改画布左侧的参数节点（均有开箱即用默认值）：
   - **角色名称**（如 `my_hero`）
   - **职业**：`one_hand_blade`（单手刀剑）/ `greatsword_polearm`（重剑长枪）/ `staff_caster`（法杖法器）/ `dual_blade`（双刃）
   - **体型**：`auto`（自动识别 Q 版/成比例）/ `chibi` / `adult`
   - **特效色**：`purple_lotus` / `frost_moon` / `crimson_flame` / `arcane_gold` / `jade_wind`
   - **Spine 缩放**：默认 `1.0`（Q 版建议 `1.15`）
   - **自动布料/头发/头饰 120Hz 物理**：默认 `true`
   - **精修模式**：`auto-loop`（闭环自动打磨）/ `procedural`（单轮快跑）/ `agent` / `skip`
   - **输入素材（二选一）**：
     - 已有模型：直接把 `.glb` 路径填进「8. 已有绑骨模型」「9. 已有武器模型」即可跳过建模；
     - 从零图生 3D：两项留空，双击「阶段 1」点选你的前/后/左/右四视图与武器图（或直接放进 `views/` 目录）。
3. 点击 **运行**；在两个画布预览门禁里满意点 **通过**，不满意在备注写自然语言意见点 **驳回** 后重新运行即自动接着打磨。
