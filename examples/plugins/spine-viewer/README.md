# Spine 4.1 外部扩展（检视 + 3D 渲染转 Spine）

该目录将游戏 2D 骨骼动画（Spine 4.1）资源检视与 3D 渲染导出能力作为独立外部插件维护，不侵入 BP Studio 核心引擎或前端构建产物。

## 包含节点

- `spine.preview`（**Spine 动画展示**）：读取任意 Spine 4.x `.json` + `.atlas` + `.png` 文件（可直连上游 `spine.export-from-3d`，也可单独选中本地 `.json` 自动匹配同名 `.atlas`/`.png`），在画布内交互式播放各动作、查看时间轴自定义事件触发点、原点基准线并支持放大检视。
- `spine.export-from-3d`（**3D 模型与动作渲染为 Spine**）：将 3D 绑骨模型（`.glb`/`.fbx`）与 Mixamo 动作批量离屏渲染为标准 Spine 4.1 资源（`<name>.json` + `<name>.atlas` + `<name>.png`），支持：
  - 自定义每个动作导出后的 **Spine 动作名**（如 `Walk` → `run`、`Wave` → `skill_greet`）与全局/单动作采样 FPS；
  - 自定义顶层 **Spine 事件定义**（`int` / `float` / `string` / `audio`）与每个动作时间轴上的 **事件关键帧**（支持按 `time` 秒、`progress` `0~1` 进度或 `frame` 帧号触发）；
  - 机位角度（90° 横版朝右 / 45° 斜侧 / 0° 正面 / -90° 朝左 / 自定义偏航角）、原色/灯光着色、水平镜像与透明裁边打包。
- `spine.viewer-4.1`：轻量只读 Spine 4.1 资源引用与元信息检视节点。

## 验证与使用

```bash
# 静态与契约校验
npm run plugin:verify -- examples/plugins/spine-viewer

# CLI 按需挂载外部插件目录
node cli.cjs catalog --plugin-dir examples/plugins
```

在桌面端中，将本目录复制到用户数据目录的 `plugins/spine-viewer/` 下，并在「扩展插件…」中信任并启用；蓝图示例见 `examples/blueprints/four-view-3d-mixamo/render-3d-to-spine.bp.js`。
