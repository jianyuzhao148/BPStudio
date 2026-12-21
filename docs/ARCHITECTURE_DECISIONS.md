# 架构决策记录

这里记录影响依赖方向、执行语义或信任边界的决定。变更既有决定时追加新记录，并在旧记录上标注被哪一条取代。日常实现细节写入变更说明。

## 001　蓝图语义与风险分析归属 Rust 核心

**状态**　已采纳

画布、看板、CLI 和 MCP 需要对同一份蓝图给出一致的结论。类型、引脚、连线、执行规则和风险分析由 `bp-core` 维护。入口负责收集输入和展示结果。任何入口都不能把缺少信息解释为纯计算。

**代价与验证**　编辑器请求是异步的，结果到达前显示风险未知。使用两层子图验证副作用、成本、人工核查和来源，覆盖配置变化、循环和缺失插件。

## 002　行业能力由插件交付

**状态**　已采纳

专用算法、依赖和预览随插件安装。宿主只提供通用接口，按已加载插件校验权限、路径和服务归属。多个插件复用的行业代码可在插件侧共享，构建后各自携带依赖。

**代价与验证**　插件需要单独构建。独立复制发布目录验证握手，停用后检查缺失节点提示和无关蓝图执行。涉及预览时在桌面验证实际渲染。

## 003　执行前检查必需服务

**状态**　已采纳

节点声明必需的执行能力，宿主注册可用服务。执行引擎在进入执行路径前完成检查，可选预览不参与执行依赖。计算模块运行在独立环境中。

**代价与验证**　不同宿主提供的能力可能不同。无编辑器测试分别覆盖服务缺失时无副作用、注入服务后调用成功到达处理器，以及有效 Pin 跳过依赖。

## 004　Agent 按请求发现最近蓝图

**状态**　已采纳

桌面宿主通过 RunOptions 注入读取当前文档路径和最近文件的回调。核心无需读取桌面配置或依赖窗口。按次读取能同时发现新增文件和已保存的修改，避免长期监控所有候选文件。每次 Agent 激活独立编译候选，列表与执行复用同一快照。显式子图沿用来源，外部蓝图不继承桌面历史权限。没有来源时，运行预检报告可达节点缺少该能力。

仅显式选择 recent 时开放跨目录调度。最近文件可能含有敏感路径、描述及副作用，使用前应审查候选并限制消息来源。原有 off、subgraphs、workspace 模式保持原行为。切回 off 即可停用。核心回归 recent_refreshes_between_requests_and_pins_the_listed_version 覆盖版本一致性、列表变更、越界拒绝和缺失能力。桌面验收见 Telegram 示例说明。

## 005　调用前核查和触发来源答复

**状态**　已采纳

桌面 Agent 选择 recent-review 后，核心从当前请求的最近文件快照提取可编辑参数，复用已有风险分析和暂停协议，在调用前核查一次。只修改内存副本，目标内部原有核查仍然生效。仅靠提示词无法保证先核查，另开监听会争用消息，并可能被同一会话队列阻塞。

桌面宿主只把问答、调用前核查和显式暂停转交原监听。需插件声明 review 权限，入口显式开启 triggerReview，且监听仍有效。插件负责鉴别请求人和匹配回复，宿主以先收到的有效决定为准。断点和命令安全检查仍由本地处理。插件可能看到核查数据并作出决定，只授权可信插件和会话。关闭 triggerReview 可恢复仅桌面交互。

回归覆盖调用前拒绝和临时修改、Node SDK 往返、监听停止、跨用户和过期按钮。桌面验收步骤见 Telegram 蓝图助手示例。

## 006　Agent 显式引用可调用蓝图

**状态**　已采纳

最近文件随编辑操作变化，目录扫描也会纳入临时副本。选择 `listed-review` 时，Agent 的 `blueprintPaths` 保存允许调用的文件，免去独立注册表和路径发现服务。旧的最近文件模式仍可单独使用。

桌面、Web、CLI 和 MCP 将调用方目录传给核心诊断。核心按路径报告失效引用，在每次 Agent 请求前编译并固定目标快照，沿用已有的调用核查。移动文件后需更新引用，不按同名文件自动替换。回归覆盖路径失效、路径去重、未列入的目标、单轮快照和批准或拒绝。

## 007　指定蓝图的图片传递

**状态**　已采纳

附件来自上游节点，让模型生成本地路径会允许它替换文件，也可能将路径发往外部核查界面。核心在指定蓝图模式下将调用方的图片引脚绑定到目标的单个 Image 输入，并从可编辑参数中移除该项。核查通过后才执行。目标返回的首张图片经 Agent 输出引脚交给下游，工具结果只提供图片标记。所有宿主共用该执行逻辑。

