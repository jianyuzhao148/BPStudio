# Codex + Blender Skills 实战指令包（已适配本机 Blender 5.1）

> 已安装的 Skills 目录：`C:\Users\zhaoj\.codex\skills\`（含 `arjun988/blender-skills` 全套 94 个专精 Skill + `references/`，且已修复 `blender-director/SKILL.md` 的 YAML 重复键以兼容 Codex 严格解析）。
>
> **使用前提醒**：重启一次 Codex（CLI 或桌面端）即可自动识别全部 94 个 Blender Skills。

---

## 指令 1：全自动精修现有紫莲模型（握拳握刀 + 修粘连穿模 + 飘带 + 10 个 H30116 动作）

直接复制下面整段发给 Codex：

```text
请启用 $blender-director 统筹，并按需联动 $character-artist、$chibi-style、$rigging、$cloth-sim、$hair-groom、$animation、$qa-review、$export-pipeline，帮我把现有的 Q 版战斗角色在 Blender 里彻底修到游戏交付标准。

【本机环境与输入素材（请直接使用，不要虚构路径）】
- Blender 可执行文件："E:\Blender 5.1\blender.exe"
- 执行模式：优先检测是否连接 Blender MCP；若未连接 MCP，请直接编写并运行 Python 脚本通过 `"E:\Blender 5.1\blender.exe" --background --python <script.py>` 执行，每次修改后用 EEVEE/Workbench 渲染多视角与特写 PNG，亲自读取图片进行视觉质检闭环。
- 角色绑骨模型：F:\BPStudio\examples\blueprints\four-view-3d-mixamo\output\purple_lotus_rigged.glb
- 右手单手刀模型：F:\BPStudio\examples\blueprints\four-view-3d-mixamo\output\purple_lotus_blade_tripo.glb
- 原画四视图参考：F:\BPStudio\examples\blueprints\four-view-3d-mixamo\views\（front.png / back.png / left.png / right.png）
- H30116 单手刀 Mixamo 动作目录：F:\BPStudio\examples\blueprints\four-view-3d-mixamo\mixamo-animations-H30116\
- 已有可用的 Blender 5.1 Mixamo->Tripo 防扭曲重定向参考脚本：F:\BPStudio\examples\blueprints\four-view-3d-mixamo\blender-scripts\retarget_mixamo_to_tripo.py
- 输出目录：F:\BPStudio\examples\blueprints\four-view-3d-mixamo\output\codex-blender-fixed\

【必须解决的 5 项硬需求（逐项验收）】
1. 右手握拳与单手刀精准绑定（解决手指间粘连与没握住刀）：
   - 先把连指平手（RightHand 区域）通过形态键（Shape Key: Grip_Fist = 1.0）或局部网格重塑，自然卷曲成圆润的 Q 版 C 字小拳头，彻底包住刀柄；
   - 将紫莲单手刀缩放至角色身高的 0.70~0.75 倍，紫色缠绳刀柄正中嵌入右手掌心、金色莲花护手紧贴拳缘、弧形刀刃沿挥砍方向朝前；
   - 使用 Child Of 约束（目标 Armature -> mixamorig:RightHand）并正确设置逆矩阵，确保全动作不脱手、不漂移。
2. 消除权重粘连与穿模：
   - 检查并清理 RightHand / LeftHand / ForeArm 串到长发、衣袖、裙摆上的脏权重（保证手指动作不拉扯头发和裙子）；
   - 优化大腿与莲瓣裙摆的权重过渡，避免跑动和大跨步挥刀时裙摆撕裂或大腿穿出裙面。
3. 长发与莲瓣裙摆动态飘动：
   - 针对 Q 版一体网格，避免使用容易炸模的复杂布料模拟；采用次级飘带骨骼 + 阻尼惯性/防穿插碰撞约束烘焙自然柔和的飘动动画。
