# BP Studio 架构

这是插件化的分层架构。核心提供注册、编译与调度。表现层读取声明并订阅运行事件。平台能力与外部执行器由宿主适配器提供。

| 层 | 允许的主要依赖 | 职责 |
|---|---|---|
| `sdk/` | SDK 自身 | 可移植的引脚、多线容量、泛型类型推导、摘要规则、纯函数自动布局（`layout.js`）、原生 `.bp.js` 蓝图脚本解析/图编译与单文件无损序列化（`bp-script*.cjs`）及版本化插件契约/校验（`plugin.cjs`、`index.cjs`） |
| `core/` | SDK 与核心自身 | 注册表与外部插件冲突隔离、插件通用 `probes` 调度、运行时权限收口（`permissions.cjs`）、蓝图插件依赖声明与缺失节点占位降级、静态诊断（`diagnostics.cjs`）、子蓝图与流向执行引擎（`engine.cjs`、`engine-helpers.cjs`）、断点中断、循环原生状态（`loopState`）与变量 |
| `plugins/` | SDK 与自身模块 | 内置通用标准库节点单一真源定义（含声明式 `audit` 物理风险分级与可内联标记、静态诊断与反黑盒脚本检查；垂直行业扩展如 Spine、ComfyUI 迁出为独立外部插件） |
| `adapters/` | SDK 与可移植格式库 | 共享格式转换（Excel 读写、XML 解析与编码），禁止 `node:*` |
| `host/` | 核心、插件与适配器 | 插件装配、外部清单发现/信任策略/安全校验（`plugin-loader.cjs`）、可扩展触发器驱动注册与多槽位/分组并发调度（`trigger-runner.cjs`、`schedule-watcher.cjs`，复用 `sdk/triggers.cjs` 的 `createTriggerDispatcher`）、跨端实时任务注册表与本地 HTTP 同步处理（`live-tasks.cjs`，复用 `sdk/live-tasks.cjs` 协议）、大体积白盒输出与重放快照磁盘溢出存储（`replay-spill.cjs`）、文件导入路由（原生 `.bp.js` 蓝图打开及图片/Excel/XML 与外部插件声明的 `matchJson` 资源导入）、可移植 Agent/Provider/CLI 注册表（`cli-services.cjs`、`cli-runner-base.cjs`）、原子写入（`atomic-write.cjs`，含文本/JSON 写入自动安全建父目录）、MCP/Skills/探针与本地服务 |
| `crates/bp-core/` | 纯 Rust 标准库与基础 crate（零 GUI/Tauri 依赖） | **UI 无关、平台无关的纯 Rust 核心引擎库**：蓝图数据模型（`types.rs`）、引脚容量与泛型推导（`ports.rs`）、图编译器与占位降级（`compiler.rs`）、静态诊断与高危命令/子图环检测（`diagnostics.rs`）、纯函数自动布局（`layout.rs`）、原生 `.bp.js` 词法/语法解析、编译器与带 `lineMap` 无损反编译器（`script/`）、5 段 Vixie Cron 调度解析（`cron.rs`）、跨平台原生 `notify` 文件监听（`watcher.rs`）、Tokio 异步执行引擎（`engine.rs`，支持作用域帧、纯节点缓存失效、循环原生状态、子图嵌套、并行/重试、断点与人工核查暂停、Pin 缓存跳过）、**61/61 全量内置标准库执行器**（`builtins.rs` + `net_exec.rs` + `ai_http.rs` + `engineering.rs` 工程文件/ZIP/Git + `formats.rs` 图片/Excel/XML + `triggers.rs` Git/Cron 触发器 + `code_script.rs` 纯 Rust Boa JS 沙箱与受控 Python）、语言无关的 **stdio JSON-RPC 2.0 外部插件宿主**（`ext_plugin.rs`）、工作区路径安全与高危命令/脚本/环境脱敏（`security.rs`）、Win32 DPAPI / OS 密钥管理（`crypto.rs`）及原子持久化存储（`storage.rs`） |
| `crates/bp-ui/` | `bp-core`、`gpui` (v0.3)、`gpui_platform`、`rfd`（零 WebView / 零 Node.js） | **完全脱离 Web 栈的纯 Rust 原生 GPU 桌面编辑器**（Zed 同款 GPUI 渲染）：1:1 复刻 BP Studio 深色工作台（顶栏菜单、多标签栏、蓝图看板、可折叠 61 节点库、GPU 贝塞尔连线与缩放平移画布、实时 `.bp.js` 源码抽屉、节点属性与运行进度面板、人工核查暂停栏与输出/诊断/历史控制台），并内置面向 AI 自动化测试的 `--debug-port` 本地自省与控制通道（`/debug/state`、`/debug/tree`、`/debug/action`、`/debug/screenshot`）与无头单测 |
| `tauri/`、`src-tauri/` | `bp-core`、Tauri v2 与宿主 | 基于 **Rust + Tauri v2** 的轻量跨平台桌面端：`src-tauri/` 复用 `bp-core` 提供原生存储/加密/媒体边界，并对 `validate`、`diagnose`、`format-script` 与纯内置支持蓝图执行开启**纯 Rust 零 Node 快路径**，同时负责单实例锁、系统托盘、关闭守卫、原生对话框、零 Base64 的 `bpmedia://` 媒体流与二进制 IPC；`tauri/bridge.js` 向 `renderer/studio.js` 暴露与 `desktop/preload.cjs`、`web/bridge.js` 严格 1:1 对齐的 `window.blueprint` 协议；未迁入 Rust 的节点（如 CLI 订阅 Agent / MCP / JS 脚本 / 外部 `.cjs` 插件）自动无缝回落至单常驻共享运行时 `tauri/runtime-host.cjs` + `host/replay-spill.cjs` |
| `desktop/`、`web/` | 核心、宿主与平台服务 | 桌面端单实例进程锁（`desktop/profile.cjs` 防止重复开启多个 Electron 进程，二次启动自动聚焦已有窗口）、跨端看板实时同步桥（`desktop/live-sync.cjs` 提供 `127.0.0.1:45195` 本地桥接；`web/live-sync.js` 自动衔接同源预览服务 / 桌面桥 / `BroadcastChannel`，使 Desktop、CLI 与 Web 任一端看板均可实时查看并远程停止全平台活跃任务）、多标签与单标签触发器多实例并发运行（`runsByTab` 集合管理 + 全局并发上限保护）、运行历史、受控图片预览、加密凭据与插件密钥库、独立线程外部插件宿主（`plugin-host.cjs` / `plugin-worker.cjs`，支持自动崩溃恢复与触发器/导入/检视/探测代理）、插件信任策略、草稿持久化与通用 `window.blueprint` 协议 |
| `renderer/src/` | 同目录模块、浏览器 SDK 与宿主桥 | Audit-First 白盒审阅画布（`audit.js` 风险徽章与筛选、内置结构锁定防误触且仅常量可编辑、默认收起左侧节点库、审阅视图引脚折叠、纯字面量内联芯片、悬停传递上下游依赖聚焦与可选的「自动隐藏引线」同向 `Exec+Data` 管道合并，默认关闭；支持 `Shift+A` 解锁并切换完整编辑视图）、画布内非阻塞 `.bp.js` 源码同屏抽屉（`script-view.js`，`Shift+C`，支持精准双向高亮与点击代码行定位节点）、多并发运行实例状态隔离与顶部胶囊切换条（`run-instances.js`）、自动布局、注释框、缺失扩展占位卡、通用沙箱预览宿主（`preview-host.js`）、扩展管理与插件配置表单、核查面板、按运行实例展卡的看板与诊断呈现 |

