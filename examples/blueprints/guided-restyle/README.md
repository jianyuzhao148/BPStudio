# 3D 骨架引导 AI 重绘 · 单动作对比实验

用来验证「3D 定骨架，AI 画皮肤」这条 3渲2 路线：同一个角色、同一个动作，并排比较**纯 3D 渲染**和 **3D 打底 + AI 重绘**的效果。

```text
角色模型 + Mixamo 动作
  └─▶ 阶段 1 · Blender：套动作 → 固定正交机位逐帧渲染底图 / 深度 / 法线 → 推导线稿 → 拼成控制网格
        └─▶ 阶段 2 · Comfy：以底图为起点，线稿 + 深度双 ControlNet 约束，整张拼图一次重绘（帧间更一致）
              └─▶ 阶段 3 · 切回单帧 → 用 3D 轮廓裁掉画出界的部分 →（可选）锁定色板 → 计算指标、生成对比图
                    └─▶ 人工对比：通过 / 驳回（意见写入 out/<实验名>/verdict.json）
```

## 运行前准备

| 项目 | 说明 |
|---|---|
| Blender 4.2 及以上 | 在蓝图参数「3. Blender 可执行文件」中默认填 `blender`（已加入 `PATH` 时可直接使用）；若未加入 `PATH`，macOS 可填 `/Applications/Blender.app/Contents/MacOS/Blender`，Windows 例如 `E:\Blender 5.1\blender.exe`。图像后处理也由 Blender 内置 Python 运行，无需额外安装 Python 库 |
| ComfyUI 扩展 | 启用 [ComfyUI 扩展](../../plugins/comfy-workflow/README.md)，在「扩展插件 → ComfyUI 工作流扩展」中填写 Comfy Cloud API Key（或改用本地 ComfyUI：把重绘节点的执行目标改为本地） |
| Comfy 端模型 | 一个 SDXL 底模和一个 SDXL ControlNet Union。文件名填在参数 15、16 中，必须与 Comfy 端接口里的文件名一致。Comfy Cloud 列表里显示的名称不是接口文件名：选中模型后导出 API 工作流，查看 `control_net_name` 字段（例如 Comfy Cloud 上 xinsir union 的文件名是 `controlnet-union-sdxl-1.0.safetensors`）。画二次元风格时建议换成二次元 SDXL 底模 |
| 测试素材 | 默认使用 [four-view-3d-mixamo](../four-view-3d-mixamo/README.md) 的演示角色和 Walk 动作，只适合冒烟测试。看真实效果时，请换成 Mixamo 骨架的角色（如 Tripo 绑骨产物）和从 Mixamo 下载的 FBX 动作 |

诊断（从仓库根目录运行）：

```sh
bp diagnose examples/blueprints/guided-restyle/guided-restyle-experiment.bp --plugin-dir examples/plugins --no-default-plugins --strict
```

## 参数怎么调

| 参数 | 建议 |
|---|---|
| 重绘强度 | 从 0.45 开始。0.3 左右稳定但 3D 感明显；超过 0.55 更像手绘，但容易变脸和闪烁 |
| 线稿约束强度 / 深度约束强度 | 线稿 0.8、深度 0.5。轮廓跑偏时调高线稿；体积感不对时调高深度 |
| 使用 ControlNet | Comfy 端没有 ControlNet Union 时关闭，降级为低强度图生图。轮廓仍由 3D 遮罩锁定，但重绘强度不宜超过 0.4 |
| 朝向角 / 俯视角 | 0 为正面，90 为角色左侧，180 为背面，270 为右侧。俯视 ARPG 常用 20～35 度 |
| 帧数 / 单帧尺寸 | 默认 12 帧、320 像素，拼成 4×3 共 1280×960 的网格。网格过大时 SDXL 容易画出重复内容 |
| 高级参数 `palette` | 填入规范色板，如 `["#2b2b2b","#e8c8a8","#b03030"]`，会把角色区域的颜色量化到这些颜色。留空表示不锁色 |
| 高级参数 `inPlace` | `true` 表示原地动作（锁定髋部水平位移），适合精灵图 |

## 输出（`out/<实验名>/`）

| 文件 | 内容 |
|---|---|
| `compare.png` | 左侧为纯 3D 渲染，右侧为 AI 重绘（已锁定轮廓） |
| `compare.gif` | 逐帧对比动图（系统装有 ffmpeg 时生成），闪烁只有在动图里才看得出来 |
| `sheet_3d.png` / `sheet_restyled.png` | 两条路线的透明背景精灵表 |
| `frames/restyled/` | 重绘后的透明背景单帧 |
| `render-report.json` | 每帧的骨骼 2D 坐标和脚底锚点，后续可用于生成攻击判定框 |
| `metrics.json` | 轮廓吻合度、画出界比例、闪烁倍数（重绘 / 3D）和自动判定结果 |
| `verdict.json` | 人工结论和意见 |

## 文件说明

- [guided-restyle-experiment.bp](guided-restyle-experiment.bp)：主蓝图
- [scripts/render_passes.py](scripts/render_passes.py)：Blender 套动作与多通道渲染。重定向算法沿用 [retarget_mixamo_to_tripo.py](../four-view-3d-mixamo/blender-scripts/retarget_mixamo_to_tripo.py)，并按名称归一化匹配骨骼
- [scripts/prep_controls.py](scripts/prep_controls.py)：推导线稿、拼接控制网格
- [scripts/lock_and_compare.py](scripts/lock_and_compare.py)：切帧、锁定轮廓与色板、计算指标、生成对比图
- [scripts/sprite_ops.py](scripts/sprite_ops.py)：纯 numpy 图像运算
- [workflows/restyle-sdxl-union-lineart-depth-api.json](workflows/restyle-sdxl-union-lineart-depth-api.json)：与蓝图内置一致的 Comfy API 工作流，可导入本地 ComfyUI 单独调试
