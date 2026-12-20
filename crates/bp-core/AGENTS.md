# `crates/bp-core` 修改准则

`bp-core` 是 BP Studio 的**平台无关、UI 无关纯 Rust 核心引擎库**，为 Tauri 桌面端、CLI、MCP 和本地浏览器调试桥提供统一底座。

## 依赖边界（硬红线）

- **严禁引入任何 GUI / Web / Tauri 依赖**：禁止依赖 `tauri`、`wry`、`tao`、`webview2`、`egui`、`gpui`、`qt` 等表现层 crate。
- **所有执行与状态流通过纯数据结构与回调/Channel 跨边界通信**：`EngineEvent` 定义 `node`、`edge`、`paused`、`resumed`、`log`、`finished` 等运行事件，宿主负责将事件传给界面、CLI 或测试。
- **画布计算复用核心**：`ports.rs` 定义引脚规则，`editor.rs` 提供引脚投影和连线规划，`layout.rs` 提供桌面与 CLI 共用的布局算法。
- **内置节点与外部扩展解耦**：内置标准库节点全部通过 `NodeExecutor` trait 与 `CoreRegistry` 原生注册；外部扩展通过语言无关的 stdio JSON-RPC 2.0 协议（`ext_plugin.rs`）以隔离进程接入。
- **风险与执行能力**。`audit.rs` 沿显式子图和静态外部调用分析风险，`audit/targets.rs` 描述文件操作。各入口向 `analyze_with_source` 传入当前目录和已知文件路径。外部调用按 `external.rs` 的规范化路径逐分支检查，内部子图按 `subgraphs.rs` 的上限独立计数。核查策略和入参解析复用 `external.rs`。文件操作参数由 `file_targets.rs` 维护，预览和执行共用 `security.rs` 解析写入路径。`live_tasks.rs` 生成桌面与 CLI 共用的预览。新增必需服务时用 `executionRequirements` 声明，并在 `engine/preflight.rs` 复用执行路径检查。可选预览不应成为运行条件。
- **修改验证**：修改后必须运行 `cargo test -p bp-core` 与 `cargo test --workspace`。