## 核心与平台

桌面通过 Electron IPC，Web 通过浏览器文件选择器和 Worker，实现同一份插件无关的 `window.blueprint` 协议（含 `catalog`、`validate`、`diagnose`、`formatScript`、`inspectNode`、`pickJson`、`settings/saveSettings`、`loginProvider`、`loadDrafts/saveDrafts`、`setDirtyState` 与运行控制）。两端调用同一个 `compileDocument()` 与 `runBlueprint()`。

- 桌面会话草稿写入 `userData/session-drafts.json`，服务凭据、MCP 敏感 env/headers 与插件敏感配置通过 Electron `safeStorage` 加密保存在 `userData/service-settings.json`，运行 Worker 剥离敏感环境变量并通过一次性消息初始化服务（不把明文凭据暴露在 `workerData`），绝不向渲染进程回传密钥；外部插件统一在独立 `worker_threads`（`desktop/plugin-host.cjs` + `desktop/plugin-worker.cjs`）加载、诊断与代理触发器，Electron 主进程永不直接执行第三方插件代码。关闭存在未保存标签、活跃运行或后台触发监听的主窗口时先拦截并确认。
- Web 会话草稿与运行缓存（含 8 MB 上限与 LRU 淘汰）写入 IndexedDB（异常时自动回退 `localStorage`），保存后下载原生 `.bp.js` 蓝图文件。Web 端 JS 沙箱脚本优先在剥离网络/存储接口的嵌套 Blob Worker 中带超时隔离执行；读取用户选择的文件后，下次打开页面需重新选择运行时本地资源。