下载附件和按原文件发送由插件负责，抠图算法与模型配置保留在业务蓝图。未使用此模式的调用方式保持不变。回归覆盖伪造路径、缺图、核查内容、图片返回、照片及图片文件下载和原 Bot 回传。

## 008　确定性外部蓝图调用节点（`flow.call-blueprint`）

**状态**　已采纳

多专家蓝图编排需要在图控制流（含 `flow.parallel` 与 `flow.foreach`）中以零 Token 成本确定性调用外部 `.bp`，并保留跨文件白盒风险分析、能力预检与嵌套轨迹下钻。仅靠 `system.exec` 调用 CLI 会丢失嵌套轨迹、取消信号与静态风险传播；仅靠 `ai.agent` 的 `blueprintTools` 则消耗模型轮次且难以并发扇出。

新增跨行业通用内置控制流节点 `flow.call-blueprint`（脚本别名 `bp.callBlueprint`），归属 `bp-core` 标准库。目标相对路径按调用方目录解析，被调用蓝图在其自身目录执行，且不继承桌面最近文件列表；内置循环路径检测与最大嵌套深度上限（5）。支持 `pausePolicy`（`inherit` / `approve` / `reject` / `fail`），仅对目标内显式 `flow.pause` 人工审阅节点生效，绝不绕过断点、单步、命令/脚本安全确认与交互提问。静态审计（`audit::analyze_at`）对可解析的静态路径递归传播子蓝图全部风险与来源，对动态路径、缺失文件或循环标注为 `unknown`；诊断（`diagnose_document_at`）校验静态目标有效性与手动入口；预检（`engine/preflight.rs`）递归校验可达静态外部蓝图的服务能力；运行期发出标准 `child-run-start` / `child-run-end` 事件供桌面与浏览器画布复用白盒下钻视图。

影响入口：`bp-core`、`bp-cli`（`diagnose`/`inspect`/`run`/`serve`）、`src-tauri` 与 `renderer/`。未使用该节点的既有蓝图完全兼容。核心回归 `flow_call_blueprint_executes_audits_preflights_and_respects_pause_boundary` 覆盖脚本往返、诊断、跨文件风险传播、子目录隔离、循环拦截、嵌套事件流及断点不可绕过边界。

## 009　蓝图文件扩展名统一为 `.bp`

**状态**　已采纳

原双扩展名 `.bp.js` 无法被系统原生文件对话框直接过滤（只能退而使用 `["js"]` 并额外剥离 `.js`），也容易被外部 JS 工具链误当作普通脚本。蓝图脚本语义不变（仍为受限声明式脚本与末尾 `// @bp-meta`），文件扩展名统一改为单扩展名 `.bp`，**不保留 `.bp.js` 兼容**。

`bp-core` 统一导出 `BLUEPRINT_EXT` / `is_blueprint_path` / `strip_blueprint_ext`，桌面端（打开、保存、拖拽导入、恢复 `locations` 与 `recent`）、CLI/MCP（`read_bp_script_file`、`BlueprintSourceInput`、`bp test`）、浏览器调试桥（`--open`、`open-blueprint-path`）以及内部跨蓝图调用/审计/诊断/预检均只接受 `.bp`。外部编辑器或代码托管平台不再默认按 JS 高亮，需按需配置 `.bp` 的语法关联。

## 010　跨文件审阅和预检采用被调用蓝图的上下文

**状态**　已采纳

同一份蓝图在画布、看板和 Agent 中曾因缺少文件目录显示不同的风险。桌面父图的最近文件回调也曾令预检误判外部文件具备同一能力，导致前序写入完成后才报错。

由 `bp-core` 统一解析静态目标和文件操作，预检沿调用链区分当前文档与外部文件。宿主只提供目录和实际可用的服务。向子文件转授最近列表会扩大权限，在前端重写风险规则则需要维护两套语义。继续保留跨目录文件访问，使用 `auditSources[].fileTarget` 告知审阅者潜在改动。可由触发来源收到的确认文本只包含操作和风险提示，省略解析后的写入路径。

现有 `graph-ports` 增加可选快照位置与文件依赖标记，旧蓝图无需迁移。只缓存父图内容无法发现磁盘上的子文件改动，因此可见画布和看板定期复核。静态审阅无法保证执行时磁盘内容不变，动态调用仍在实际进入时预检。

