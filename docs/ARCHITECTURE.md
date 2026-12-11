# BP Studio 架构

BP Studio 采用**纯 Rust 核心 + 语言无关多进程外部插件 + Tauri v2 轻量桌面表现层**的清晰分层架构。核心与 CLI 零 Node.js 依赖，前端 WebView 仅保留渲染与交互表现层。

| 目录 / 层 | 允许的主要依赖 | 职责 |
|---|---|---|
| `crates/bp-core/` | 纯 Rust 标准库与基础 crate（零 GUI/Tauri 依赖） | **UI 无关、平台无关的纯 Rust 核心引擎唯一真源**：蓝图数据模型与动态风险分层（`types.rs`，含 `audit.byConfig`）、内置 61 节点完整 Catalog 与预设真源（`catalog.rs` + `data/`）、引脚容量与泛型推导（`ports.rs`）、图编译器与缺失插件占位降级（`compiler.rs`）、静态诊断与反黑盒检查（`diagnostics.rs`）、纯函数自动布局（`layout.rs`）、**原生 `.bp.js` 无损解析/编译与带 `lineMap` 结构化反编译**（`script/`）、5 段 Cron 解析（`cron.rs`）、原生后台触发器监听与 4 种并发调度（`trigger_watch.rs`）、大快照磁盘溢出/水合（`replay_spill.rs`）、跨端 `~/.bpstudio/live-tasks` 任务注册表（`live_tasks.rs`）、跨平台 `notify` 文件监控（`watcher.rs`）、Git/FS 工作区变更归因（`workspace_diff.rs`）、Tokio 异步执行引擎（`engine.rs`，支持作用域帧、纯节点缓存失效、`flow.foreach` 1–16 有界并发与失败隔离、`onlyIndices`/`batchFailures` 仅重跑失败项、循环原生状态、子图嵌套、并行/重试、断点与人工核查暂停、Pin 跳过、`outputPreview` 受控预览、白盒 `node-trace` 200 条/16 KB 截断与输入快照）、**61/61 全量内置标准库执行器**（`builtins.rs`、`net_exec.rs`、`engineering.rs`、`formats.rs`、`triggers.rs`、`code_script.rs` 纯 Rust Boa JS 沙箱与受控 Python）、**全能力原生 Agent 运行时**（`ai_http.rs` 多模态图片/递归 JSON Schema 校验/思考块提取/上下文压缩、`agent_tools.rs` Skills/HTTP&stdio MCP 工具循环/`ask_user` 交互提问/`blueprintTools` 蓝图调度与 `callId` 嵌套事件、`cli_runners.rs` & `mcp_bridge.rs` Codex CLI / Antigravity CLI 原生白盒 Runner 与带 Bearer 鉴权的本地环回 HTTP MCP 桥）、**语言无关双向 `stdio JSON-RPC 2.0` 外部插件宿主与多语言参考 SDK**（`ext_plugin.rs` + `plugin-sdk/`，强制 `manifest.json` v2 校验、保留命名空间防护、路径安全与运行时 `permissions` 强拦截）、路径安全与高危确认（`security.rs`）、AES-256-GCM / DPAPI 凭据加密（`crypto.rs`）及原子持久化存储（`storage.rs`） |
| `crates/bp-cli/` | `bp-core` 与 Tokio | **纯 Rust 薄命令行入口（`bp` 二进制）**：零 Node 依赖复用 `bp-core` 实现 `catalog`、`diagnose [--strict]`、`layout [--write]`、`run [--input/--provider-auth/--plugin-dir]`、`watch`、`verify-plugin` 与 `~/.bpstudio/live-tasks` 跨端同步/远程停止 |
| `src-tauri/`、`tauri/` | `bp-core` 与 Tauri v2 | **纯 Rust + Tauri v2 桌面端宿主（零 Node.js 运行时）**：通过 `tauri/bridge.js` 向 WebView 暴露插件无关的 `window.blueprint` 协议与 `bpmedia://` 零 Base64 媒体流；原生接管文档/文件导入/外部变更监控（`documents.rs`）、多语言外部插件管理（`plugins.rs`）、凭据加密设置（`settings.rs`）、系统对话框/托盘/单实例锁/关闭守卫（`native_ui.rs`、`lib.rs`）、`127.0.0.1:45195` 跨端同步桥（`live_sync.rs`）以及全部编译、诊断、执行与后台触发监听 |
| `renderer/` | 同目录模块、Three.js / MediaPipe、`window.blueprint` | Audit-First 白盒审阅画布（风险徽章与筛选、结构锁定、`Shift+A` 解锁编辑、`Shift+C` 同屏 `.bp.js` 源码抽屉与双向高亮、Rust 引脚投影、连线规划与自动布局、注释框、缺失扩展占位卡、受控沙箱预览宿主、核查与提问卡片、多实例运行切换条与多蓝图实时看板），经 `node scripts/build-tauri.cjs` 打包至 `tauri-dist/` |
| `examples/plugins/` | 语言无关 `manifest.json` v2 + `stdio JSON-RPC 2.0` | 垂直行业外部扩展参考样例（如 ComfyUI 工作流、Spine 骨骼等），与核心完全解耦 |

## 核心设计不变式

- **单一原生蓝图格式（`.bp.js`）**：AI 编写、画布保存与引擎执行共用同一份受限声明式 `.bp.js`，末尾单行 `// @bp-meta {...}` 无损持久化画布坐标、注释框、断点、引脚别名、锁定态与扩展依赖。
- **类型、流向与中断协议**：泛型引脚 `T`/`T[]`/`Any`、多线容量、循环原生状态（`initialState`/`state`/`finalState` + `flow.loop-state`）与统一 `PauseRequest`/`ResumeDecision` 暂停协议（断点、`stepOver`、`flow.pause`、`ask_user`）由 `bp-core` 统一实现。画布通过 Tauri IPC 提交当前作用域与编辑请求。布局可接收实测节点尺寸，CLI 使用相同布局算法和估算尺寸。
- **无损被动白盒（Zero-Degradation Whitebox）**：`ai.agent` 默认零系统提示词透传，被动采集输入快照、思考过程（`reasoning`）、工具调用（`tool`）、响应与工作区 `workspaceDiff`，绝不破坏 Agent 原生推理循环。
- **多语言外部插件与安全边界**：任意语言编写的外部插件均在独立子进程中运行，由 `bp-core::ext_plugin` 强制执行保留命名空间隔离、环境变量脱敏与按 `manifest.permissions`（`fs`/`network`/`exec`/`ai`/`ui`）的能力裁剪。
- **验证方式**：`cargo test --workspace`、`cargo build --workspace`（零告警）与 `node scripts/build-tauri.cjs`。
