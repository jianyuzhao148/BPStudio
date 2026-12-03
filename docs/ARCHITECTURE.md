# BP Studio 架构

这是插件化的分层架构。核心提供注册、编译与调度。表现层读取声明并订阅运行事件。平台能力与外部执行器由宿主适配器提供。

| 层 | 允许的主要依赖 | 职责 |
|---|---|---|
| `sdk/` | SDK 自身 | 可移植的引脚、多线容量、泛型类型推导、摘要规则、纯函数自动布局（`layout.js`）与版本化插件契约/校验（`plugin.cjs`、`index.cjs`） |
| `core/` | SDK 与核心自身 | 注册表与外部插件冲突隔离、蓝图插件依赖声明与缺失节点占位降级、静态诊断（`diagnostics.cjs`）、子蓝图与流向执行引擎、断点中断与变量 |
| `plugins/` | SDK 与自身模块 | 内置节点单一真源定义（通用标准库 + 官方示范扩展） |
| `adapters/` | SDK 与可移植格式库 | 共享格式转换（Excel 读写、XML 解析与编码），禁止 `node:*` |
| `host/` | 核心、插件与适配器 | 插件装配、外部清单发现/信任策略/安全校验（`plugin-loader.cjs`）、文件导入路由、可移植 Agent/MCP/Skills/探针与本地服务 |
| `desktop/`、`web/` | 核心、宿主与平台服务 | 多标签并发运行、运行历史、受控图片预览、加密凭据、插件信任策略、草稿持久化与通用 `window.blueprint` 协议 |
| `renderer/src/` | 同目录模块、浏览器 SDK 与宿主桥 | 模块化画布（多选框选、自动布局、注释框、缺失扩展占位卡）、通用沙箱预览宿主（`preview-host.js`）、扩展管理面板、核查面板与诊断呈现 |

## 核心与平台

桌面通过 Electron IPC，Web 通过浏览器文件选择器和 Worker，实现同一份插件无关的 `window.blueprint` 协议（含 `catalog`、`validate`、`inspectNode`、`pickJson`、`settings/saveSettings`、`loadDrafts/saveDrafts`、`setDirtyState` 与运行控制）。两端调用同一个 `compileDocument()` 与 `runBlueprint()`。

- 桌面会话草稿写入 `userData/session-drafts.json`，服务凭据通过 Electron `safeStorage` 加密保存在 `userData/service-settings.json`，仅向工作线程下发明文凭据，不向渲染进程回传密钥。关闭存在未保存标签的主窗口时先拦截并确认。
- Web 会话草稿写入 IndexedDB（兼容旧 `localStorage` 迁移），保存后下载 JSON 副本。Web 读取用户选择的文件，下次打开页面后需要重新选择运行时使用的本地资源。

## 类型、流向与变量

- **类型与泛型**：`sdk/ports.js` 统一提供 `acceptsMultiple`、`typesCompatible` 与 `inferTypeBindings`，由 `core/document.cjs` 与 `renderer/` 共同消费。支持具名类型、动态数组类型 `X[]` 以及节点级泛型引脚 `T` / `T[]` 与通配 `Any` / `Any[]`（例如单个 `ForEach` 和 `组装列表` 即可处理任意列表类型）。
- **流向与轨迹事件**：执行引擎通过 `node`、`edge`（`kind: "exec" | "data"`，含脱敏 `preview`）、`paused`、`resumed`、`log` 和 `finished` 事件驱动界面。节点完成事件携带输出摘要，失败分支（`failed`）自动向声明的 `error: Text` 引脚填充错误信息；表现层按 `activationId` 保留循环执行轨迹。
- **中断与人工核查（Human-in-the-Loop）**：引擎支持两种共享同一 `waitForResume` 暂停/恢复协议的中断机制：① 任意非「开始」执行节点的持久化断点（`node.breakpoint`，`F9` 切换）以及恢复时的单步中断（`stepOver`），在目标节点执行前挂起并携带上游输出与变量快照；② 泛型「人工核查」节点（`flow.pause`），通过 `ctx.pause()` 挂起并展示完整数据、支持人工修订文本/数值/布尔/JSON、填写核查备注，并按「通过」或「驳回」分支恢复。两端宿主通过 `window.blueprint.resume(runId, decision)` 将人工决策传回 Worker。
- **变量**：变量在蓝图 JSON 的 `variables` 中声明，支持文本、数值、布尔、图片、文件、记录、列表、XML 与 JSON。Get 和 Set 节点只记录变量 ID，每次运行独立初始化变量存储，Set 增加修订号以触发纯节点缓存失效。

