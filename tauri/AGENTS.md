# Tauri v2 桌面端宿主层（`tauri/` 与 `src-tauri/`）

本目录与根目录 `src-tauri/` 共同实现基于 **Rust + Tauri v2** 的轻量跨平台桌面端：

- **`tauri/bridge.js`**：在 Tauri WebView 中向 `renderer/studio.js` 暴露与 `desktop/preload.cjs`、`web/bridge.js` 严格 1:1 对齐的 `window.blueprint` 契约，并通过自定义 `bpmedia://` 协议与二进制 IPC 避免图片/模型/动捕资源 Base64 膨胀。
- **`tauri/runtime-rpc-protocol.cjs`**：Rust 主进程与轻量共享运行时进程之间的双向 NDJSON stdio 协议封装。
- **`tauri/runtime-host.cjs`**：单常驻共享运行时宿主——所有内置蓝图并发运行复用同一事件循环（消除每运行新开一个 V8 `Worker` 线程的 +50~150 MB 堆开销），结合 `host/replay-spill.cjs` 将大体积白盒输出与重放快照异步溢出至磁盘；仅在蓝图包含已信任的第三方外部插件节点时按需回落到隔离 Worker 线程。
- **`src-tauri/`**：Rust 原生桌面壳——单实例锁、窗口关闭保护、系统托盘、原生系统对话框、OS 密钥加密、原生原子持久化存储（草稿 / 运行历史 / 运行缓存）、零 Base64 `bpmedia://` 媒体流协议与二进制 IPC 资源读取，以及共享运行时进程托管。

## 依赖边界

- `tauri/` 不直接导入 `plugins/` 或 `renderer/`，也不导入 `electron`。
- `tauri/bridge.js` 与 `desktop/preload.cjs`、`web/bridge.js` 的 `window.blueprint` 方法名集合由 `test/architecture.test.cjs` 强制保持 1:1 对齐。
- `renderer/` 与 `web/` 保持平台无关与零破坏，Web 构建（`npm run web:build`）继续完全可用。
