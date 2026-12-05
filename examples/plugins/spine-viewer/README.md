# Spine 4.1 外部扩展范例

该目录演示如何将垂直行业工具（游戏 2D 骨骼动画 Spine 4.1）作为独立外部插件维护，而不侵入 BP Studio 核心引擎、核心依赖或前端构建产物。

## 验证与使用

```bash
# 静态与契约校验
npm run plugin:verify -- examples/plugins/spine-viewer

# CLI 按需挂载外部插件目录
node cli.cjs catalog --plugin-dir examples/plugins
```

在桌面端中，可将本目录复制到用户数据目录的 `plugins/` 下，并在「扩展插件…」中单独信任并启用。