4. 批量重定向 H30116 全部 10 个单手刀动作并修顺挥砍姿态：
   - 锁定水平根位移（防突进动作滑出画幅），修正任何手腕歪斜、刀穿头/穿身/穿地帧。
5. 视觉自查与交付：
   - 渲染输出：正/侧/背三视图 + 右手握刀 3 倍特写图 + `stand2` / `run` / `attack` / `action1a` / `action1c` 挥砍关键帧拼图；
   - 亲自查看渲染图确认“小拳头紧握刀柄、刀刃朝向正确、无拉丝粘连、无明显穿模”后再交付最终 `.blend` 工程与清理好的 `.glb` 文件；若不达标，自动定位问题并迭代修复直到通过 QA 检查。
```

---

## 指令 2：从原画/参考图出发，让 Codex 在 Blender 里从零制作新 Q 版角色或武器

```text
请启用 $blender-director 统筹，并按需激活 $chibi-style、$anime-style、$character-artist（或 $prop-artist）、$retopology、$uv-workflow、$materials、$rigging、$qa-review、$export-pipeline。

【本机执行方式】
- 若未连接 Blender MCP，请直接调用 `"E:\Blender 5.1\blender.exe" --background --python <script.py>` 执行，并在每个阶段输出多视角（正面、45°斜侧、背面、特写）渲染图自检，严格执行「先分析参考图 → 大形体 Blockout 对比 → 细化分件 → 洁净拓扑与 UV → 二次元扁平化材质 → 绑骨测试 → 视觉 QA 验收」闭环。

【本次资产需求】
- 参考图路径：<这里填你的原画或四视图路径>
- 资产类型：<Q 版战斗角色（2.5头身，分件：素体/长发/莲瓣裙/配饰，方便后续做物理防穿模） 或 单手古风弯刀武器>
- 目标风格：二次元手游 Q 版卡通平涂（干净色块、可控描边、低面数手游规范）
- 面数预算：角色 12,000~20,000 三角面 / 武器 1,500~3,000 三角面；手部需预留独立握拳拓扑或手指骨骼
- 导出目标：输出 `.blend` 工程 + 规范朝向与归零缩放的 `.glb` 到 <这里填输出目录>

请先输出你的制作规划简报（Production Brief），然后立刻开始建模与视觉自检迭代，直到渲染对比通过 QA 门禁。
```

---

## 指令 3：单点快修短指令（只修某一个具体问题）

```text
启用 $blender-director + $rigging + $qa-review，打开 `F:\BPStudio\examples\blueprints\four-view-3d-mixamo\output\purple_lotus_work.blend`（使用 `"E:\Blender 5.1\blender.exe" --background --python`）。
只修复以下问题：<例如：把右手 4 根粘连手指做成自然卷曲握拳形态键包紧刀柄，并清除 RightHand 沾到长发上的脏权重>。
改完后另存为 `purple_lotus_work_v2.blend`，渲染一张右手前后特写对比图并亲自检查确认没问题再汇报给我。
```

---

## 可选升级：如果你希望 Codex 实时操作你屏幕上打开的 Blender 窗口（Blender MCP）

上面 3 套指令**不装 MCP 也能直接跑**（通过命令行驱动 `E:\Blender 5.1\blender.exe`）。如果你想在 Blender 界面里实时看着 Codex 一步步建模，再补装这 3 步即可：

1. PowerShell 安装 `uv`：
   ```powershell
   powershell -c "irm https://astral.sh/uv/install.ps1 | iex"
   ```
2. 下载 [BlenderMCP 的 `addon.py`](https://github.com/ahujasid/blender-mcp/raw/main/addon.py)，在 Blender 里 `Edit → Preferences → Add-ons → Install` 启用，按 `N` 展开侧边栏点 `BlenderMCP → Connect`。
3. 在 `C:\Users\zhaoj\.codex\config.toml` 末尾加上：
   ```toml
   [mcp_servers.blender]
   command = "uvx"
   args = ["blender-mcp"]
   ```
   重启 Codex 即可直连实时窗口。