验证覆盖 `execution_services` 的父图写入哨兵、`audit::targets`、Agent 调用前核查、桌面运行与监听任务以及 `scripts/verify-ui-bridge.cjs`。人工验收可让父图暂停，修改子文件，把写入替换为核查，确认看板和画布同步更新并停止本次运行。

## 011　调用链预检与文件目标校验

**状态**　已采纳，补充 008 和 010

外部调用到达执行节点时才检查文件，可能让父图先写入再失败。曾经省略根文件身份还会让循环调用重复执行父图。单用全局已访问集合会误拦并列分支，同一计数器也会让内部子图占用外部调用额度。

`bp-core` 以宿主提供的根文件为起点，按分支维护规范化路径和外部深度。审阅、诊断、预检及实际调用共享路径规则。根文件不占外部 5 层额度，内部子图在各文档内单独计数。完整诊断覆盖草稿，运行预检尊重所选入口、Pin 和回放。静态检查增加了读盘和编译开销，执行时仍须核对磁盘上的目标。

写入、改后缀和目录同步统一区分字段省略与显式空值。仅未接线且省略字段时取 Catalog 默认值。动态目标在操作前检查。此规则不改变文件访问权限，也不提供事务回滚。

**验证**　`crates/bp-core/tests/call_chain.rs` 检查失败前文件内容、循环、深度、并列调用、历史回放与动态输入。`scripts/verify-ui-bridge.cjs` 对照 CLI、MCP、Web 的嵌套错误与当前标签中的未保存修改。

## 012　静态参数和可达调用在首次副作用前校验

**状态**　已采纳，补充 010 和 011

旧实现遇到尚未创建的中间目录时，可能把包含 `..` 的路径误报为目录内写入。另一个问题是诊断已拒绝的核查策略仍可在执行时继承父图的自动批准。仅在编辑器中校验会遗漏 CLI、MCP 和自动触发的运行。

由 `bp-core` 共享路径、文件参数、外部调用入参和核查策略的规则。解析写入路径时保留现有符号链接的语义，折返到已存在的目录后继续解析。保留显式跨目录读写能力。缺省策略沿用父图，显式无效值直接报错。

诊断检查全部定义，运行预检只检查所选入口可达的节点和已知输入。内部子图逐层去重，同一目标先由较短的分支到达时仍会检查较长分支。可达的 `listed-review` 清单在真实运行前编译一次，代价是额外读盘。每轮调度继续使用当轮快照，动态目标和运行时输入在可用时校验。

**验证**　`call_chain` 覆盖 16 与 17 层、并列调用、未创建目录与符号链接、无效清单、核查策略和文件操作。用已有文件及写入标记核对副作用。`scripts/verify-ui-bridge.cjs` 对照 CLI、MCP、Web 审阅结果，并验证无效策略在父级自动批准时仍会停止执行。

## 013　蓝图文件路径

**状态**　已采纳

文件、目录和命令 cwd 可由变量或输入传入。绝对路径直接使用，允许跨目录，相对路径以当前 .bp 文件所在目录为准。跨文件调用使用被调用蓝图自己的目录，未保存的草稿或无文件的源码使用进程当前目录。桌面端无需选择工作目录，bp run 和 bp watch 不再使用 --workspace，MCP 和测试套件也不再设置 workspace。迁移旧蓝图时将外部工程路径显式传入，尤其应检查覆盖写入和目录同步目标。仅运行可信蓝图。预览授权、插件能力声明、敏感环境变量过滤和高危操作核查保持独立。

## 014　`ai.agent` 静态风险分级覆盖自主副作用、人工核查与指定清单

**状态**　已采纳，补充 001、006 和 010

此前 `ai.agent` 在静态白盒审阅中只固定标为 `cost`，导致开启自主执行权限（`approveForMe: true`）、人工提问/调用前核查（`interactionMode: "ask-when-needed"` / `blueprintTools: "recent-review" | "listed-review"`）或静态清单目标（`blueprintTools: "listed-review"` + `blueprintPaths`）时，审阅者在主图和看板上看不到对应的副作用、人工核查或外部文件目标风险。

由 `crates/bp-core/src/audit.rs` 在保留 `cost` 的前提下按静态配置增补风险分类：`approveForMe: true` 追加 `side-effect`；`interactionMode: "ask-when-needed"` 及 `recent-review` / `listed-review` 追加 `gate`；`listed-review` 沿 `blueprintPaths` 复用 `CallChain` 展开全部静态候选 `.bp`，上浮其嵌套风险与 `fileTarget` 并标记 `depends_on_files = true`，清单缺失、条目非法、循环、超深或缺少手动入口时保留已知风险并追加 `unknown`。纯推理默认配置仍只显示 `cost`，不会制造无谓告警。

