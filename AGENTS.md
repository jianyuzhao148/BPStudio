# BP Studio 修改准则

先读 [架构与依赖约束](docs/ARCHITECTURE.md)。修改某个目录时，继续读该目录的 `AGENTS.md`。用户明确指定的目标、行为和交付路径优先。

## 依赖边界

- **纯 Rust 核心唯一真源（`crates/bp-core/`）**：平台无关、UI 无关的蓝图核心库，统一维护类型系统、引脚容量与泛型推导（`ports.rs`）、图编译与占位降级（`compiler.rs`）、静态诊断与反黑盒检查（`diagnostics.rs`）、自动布局（`layout.rs`）、原生 `.bp.js` 词法/语法解析、编译与无损反编译（`script/`）、Tokio 异步执行引擎（`engine.rs`）、61 个内置标准库节点与内嵌 Catalog/预设真源（`builtins.rs`、`catalog.rs`、`data/`）、多模态/工具循环/Skills/MCP/交互提问/蓝图调度/CLI Agent Runner 与本地 HTTP MCP 桥（`ai_http.rs`、`agent_tools.rs`、`cli_runners.rs`、`mcp_bridge.rs`）、语言无关的双向 `stdio JSON-RPC 2.0` 外部插件宿主与多语言参考 SDK（`ext_plugin.rs`、`plugin-sdk/`）、后台触发器监听（`trigger_watch.rs`）、大快照磁盘溢出（`replay_spill.rs`）、跨端实时任务注册表（`live_tasks.rs`）、工作区安全与加密存储（`security.rs`、`crypto.rs`、`storage.rs`、`workspace_diff.rs`、`watcher.rs`）。
- **纯 Rust CLI（`crates/bp-cli/`）**：零 Node 依赖的薄命令行入口（产出 `bp` 二进制），直接复用 `bp-core` 提供 `catalog`、`diagnose`、`layout`、`run`、`watch` 与 `verify-plugin`。
- **Tauri v2 桌面宿主（`src-tauri/` 与 `tauri/`）**：纯 Rust 桌面壳，复用 `bp-core` 与 `tauri/bridge.js` 向 `renderer/` 暴露插件无关的 `window.blueprint` 协议，负责窗口/托盘/对话框/媒体协议 `bpmedia://`、原生外部插件管理与 `127.0.0.1:45195` 本地同步桥。零 Node.js 运行时依赖。
- **前端表现层（`renderer/`）**：模块化画布、白盒审阅视图、属性表单、子图检视、源码抽屉与多蓝图看板（经 `node scripts/build-tauri.cjs` 构建至 `tauri-dist/`），仅依赖同目录模块与 `renderer/lib/{ports.js,layout.js}`，通过 `window.blueprint` 调用宿主能力。

## 修改与验证

- 节点、类型、变量、引脚和连线用稳定 ID 建模。蓝图统一以原生 `.bp.js` 格式保存，不维护旧版 JSON 蓝图兼容代码。
- 外部插件不限编程语言，统一通过 `manifest.json` v2 + `stdio JSON-RPC 2.0` 接入，由 `bp-core::ext_plugin` 强制校验保留命名空间、路径安全与运行时 `permissions`（`fs`/`network`/`exec`/`ai`/`ui`）能力边界。
- 提交修改前运行 `cargo test --workspace` 与 `cargo build --workspace`（零告警）。修改前端界面时额外运行 `node scripts/build-tauri.cjs` 并在桌面端验证实际操作。
- **AI 搭蓝图与 Skill 同步约定**：蓝图文件统一采用原生受限蓝图脚本（`*.bp.js`），编写或修改蓝图时遵循 `skills/bp-blueprint-author/SKILL.md` 的闭环（`catalog` → 编写 `.bp.js` → `diagnose --strict` → `layout --write`）以及「四边界法则」颗粒度约束。新增普通节点由 `bp catalog` 自动暴露；当修改涉及**蓝图文件格式、脚本语法、CLI 参数、诊断契约或核心编排范式**时，必须同步更新 `skills/bp-blueprint-author/SKILL.md` 与 `docs/AI_AUTHORING.md`。