## 类型、流向与变量

- **类型与泛型**：`sdk/ports.js` 统一提供 `acceptsMultiple`、`typesCompatible` 与 `inferTypeBindings`，由 `core/document.cjs` 与 `renderer/` 共同消费。支持具名类型、动态数组类型 `X[]` 以及节点级泛型引脚 `T` / `T[]` 与通配 `Any` / `Any[]`（例如单个 `ForEach` 和 `组装列表` 即可处理任意列表类型）。
- **流向与轨迹事件**：执行引擎通过 `node`、`edge`（`kind: "exec" | "data"`，含脱敏 `preview`）、`paused`、`resumed`、`log` 和 `finished` 事件驱动界面。节点完成事件携带输出摘要，失败分支（`failed`）自动向声明的 `error: Text` 引脚填充错误信息；表现层按 `activationId` 保留循环执行轨迹。
- **中断与人工核查（Human-in-the-Loop）**：引擎支持三种共享同一 `waitForResume` 暂停/恢复协议的中断机制：① 任意非「开始」执行节点的持久化断点（`node.breakpoint`，`F9` 切换）以及恢复时的单步中断（`stepOver`），在目标节点执行前挂起并携带上游输出与变量快照；② 泛型「人工核查」节点（`flow.pause`），通过 `ctx.pause()` 挂起并展示完整数据、支持人工修订文本/数值/布尔/JSON、填写核查备注，并按「通过」或「驳回」分支恢复；③ `ai.agent` 可选交互提问（`interactionMode: "ask-when-needed"`，默认关闭），通过 `ctx.pause({ reason: "question", questions })` 与 `sdk/agent-question.cjs` 统一挂起（API 模式内置 `ask_user` 工具、Codex CLI 挂载本地鉴权 `host/ask-user-mcp.cjs` 桥接、Antigravity CLI 保持双向 `stream-json` 会话），在桌面/Web 问答卡片或交互式 CLI 回复后于原上下文无缝继续，无交互宿主自动安全降级。两端宿主通过 `window.blueprint.resume(runId, decision)` 将人工决策传回 Worker。
- **循环原生状态与变量**：`flow.foreach` 与 `flow.for-range` 支持原生 `initialState` / `state` / `finalState` 引脚，循环体内通过 `flow.loop-state` 调用 `ctx.setLoopState()` 在当前循环作用域内显式传递跨轮状态，避免滥用跨图隐形全局变量。传统蓝图级变量在 `variables` 中声明，支持文本、数值、布尔、图片、文件、记录、列表、XML 与 JSON；Get 和 Set 节点只记录变量 ID，每次运行独立初始化变量存储，Set 与 `setLoopState` 均增加修订号以触发纯节点缓存失效。

