# BP Studio 架构

BP Studio 的桌面端、CLI、MCP 服务与浏览器调试桥共用 Rust 蓝图核心。画布由同一份前端渲染，宿主负责提供运行、文件、插件和系统能力。

| 层 | 主要职责 |
| --- | --- |
| `crates/bp-core/` | 图模型和引脚规则（`types.rs`、`ports.rs`）、图编译与缺失插件占位（`compiler.rs`）、静态诊断（`diagnostics.rs`）、`.bp.js` 解析与反编译（`script/`）、画布引脚投影和连线规划（`editor.rs`）、自动布局（`layout.rs`）、异步引擎（`engine.rs`）、内置节点和目录（`builtins.rs`、`catalog.rs`、`data/`）。核心不依赖 GUI 或 Tauri。 |
| `crates/bp-cli/` | `bp` 二进制的命令行入口。执行与用例断言由 `runner.rs` 组织。`mcp_server.rs` 向外部客户端提供 stdio MCP 工具，`serve.rs` 提供本地 HTTP + SSE 调试桥。 |
| `src-tauri/` | 原生桌面宿主，负责 Tauri IPC、窗口与托盘、对话框、文档和文件监控、加密设置、扩展管理、`bpmedia://` 媒体协议，以及桌面实时任务同步。 |
| `tauri/bridge.js` | 向画布暴露统一的 `window.blueprint` 契约。桌面套用 Tauri IPC 和原生事件。浏览器调试使用 `bp serve` 的本地 HTTP 和 SSE。 |
| `renderer/` | HTML、CSS、JavaScript 画布和白盒审阅界面。Three.js 和 MediaPipe 负责 3D 预览与动捕。前端采集交互和实际节点尺寸，展示 Rust 返回的引脚、连线校验与布局结果。构建产物位于 `tauri-dist/`。 |
| `examples/plugins/` | 独立扩展示例。插件通过 v2 格式的清单和双向 stdio JSON-RPC 2.0 接入。 |

## 蓝图、执行与扩展

- **蓝图文件**使用受限声明式 `.bp.js`。末尾的 `// @bp-meta {...}` 保存坐标、注释框、断点、引脚标签、锁定状态及插件依赖。反编译器可生成 `lineMap`，供源码抽屉和画布定位。
- **引脚和布局**由 Rust 维护。画布和 CLI 使用相同的泛型推导及布局算法。画布可传入实测节点尺寸和选区，CLI 按节点定义估算尺寸并处理主图和每个子图。
- **执行和白盒轨迹**由 `bp-core` 推进。核心提供变量、循环原生状态、并发、失败隔离、仅重跑失败项、断点、人工核查与 Pin 输出。运行事件通过宿主传给界面或 CLI，较大的重放数据由 `replay_spill.rs` 落盘。
- **Agent 与 MCP**有不同入口。`ai.agent` 可调用模型 API 或本机 Agent CLI，并通过引擎内部的 MCP 客户端或环回桥处理工具、提问及蓝图调度。`bp mcp` 则向外部 AI 客户端公开蓝图目录、诊断、检视、布局、执行、测试和插件校验。
- **插件**在独立进程中运行，语言由插件作者选择。宿主对 `host.*` 调用校验声明的能力，并按工作区规则处理文件请求。经典 Node 插件按需启动 Node 适配器，Python 插件由相应解释器执行。详细约定见 [插件规范](PLUGINS.md)。
- **任务与存储**由核心和宿主共同提供。Cron、Git 和插件触发器通过 `trigger_watch.rs` 调度。CLI 与桌面端利用 `~/.bpstudio/live-tasks` 共享活跃任务信息，桌面端默认在 `127.0.0.1:45195` 提供本地同步。设置与凭据使用原子写入及加密存储。

## 本地调试和验证

`bp serve` 默认在 `127.0.0.1:45196` 服务已构建的 `tauri-dist/`。浏览器可验证画布、文档绑定、编译、排版、运行和事件流。原生文件选择器、拖拽导入、另存为对话框、服务登录和桌面专用离屏渲染应通过 Tauri 桌面端验证。Windows 桌面端可按需在测试进程设置 `BP_STUDIO_CDP_PORT`，供 WebView2 调试。

先构建前端，再运行 Rust 测试和构建。浏览器传输可用 `npm run ui:verify` 检查，操作示例见 [蓝图编写指南](AI_AUTHORING.md)。
