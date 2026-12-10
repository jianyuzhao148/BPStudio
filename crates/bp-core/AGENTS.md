# `crates/bp-core` 修改准则

`bp-core` 是 BP Studio 的**平台无关、UI 无关纯 Rust 核心引擎库**，为当前 Tauri v2 桌面端、未来纯原生 GUI（Avalonia / Qt Quick / GPUI）以及 CLI 提供统一底座。

## 依赖边界（硬红线）

- **严禁引入任何 GUI / Web / Tauri 依赖**：禁止依赖 `tauri`、`wry`、`tao`、`webview2`、`egui`、`gpui`、`qt` 等表现层 crate。
- **所有执行与状态流通过纯数据结构与回调/Channel 跨边界通信**：`EngineEvent` 与 JS 版 `core/engine.cjs` 事件协议保持 1:1 语义一致（`node`、`edge`、`paused`、`resumed`、`log`、`finished`），方便任意上层外壳（WebView / 原生 UI / CLI / Headless 测试）直接消费。
- **内置节点与外部扩展解耦**：61 个内置标准库节点全部通过 `NodeExecutor` trait 与 `CoreRegistry` 原生注册；外部扩展通过语言无关的 stdio JSON-RPC 2.0 协议（`ext_plugin.rs`）以隔离进程接入。
- **修改验证**：修改后必须运行 `cargo test -p bp-core` 与 `cargo test --workspace`。