## 外部服务、统一 Agent 与子图扩展

- **统一 Agent 抽象层（Multi-Provider + 可扩展 CLI 驱动 + Skills + MCP + 蓝图调度工具）**：`host/agent-runtime.cjs` 通过统一 `ModelProvider` 契约与 `createCliRunnerRegistry` 封装 OpenAI / Codex（**API Key** 与 **Codex CLI 订阅认证**）、Google Gemini / Antigravity（**Gemini API Key** 与 **Antigravity CLI 用户额度认证**）、DeepSeek、Anthropic Claude 及任意自定义 OpenAI 兼容端点，并支持通过 `registerProviderPreset()`、`providerRegistry.register()` 与 `cliRunners.register()` 扩展新的模型服务或 CLI Agent，登录桥接统一收口为通用 `loginProvider(providerId, options)`。内置 Agent 默认零系统提示词（零降智），所有 Agent 共享统一的 Skills 注入（`host/skills.cjs`）、MCP 工具调用循环（`host/mcp.cjs` / `host/mcp-stdio.cjs`）以及可选的蓝图调度工具（`sdk/blueprint-tool.cjs` + `core/child-run.cjs` + `host/blueprint-tool-mcp.cjs`，支持 `list_blueprints` / `run_blueprint` 发现并调用同文档子蓝图及工作区 `.bp.js` 蓝图，沿 `callId` 事件流向 UI 透传只读面包屑画布、嵌套轨迹卡片、看板父子运行树与人工核查暂停）。
- **子图检视、外部扩展配置与探测**：节点插件可通过 `inspect(config)` 声明只读/可绑定子图结构（含可选 `readonlyHint`）与 `fileImport.matchJson` 文件识别，宿主经由通用 `inspectNode(typeId, config)` 暴露给表现层，无需在 `window.blueprint` 中增加插件专项 API；外部扩展可通过 `settings`（含 `secret: true` 加密保存）与 `probes` 声明独立配置和连通性测试按钮，在隔离插件 Worker 中运行。垂直行业工具（如 [examples/plugins/comfy-workflow/](../examples/plugins/comfy-workflow/) 与 [examples/plugins/spine-viewer/](../examples/plugins/spine-viewer/)）完全解耦在核心之外，安装并信任插件后才出现。

## 扩展边界与验证

- **核心与社区边界**：主仓库只维护引擎核心、版本化 SDK 与通用标准库，垂直行业扩展以独立仓库发布。详见 [扩展插件规范与生态治理](PLUGINS.md)。
- **契约与安全**：外部插件通过 `manifest.json` 声明 `id`、`version`、`namespace`、`sdkVersion`、`targets`、`permissions` 与可选 `settings`/`probes`/`triggers`，强制命名空间前缀并禁止占用核心保留前缀；桌面端默认受限模式并在独立 Worker 线程隔离加载，运行时由 `core/permissions.cjs` 强制校验 `manifest.permissions` 并按插件隔离 `ctx.pluginConfig`；自定义视图通过 `renderer/src/preview-host.js` 的受控沙箱（`sandbox-html` / `kv` / `table`）解耦。
- **跨端协作**：保存使用外部扩展的蓝图时自动记录 `doc.plugins`，缺失扩展时编辑端以占位节点保留参数与连线、运行端严格拦截。
- **自动化验证**：`npm run plugin:verify -- <插件目录>` 校验第三方扩展契约与安全；`npm test`、`npm run renderer:build` 与 `npm run web:build` 验证分层边界与跨端可移植性。
