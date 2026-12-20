# BP Studio 修改准则

先读 [架构与依赖约束](docs/ARCHITECTURE.md)。修改某个目录时，继续读该目录的 `AGENTS.md`。用户明确指定的目标、行为和交付路径优先。

## 架构原则

BP Studio 由 AI 编写蓝图，人类审阅风险、控制执行并局部调试。新增功能和重构遵循以下约束，现有例外见[架构文档](docs/ARCHITECTURE.md)，不得据此扩大耦合。

1. **核心通用化**。只将跨行业的编排、运行和宿主能力放入核心，禁止按具体插件或行业工作流增加专用分支。
2. **业务插件化**。行业算法和专用预览随插件交付，可独立安装、更新和卸载。主程序提供通用接口和预览容器。
3. **Rust 统一蓝图语义**。类型、连线、风险分析和执行规则由 `bp-core` 维护。各入口复用同一结果，不另写判定逻辑。
4. **白盒审阅优先**。折叠和嵌套必须保留可达子图的副作用、成本和人工核查提示。风险未知时明确标记，禁止当作纯计算。
5. **执行与界面解耦**。执行路径不得隐式依赖编辑器。显式声明特殊运行能力，在执行前检查并报告缺失项。

修改相关能力时，按架构文档中的验收场景验证受影响的入口。

## 开发前判断与审查

- 先判断去掉目标行业后功能是否仍有通用价值。专用流程优先使用蓝图，专用算法和预览放入插件。跨行业语义归核心，系统集成归宿主，展示交互归前端。
- 新增内置节点、核心依赖、宿主 API 或插件权限，或修改蓝图语义、执行引擎、风险规则时，先说明归属理由、替代方案、影响入口和验证办法。改变架构边界时同步更新[决策记录](docs/ARCHITECTURE_DECISIONS.md)与对应回归测试。
- 提交前运行 `npm run architecture:check`，其中包含工作区测试和构建。首次安装与检查范围见[架构回归检查](docs/ARCHITECTURE.md#架构回归检查)。保留各目录要求的专项测试，按下方验证优先级选择实测入口。

## AI 自动化验证优先级

1. 蓝图编写、编译、诊断、执行和结果断言优先使用 CLI 或 MCP。
2. 修改前端界面后运行 `node scripts/build-tauri.cjs`，再用 `cargo run -q -p bp-cli -- serve --ephemeral --port 0` 启动 Web 端。使用浏览器自动化访问终端打印的地址，实际操作受影响的功能（如画布拖拽、连线、属性编辑），涉及布局或视觉变化时截图核对。测试结束后关闭本次启动的服务。
3. Web 端已覆盖的功能不重复启动桌面客户端。仅在涉及 Tauri IPC、原生窗口与对话框、托盘、离屏渲染等桌面专属能力，或问题在 Web 端无法复现时，才进行桌面实测，按需使用桌面 Computer Use。避免干扰用户正在使用的客户端。

## 依赖边界

- **纯 Rust 核心唯一真源（`crates/bp-core/`）**：平台无关、UI 无关的蓝图核心库，统一维护类型系统、引脚容量与泛型推导（`ports.rs`）、图编译与占位降级（`compiler.rs`）、静态诊断与反黑盒检查（`diagnostics.rs`）、画布引脚投影/连线规划/子图折叠（`editor.rs`）、子图/外部蓝图调用链与文件目标校验（`subgraphs.rs`、`external.rs`、`file_targets.rs`）、子图、外部蓝图及文件操作的风险分析与摘要（`audit.rs`、`audit/targets.rs`）、自动布局（`layout.rs`）、原生 `.bp` 词法/语法解析、编译与无损反编译（`script/`）、Tokio 异步执行引擎与能力预检（`engine/`）、共享宿主运行态与并发暂停/监听管理（`host_runtime.rs`）、内置标准库节点与内嵌 Catalog/预设真源（`builtins.rs`、`catalog.rs`、`data/`）、多模态/工具循环/Skills/MCP/交互提问/蓝图调度/CLI Agent Runner 与本地 HTTP MCP 桥（`ai_http.rs`、`agent_tools.rs`、`agent_tools/listed.rs`、`agent_tools/review.rs`、`cli_runners.rs`、`mcp_bridge.rs`）、语言无关的双向 `stdio JSON-RPC 2.0` 外部插件宿主与多语言参考 SDK（`ext_plugin/`、`plugin-sdk/`）、后台触发器监听（`trigger_watch.rs`）、大快照磁盘溢出（`replay_spill.rs`）、跨端实时任务注册表（`live_tasks.rs`）、工作区安全与加密存储（`security.rs`、`crypto.rs`、`storage.rs`、`workspace_diff.rs`、`watcher.rs`）。
- **纯 Rust CLI（`crates/bp-cli/`）**：产出 `bp` 二进制，复用 `bp-core` 提供目录、诊断、检视、布局、执行、测试、监听与插件校验。`bp mcp` 提供 stdio 工具，`bp serve` 提供本地浏览器调试桥。
- **Tauri v2 桌面宿主（`src-tauri/` 与 `tauri/`）**：纯 Rust 桌面壳，复用 `bp-core` 与 `tauri/bridge.js` 向 `renderer/` 暴露插件无关的 `window.blueprint` 协议，负责窗口/托盘/对话框/媒体协议 `bpmedia://`、原生外部插件管理与 `127.0.0.1:45195` 本地同步桥。零 Node.js 运行时依赖。
- **前端表现层（`renderer/`）**：严格 TypeScript（`renderer/src/*.ts`）模块化画布、白盒审阅视图、属性表单、子图检视、源码抽屉与多蓝图看板（经 `tsc --noEmit` 校验与 `node scripts/build-tauri.cjs` 构建至 `tauri-dist/`），通过 `window.blueprint` 获取 Rust 计算的风险摘要、引脚、连线规划、子图折叠与自动布局结果，负责显示与交互。

## 修改与验证

- 节点、类型、变量、引脚和连线用稳定 ID 建模。蓝图统一以原生 `.bp` 格式保存，不维护旧版 JSON 或 `.bp.js` 蓝图兼容代码。
- 外部插件不限编程语言，采用 v2 格式的 `manifest.json` 与 `stdio JSON-RPC 2.0` 接入。`bp-core::ext_plugin` 校验保留命名空间和入口路径，并按 `permissions` 检查宿主回调。
- 提交修改前运行 `cargo test --workspace` 与 `cargo build --workspace`（零告警）。
- **AI 搭蓝图与 Skill 同步约定**：蓝图文件统一采用原生受限蓝图脚本（`*.bp`），编写或修改蓝图时遵循 `skills/bp-blueprint-author/SKILL.md` 的闭环（`catalog` → 编写 `.bp` → `diagnose --strict` → `layout --write`）以及「四边界法则」颗粒度约束。新增普通节点由 `bp catalog` 自动暴露；当修改涉及**蓝图文件格式、脚本语法、CLI 参数、诊断契约或核心编排范式**时，必须同步更新 `skills/bp-blueprint-author/SKILL.md` 与 `docs/AI_AUTHORING.md`。
