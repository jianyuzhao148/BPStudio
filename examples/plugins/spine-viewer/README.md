# Spine 4.1 外部扩展（检视 + 3D 渲染转 Spine）

该目录将游戏 2D 骨骼动画（Spine 4.1）资源检视与 3D 渲染导出能力作为独立外部插件维护，不侵入 BP Studio 核心引擎或前端构建产物。

**可选 3D 与 Spine 插件**　在仓库根目录依次运行 `npm ci --prefix examples` 和 `npm run plugins:build`。将所需插件目录连同生成的 `web-dist/` 一起安装并启用。两个插件可分别安装，主程序构建不生成这些资源。

## 包含节点

- `spine.preview`（**Spine 动画展示**）：读取 Spine 3.8、4.0、4.1 和 4.2 的 `.skel` 或 `.json` 骨骼文件与对应图集、贴图（可直连上游 `spine.export-from-3d`，也可选择本地骨骼文件自动匹配图集与图集引用的贴图），在画布内交互式播放各动作、查看时间轴自定义事件触发点、原点基准线并支持放大检视。
- `spine.export-from-3d`（**3D 模型与动作渲染为 Spine**）：将 3D 绑骨模型（`.glb`/`.fbx`）与 Mixamo 动作批量离屏渲染为 Spine 资源（骨骼 JSON、图集和一页或多页 PNG），支持：
  - 自定义每个动作导出后的 **Spine 动作名**（如 `Walk` → `run`、`Wave` → `skill_greet`）与全局/单动作采样 FPS；
  - 自定义顶层 **Spine 事件定义**（`int` / `float` / `string` / `audio`）与每个动作时间轴上的 **事件关键帧**（支持按 `time` 秒、`progress` `0~1` 进度或 `frame` 帧号触发）；
  - 机位角度（90° 横版朝右 / 45° 斜侧 / 0° 正面 / -90° 朝左 / 自定义偏航角）、原色/灯光着色、水平镜像与透明裁边打包。
- `spine.viewer-4.1`：轻量只读 Spine 4.1 资源引用与元信息检视节点。

## 验证与使用

以下命令从 BP Studio 仓库根目录运行，需要已安装的 `bp` 和供插件使用的 Node.js。

```bash
# 静态与契约校验
bp verify-plugin examples/plugins/spine-viewer

# CLI 按需挂载外部插件目录
bp catalog --no-default-plugins --plugin-dir examples/plugins/spine-viewer
```

在桌面端中，将本目录复制到用户数据目录的 `plugins/spine-viewer/` 下，并在「扩展插件…」中信任并启用。`spine.export-from-3d` 依赖 `web:spine-viewer`。桌面端缺少服务时，检查是否复制了 `web-dist/worker.js` 并重新加载插件。默认 CLI 可校验插件和诊断蓝图，实际导出请在桌面端运行。完整示例见 [通用角色到 Spine 蓝图](../../blueprints/four-view-3d-mixamo/universal-character-to-spine.bp.js)。
