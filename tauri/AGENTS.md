# Tauri v2 桌面端宿主层（`tauri/` 与 `src-tauri/`）

本目录与根目录 `src-tauri/` 共同实现基于 **纯 Rust + Tauri v2** 的轻量跨平台桌面端（**零 Node.js 运行时依赖**）：

- **`tauri/bridge.js`**：在 Tauri WebView 中向 `renderer/studio.js` 暴露插件无关的 `window.blueprint` 契约，并通过自定义 `bpmedia://` 协议与二进制 IPC 避免图片/模型/动捕资源 Base64 膨胀。
- **`src-tauri/`**：纯 Rust 原生桌面壳，直接复用 `crates/bp-core/` 完成 100% 桌面端能力：
  - 内置 61 节点标准库 Catalog 与预设（直接取自 `bp_core::catalog`，零构建期 JS 导出依赖）；
  - 语言无关的多语言 `stdio JSON-RPC 2.0` 外部插件管理器（`plugins.rs`），支持目录发现、`manifest.json` v2 校验、信任/禁用策略、热重载、`plugin.inspect` 与 `plugin.probe`；
  - 单实例锁、窗口关闭保护、系统托盘、原生系统对话框与文件管理器联动（`native_ui.rs`）、AES-256-GCM 凭据加密与 `service-settings.json` 读写（`settings.rs`）；
  - 文档/位置/最近文件、文件拖拽导入与 `notify` 外部修改监控（`documents.rs`）、大体积白盒快照磁盘溢出/水合（`replay_spill`）、`trigger.cron`/`trigger.git` 后台触发器监听与跨端 `live_sync` 同步桥（`~/.bpstudio/live-tasks` + `127.0.0.1:45195` 回环 HTTP 桥）；
  - 全量 61 内置节点、`flow.foreach` 有界并发、`singleNode`（含仅重跑失败项 `onlyIndices`）、全能力 `ai.agent`（多模态、Skills、MCP、交互提问、`blueprintTools`、Codex CLI & Antigravity CLI 原生白盒 Runner）以及任意语言外部插件的纯 Rust 异步执行。

## 依赖边界

- `tauri/` 不直接导入 `renderer/`，只通过 `window.blueprint` 与前端解耦。
- 所有核心逻辑（编译、诊断、`.bp.js` 编解码、执行引擎、安全策略、外部插件契约）必须保留在 `crates/bp-core/` 中，确保桌面端与 `crates/bp-cli` 共享同一份真源。
