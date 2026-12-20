# Tauri v2 桌面端宿主层（`tauri/` 与 `src-tauri/`）

本目录与根目录 `src-tauri/` 共同实现基于 **纯 Rust + Tauri v2** 的轻量跨平台桌面端（**零 Node.js 运行时依赖**）：

- **`tauri/bridge.js`**：向 `renderer/studio.js` 暴露插件无关的 `window.blueprint` 契约。桌面端通过 Tauri IPC 和 `bpmedia://` 提供媒体访问，浏览器调试态通过 `bp serve` 的 HTTP 和 SSE 传输。
- **`tauri/frame-bridge.js` 与 `tauri/frame-worker.html`** 为隐藏 WebView 提供专用通信入口。桌面宿主通过 `src-tauri/src/frame_worker.rs` 调度离屏计算。插件模块就绪后注册 `web:<插件 ID>`，编辑器不接收计算任务。
- **`src-tauri/`**：纯 Rust 原生桌面壳，直接复用 `crates/bp-core/`：
  - 应用入口、共享状态与 Tauri IPC 命令路由（`lib.rs`、`main.rs`、`state.rs`、`commands.rs`）、编辑器语义代理（`editor.rs`）与受限媒体协议 `bpmedia://`（`media.rs`）；
  - 内置标准库 Catalog 与预设（直接取自 `bp_core::catalog`，零构建期 JS 导出依赖）；
  - 语言无关的多语言 `stdio JSON-RPC 2.0` 外部插件管理器（`plugins.rs`），支持目录发现、v2 格式的清单和入口校验、信任/禁用策略、热重载、`plugin.inspect` 与 `plugin.probe`；
  - 单实例锁、窗口关闭保护、系统托盘、原生系统对话框与文件管理器联动（`native_ui.rs`）、AES-256-GCM 凭据加密与 `service-settings.json` 读写（`settings.rs`）；
  - 文档/位置/最近文件、文件拖拽导入与 `notify` 外部修改监控（`documents.rs`）、大体积白盒快照磁盘溢出/水合（`replay_spill`）、`trigger.cron`/`trigger.git` 后台触发器监听与跨端 `live_sync` 同步桥（macOS/Linux `~/.bpstudio/live-tasks`、Windows `%LOCALAPPDATA%/BPStudio/live-tasks` + `127.0.0.1:45195` 回环 HTTP 桥）；
  - 全部内置节点、`flow.foreach` 有界并发、`singleNode`（含仅重跑失败项 `onlyIndices`）、全能力 `ai.agent`（多模态、Skills、MCP、交互提问、`blueprintTools`、Codex CLI & Antigravity CLI 原生白盒 Runner）以及任意语言外部插件的纯 Rust 异步执行。

## 依赖边界

- `tauri/` 不直接导入 `renderer/`，只通过 `window.blueprint` 与前端解耦。
- 最近文件与实时任务共用 `bp_core::live_tasks::summarize_blueprint_preview_with_source`，传入蓝图所在目录和已知文件路径。画布和看板请求 `graph-ports` 时传入对应的 `tabId`，查看外部运行快照时附带 `snapshotFile`。同步时保留未知风险和来源，禁止把不完整的统计当作纯计算。
- 编译、诊断、`.bp` 编解码、执行引擎、引脚规则、布局、安全策略和插件契约由 `crates/bp-core/` 维护。
- 修改 `window.blueprint` 方法时同步检查 `src-tauri/src/commands.rs` 与 `crates/bp-cli/src/serve.rs` 的处理。原生功能在浏览器不可用时明确返回受限结果。
