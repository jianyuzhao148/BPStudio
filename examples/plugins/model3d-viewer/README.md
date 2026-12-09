# 3D 模型与 Mixamo 动作浏览器（独立外部扩展）

本扩展提供 `model3d.preview`（脚本别名 `bp.preview3d`）节点，允许在 BP Studio 蓝图画布卡片与宽屏白盒透视弹窗中直接进行 3D 模型 360° 交互预览，并实时切换多套 Mixamo 骨骼动作（`.fbx` / `.glb` / `.bvh`）。

## 主要特性

- **零算力换动作**：接收单个绑好 Mixamo 骨骼的 `.glb` / `.fbx` 角色模型，以及一组外部 Mixamo 动作文件（可直连内置 `file.list-dir` 扫描目录），在客户端 WebGL 中实时切换播放，无需烘焙也无需重跑云端 GPU。
- **自动骨骼匹配与重定向**：自动兼容 `mixamorig:Hips`、`mixamorigHips`、`Hips` 等命名变体，按角色髋部高度归一化根位移，并支持一键切换「自动匹配 / Mixamo 直连 / 姿态重定向」。
- **完整播放与调试控件**：轨道旋转缩放平移、时间轴拖动、播放/暂停、0.25x–2x 倍速、循环开关、骨骼线可视化（`SkeletonHelper`）、线框切换、视角重置与宽屏放大浏览。
- **离线摄像头实时全身动捕**：在 3D 预览工具栏点击「动捕」即可调用本地摄像头（基于本地离线打包的 MediaPipe Pose Landmarker），将全身 33 个 3D 关键点实时映射给角色骨骼，支持镜像模式、下蹲脚底接地与左右侧移/跳跃根位移、一键中立姿态校准、摄像头骨骼画中画，并同步联动头发与布料实时物理。
- **视频人物动作转模型动作（`.bvh`）**：在 3D 预览工具栏点击「视频提动作」即可选择本地 `.mp4/.webm/.mov` 视频逐帧提取全身动作，直接映射到当前 3D 模型播放预览并一键导出通用 Mixamo 标准 `.bvh`；也可在 `.bp.js` 蓝图中使用 `model3d.video-motion`（`bp.videoToMotion`）节点自动把视频转为 `.bvh` 动作文件。

## 校验与安装

```bash
# 校验外部扩展契约与安全红线
npm run plugin:verify -- examples/plugins/model3d-viewer

# 通过 CLI 加载本扩展
npm run cli -- catalog --plugin-dir examples/plugins
```

桌面端：点击「工具 → Agent / 服务 → 扩展插件 → 打开插件目录」，将本目录与 `comfy-workflow` 一并复制到插件目录后重新扫描并信任启用即可。
