# 3D 模型与 Mixamo 动作浏览器（独立外部扩展）

本扩展提供 `model3d.preview`（脚本别名 `bp.preview3d`）节点，允许在 BP Studio 蓝图画布卡片与宽屏白盒透视弹窗中直接进行 3D 模型 360° 交互预览，并实时切换多套 Mixamo 骨骼动作（`.fbx` / `.glb` / `.bvh`）。

**可选 3D 与 Spine 插件**　在仓库根目录依次运行 `npm ci --prefix examples` 和 `npm run plugins:build`。将所需插件目录连同生成的 `web-dist/` 一起安装并启用。两个插件可分别安装，主程序构建不生成这些资源。

## 主要特性

- **本地切换动作**：接收单个绑好 Mixamo 骨骼的 `.glb` / `.fbx` 角色模型，以及一组外部 Mixamo 动作文件（可直连内置 `file.list-dir` 扫描目录），在客户端 WebGL 中实时切换播放，无需烘焙也无需重跑云端 GPU。
- **自动骨骼匹配与重定向**：自动兼容 `mixamorig:Hips`、`mixamorigHips`、`Hips` 等命名变体，按角色髋部高度归一化根位移，并支持一键切换「自动匹配 / Mixamo 直连 / 姿态重定向」。
- **完整播放与调试控件**：轨道旋转缩放平移、时间轴拖动、播放/暂停、0.25x–2x 倍速、循环开关、骨骼线可视化（`SkeletonHelper`）、线框切换、视角重置与宽屏放大浏览。
- **自动绑骨**：`model3d.autorig`（`bp.autorig3d`）对本地 `.glb` 拟合 Mixamo 骨骼，并输出绑骨模型与报告。

## 旧蓝图迁移

视频动捕节点 `model3d.video-motion` 和脚本别名 `bp.videoToMotion` 已移除。引用它的蓝图需要替换该节点并重新连接输入。已有动作文件仍可通过 `model3d.preview` 的 `animations` 引脚传入，类型为 `File[]`。

## 校验与安装

以下命令从 BP Studio 仓库根目录运行，需要已安装的 `bp` 和供插件使用的 Node.js。

```bash
# 校验外部扩展契约与安全红线
bp verify-plugin examples/plugins/model3d-viewer

# 通过 CLI 加载本扩展
bp catalog --no-default-plugins --plugin-dir examples/plugins/model3d-viewer
```

桌面端：点击「工具 → Agent / 服务 → 扩展插件 → 打开插件目录」，将本目录复制到插件目录后重新扫描并信任启用。流程使用 ComfyUI 工作流时，再安装 [ComfyUI 扩展](../comfy-workflow/README.md)。
