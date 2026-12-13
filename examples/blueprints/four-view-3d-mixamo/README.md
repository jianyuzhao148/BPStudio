# 通用多职业 3D 角色 → 自动布料物理与闭环打磨 → Spine 4.1 工作流

本目录提供多职业 3D 到 Spine 4.1 的示例。常用角色参数可直接在画布填写，Blender 运行配置由流程生成。

- **通用多职业主蓝图（推荐）**：[`universal-character-to-spine.bp.js`](universal-character-to-spine.bp.js)
- **历史单角色演示蓝图（兼容保留）**：[`character-to-spine-pipeline.bp.js`](character-to-spine-pipeline.bp.js)

```text
在蓝图左侧填写角色参数
  └─▶ 阶段 1 · 自动判断：已有 .glb 直接复用；留空则点选四视图/武器图走 Tripo 3.1 建模绑骨
        └─▶ 阶段 2 · 自动清理脏权重 + 自动生成布料/头发/头饰物理骨 + 120Hz 连续物理解算
                     + 3×4 审图拼图 → 多模态视觉评审 Critic 自动调参或升级 TA 修模闭环
              └─▶ 阶段 3 · 画布 3D 实时预览 + 人工核查（驳回写意见自动续跑）
                    └─▶ 阶段 4 · 导出标准单页 Spine 4.1（原生缩放骨 + 多职业方向特效）
                          └─▶ 阶段 5 · 画布实时播放 + 人工终审
```

## 运行前准备

- 从源码安装时先在仓库根目录运行 `npm ci --prefix examples` 和 `npm run plugins:build`，复制插件时包含生成的 `web-dist/`。
- 在桌面端启用 [3D 模型预览插件](../../plugins/model3d-viewer/README.md) 和 [Spine 扩展](../../plugins/spine-viewer/README.md)，并使用本目录作为工作区。Spine 导出使用桌面端的离屏渲染。
- 主蓝图的子图引用了 [ComfyUI 扩展](../../plugins/comfy-workflow/README.md)，完整诊断需要加载该插件。使用图生 3D 分支时还需配置对应云端服务。四视图默认从 `views/` 读取。使用图生武器分支时，请提供自己的武器图（默认读取 `views/weapon.png`）。
- 使用精修模式前配置相应 Agent 或本机 Blender。主蓝图示例默认使用 Windows 上的 Blender 5.1 路径，其他安装位置需在蓝图中调整 `blenderExe`。选择 `skip` 可跳过精修。需要自行提供动作时，可将其放在工作流所读的动作目录。
- 从仓库根目录可校验主蓝图和扩展契约。诊断会启动指定目录中的插件以获取节点声明，不执行蓝图，也不验证桌面离屏服务。

```sh
bp diagnose examples/blueprints/four-view-3d-mixamo/universal-character-to-spine.bp.js --plugin-dir examples/plugins --no-default-plugins --strict
```

## 在 BP Studio 里使用

1. 打开 [`universal-character-to-spine.bp.js`](universal-character-to-spine.bp.js)。
2. 直接修改画布左侧的参数节点（下列枚举和默认值来自主蓝图）：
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
3. 点击 **运行**；在两个画布预览门禁里满意点 **通过**，有问题可在备注写明后点 **驳回**。示例会将核查反馈写入工作区，后续运行可复用。