## 外部服务、统一 Agent 与子图插件

- **统一 Agent 抽象层（Multi-Provider + 双认证 + Skills + MCP）**：`host/agent-runtime.cjs` 通过统一 `ModelProvider` 契约封装 OpenAI / Codex（同时支持 **API Key / Responses API** 与桌面/CLI 下的 **Codex 登录订阅认证 `host/codex-cli.cjs`**）、Google Gemini / Antigravity（同时支持 **Gemini API Key / `generateContent`** 与桌面/CLI 下的 **Antigravity CLI 用户额度认证 `host/antigravity-cli.cjs`**）、DeepSeek（Chat Completions）、Anthropic Claude（Messages API）及任意自定义 OpenAI 兼容端点，并支持通过 `providerRegistry.register()` 持续扩展。所有 Agent 共享统一的 Skills 注入（`host/skills.cjs`，支持面板创建与工作目录 `skills/*/SKILL.md` 自动扫描）和 MCP 工具调用循环（`host/mcp.cjs` 负责跨端 Streamable HTTP MCP，`host/mcp-stdio.cjs` 负责桌面/CLI 本地 Stdio MCP）。用户可在「Agent / 服务」管理面板创建可复用的 Agent 配置，并在通用 `ai.agent`（「AI Agent」）节点中选用；历史蓝图中的旧 `openai.codex-agent` / `flow.foreach-records` 在编译加载时自动迁移到 `ai.agent` / `flow.foreach`。
- **子图与 Comfy 插件**：节点插件可通过 `inspect(config)` 声明只读/可绑定子图结构，宿主经由通用 `inspectNode(typeId, config)` 暴露给表现层，无需在 `window.blueprint` 中增加插件专项 API。
- Comfy 工作流通过 `config.bindings` 记录外层自定义引脚到内部节点输入字段的映射，执行时补丁化工作流并收集待上传图片；`host/providers.cjs` 提供可移植的本地 ComfyUI 与 Comfy Cloud 适配器，产出图片落盘至受管输出目录（Web 为虚拟产物存储）供下游节点继续消费。

## 扩展边界与验证

- **核心与社区边界**：主仓库只维护引擎核心、版本化 SDK 与通用标准库，垂直行业扩展以独立仓库发布。详见 [扩展插件规范与生态治理](PLUGINS.md)。
- **契约与安全**：外部插件通过 `manifest.json` 声明 `id`、`version`、`namespace`、`sdkVersion`、`targets` 与 `permissions`，强制命名空间前缀并禁止占用核心保留前缀；桌面端默认受限模式，按用户信任策略加载并对冲突做事务级隔离；自定义视图通过 `renderer/src/preview-host.js` 的受控沙箱（`sandbox-html` / `kv` / `table`）解耦。
- **跨端协作**：保存使用外部扩展的蓝图时自动记录 `doc.plugins`，缺失扩展时编辑端以占位节点保留参数与连线、运行端严格拦截。
- **自动化验证**：`npm run plugin:verify -- <插件目录>` 校验第三方扩展契约与安全；`npm test`、`npm run renderer:build` 与 `npm run web:build` 验证分层边界与跨端可移植性。