**影响与验证**　画布、看板、CLI `bp inspect` 与 MCP `bp_inspect` 自动复用同一结果。核心回归 `ai_agent_audit_reflects_autonomous_side_effects_gates_and_listed_targets` 覆盖上述四类场景及 `depends_on_files`。

## 015　`code.script` / `bp.transform` 原生多输出引脚（`customOutputs`）

**状态**　已采纳

此前 `code.script`（及 `.bp` 语法糖 `bp.transform`）仅提供单个 `result`/`json`/`text` 输出，复杂蓝图被迫在每个变换节点后挂大量 `bp.jsonGet` 节点拆字段，导致画布节点膨胀，与「四边界法则」禁止微操蜘蛛网的理念相冲突。

在 `NodeInstance` 上新增与 `custom` 对称的 `customOutputs: PortSpec[]`，并在 `NodeSpec` 上新增 `dynamicOutputs: bool`（内置 `code.script` 启用）。`ports::resolve_ports` 与图编译器按强类型校验这些命名输出引脚（禁止声明为 `Exec`、禁止在未启用 `dynamicOutputs` 的节点上使用），执行器从返回的 JSON 对象中按引脚 ID 提取对应字段输出；`.bp` 编译器支持 4 参 `bp.transform("名", { ...inputs }, { outputs: { a: "Text", n: "Number" } }, ({ ... }) => ({ a, n }))`（可直接配合 `const { a, n } = bp.transform(...)` 解构）及 `bp.script` 的 `outputs`/`customOutputs` 声明，反编译器无损往返。

**影响与验证**　影响 `bp-core`、CLI/MCP、桌面端与前端属性视图；未声明 `customOutputs` 的既有蓝图 100% 兼容。回归测试位于 `crates/bp-core/tests/transform_outputs.rs`。

## 016　抽取共享宿主运行时 `bp-core::host_runtime`

**状态**　已采纳

此前桌面宿主（`src-tauri`）与本地浏览器调试桥（`crates/bp-cli/src/serve.rs`）各自重复维护运行并发计数、`PendingPauses` 并发暂停路由、触发器监听计数/空闲唤醒与运行结束状态格式化，导致同类缺陷反复在双端漂移。

在 `crates/bp-core/src/host_runtime.rs` 中提供 UI 无关的 `HostRuntime`、`make_pause_handler` 与 `format_run_finish`，统一管理全局并发上限（16）、按 `pause_id` 路由的并发暂停与触发源核查竞争、触发器监听计数/替换/停止/空闲队列排空，以及按标签记录的运行产物白名单。`src-tauri` 与 `bp serve` 均薄封装 `Arc<HostRuntime>`，并在 `serve.rs` 增加 `tauri_bridge_js_rpc_methods_match_serve_rs_100_percent` 防止双宿主 RPC 漂移。

**影响与验证**　影响 `bp-core`、`src-tauri` 与 `bp-cli::serve`。由 `host_runtime::tests`、`tauri_bridge_js_rpc_methods_match_serve_rs_100_percent` 与 `scripts/verify-ui-bridge.cjs` 覆盖。

## 017　跨目录运行产物的单标签白盒预览授权与写盘 Trace 追踪

**状态**　已采纳，补充 013 和 016

ADR 013 允许蓝图通过显式路径跨目录读写文件后，此前 `bpmedia://` 与 `/api/media` 仅放行蓝图目录、手动导入文件与临时产物目录，导致合法写入目录外的图片无法在白盒画布预览；同时目录外写入在白盒 Trace 中缺少显式目录外标识。

在 `WorkspaceAccess` 新增 `runtime_output_files`，由共享 `HostRuntime::record_event_outputs` 在节点产出事件中自动记录当前标签本次运行实际产出的规范化文件路径（单标签上限 512 条，关闭标签时清理）。桌面 `media.rs` 与 `bp serve` 共用该白名单：既允许白盒界面安全预览本次运行产出的跨目录文件，又严格拒绝同一外部目录中未产出的其他本机文件。同时 `NodeContext::write_workspace_bytes` 在写出蓝图目录外时于 Trace 标明 `写入目录外文件` 与 `outsideBlueprintDir: true`，扩展面板显式声明独立子进程非 OS 沙箱的信任模型。

**影响与验证**　由 `security` 与 `host_runtime` 单元测试覆盖跨目录产物放行与同目录未产出文件拦截。

## 018　前端严格 TypeScript 迁移、子图折叠语义收归 Rust 与核心模块拆分

**状态**　已采纳，补充 001 和 007

此前前端 `renderer/src/*.js` 无静态类型校验，且在 `subgraphs.js` 中重复实现了子图折叠边界连线重写、递归环检测与 16 层嵌套深度校验（与 Rust `subgraphs.rs` 存在语义漂移风险）；此外 `bp-core` 内的 `lib.rs`、`engine.rs`、`ext_plugin.rs` 单文件超过 2,400–3,700 行，且 Node SDK 残留未使用的 `ports.js`、Python SDK 缺少 `plugin.triggerReview` / `plugin.reviewClose` 触发源核查支持。

本次变更分三项落地：
1. **子图语义收归 Rust**：`crates/bp-core/src/subgraphs.rs` 新增 `blocked_call_targets`（统一计算递归环与 16 层深度上限），经 `EditorPorts.blockedSubgraphTargets` 暴露；`crates/bp-core/src/editor.rs` 新增 `EditorGraph::collapse_subgraph` 与双端 RPC `collapse-subgraph`（`src-tauri` 与 `bp serve` 复用，`tauri/bridge.js` 暴露 `collapseSubgraph`）。前端 `renderer/src/subgraphs.ts` 删除所有图论环检与折叠连线重写逻辑，仅保留薄视图与本地创建辅助。
2. **前端全量迁移至严格 TypeScript**：新增根 `tsconfig.json`（`strict: true`、`noEmit: true`）与 `npm run typecheck`；`renderer/src/` 下全部模块迁移为 `.ts`（共享契约位于 `types.ts` 与 `store-types.ts`，同时将大文件按职责拆出 `canvas-rename.ts`、`inspector-library.ts`、`trace-render.ts`、`review-bar.ts`，所有文件严格满足 ≤ 900 行上限）；`scripts/check-architecture.cjs` 在构建前执行 `tsc --noEmit`，`scripts/verify-ui-bridge.cjs` 使用 `esbuild` 动态转译导入 `.ts` 模块以保持 Node 22 CI 兼容。
3. **核心拆分与 SDK 对齐**：`bp-core` 拆分为 `lib.rs` + `lib_tests.rs`、`ext_plugin/{mod,manifest,host_rpc}.rs`、`engine/{mod,types,trace,context,preflight}.rs`（公共 API 100% 不变）；删除死文件 `plugin-sdk/node/ports.js`；Python SDK 新增 `TriggerContext.on_review`、`plugin.triggerReview` 与 `plugin.reviewClose` 取消联动。

**影响与验证**　影响 `bp-core`、`bp-cli`、`src-tauri`、`tauri/bridge.js`、`renderer/src/*.ts` 及构建/验收脚本。由 `tsc --noEmit`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo test --workspace`（含 `bp-studio` editor 折叠测试、`trigger_review_roundtrip_through_python_sdk`、`tauri_bridge_js_rpc_methods_match_serve_rs_100_percent`）、`npm run architecture:check` 及真实浏览器实测覆盖。

## 019　主程序与业务资源独立构建和测试

**状态**　已采纳，细化决策 002 的交付与验证方式。

主程序曾在构建检查和 Rust 测试中直接加载行业插件，插件测试也要从主程序源码读取 SDK。要求两个仓库放在相邻目录会让单独检出的代码无法验证。现由 BP Studio 维护宿主、SDK 和小型协议测试插件，由 [BPStudio-RES](https://github.com/jianyuzhao148/BPStudio-RES) 维护业务插件、共享 Web 源码、示例蓝图和实际插件测试。两个仓库各自安装依赖，资源仓库的集成检查通过已安装的 `bp` CLI 加载插件。宿主 API、权限、蓝图格式和执行语义保持不变。

**迁移与验证**　主仓库运行 `npm run architecture:check`，使用测试插件覆盖双向 RPC、触发核查、能力预检和预览隔离。已知插件 ID 的回归清单随宿主测试维护。原先指向示例目录的本地脚本需改用资源仓库里的 `blueprints/` 和 `plugins/`。在资源仓库运行 `npm run check`，验证插件构建、独立加载和蓝图诊断。需要桌面计算的流程仍要在目标桌面环境验证。

## 新记录模板

- 编号、标题、状态及相关变更
- 要解决的问题、备选方案与取舍
- 归属层、依赖方向、权限及受影响的入口
- 兼容性、迁移或回退办法
- 自动化测试、人工验收和剩余风险
