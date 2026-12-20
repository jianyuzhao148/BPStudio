---
name: bp-blueprint-author
description: 使用原生受限蓝图脚本（*.bp）与 BP Studio MCP / 纯 Rust CLI 闭环（catalog -> 编写 .bp -> diagnose --strict -> layout --write -> run/test 验证）安全创建、修改、审计和测试蓝图。
---

# BP Studio 蓝图编写、修改与验证规范

BP Studio 以**受限声明式蓝图脚本（`*.bp`）**作为桌面端与 CLI 的**唯一原生蓝图文件格式**。加载时静态编译为确定性执行图，画布保存时通过文件末尾的单行 `// @bp-meta {...}` 无损持久化坐标、注释框、断点、引脚重命名、锁定状态、扩展依赖与插件别名映射（未安装对应插件时仍可降级打开为缺失插件占位节点）。

## 0. 工具调用优先级（MCP 优先，独立 `bp` CLI 次之）

- **优先使用 BP Studio MCP 工具**（若宿主已挂载 `bp mcp`）：直接调用 `bp_catalog`、`bp_diagnose`、`bp_inspect`、`bp_layout`、`bp_run`、`bp_test`、`bp_verify_plugin`，无需依赖 `cargo` 或 `npm`，跨任意项目目录可用；
- **命令行方式**：直接调用全局安装的独立纯 Rust 二进制 **`bp`**（在 BP Studio 源码仓库内可运行 `npm run cli:install` 一键编译安装，或在开发态用 `npm run cli -- <子命令>` 兜底）；
- 加载目录时默认应用桌面插件信任策略。CLI 可用 `--plugin-dir <目录>` 追加目录，或用 `--no-default-plugins` 关闭默认扫描。MCP 对应 `pluginDirs` 和 `includeDefaultPlugins`。仅追加可信插件目录。

## 1. 先查契约，严禁凭记忆猜节点与引脚 ID

在动手编写前，查询准确节点契约、风险分级（`audit`）与脚本别名（`scriptAlias`）：

```sh
# MCP：bp_catalog({}) 或 bp_catalog({ nodes: ["ai.agent", "flow.pause", "flow.foreach", "code.script"] })
# CLI：
bp catalog
bp catalog --node ai.agent,flow.pause,flow.foreach,code.script --json
```

规则：
- 只使用 `catalog` 中真实存在的 `typeId`、脚本别名 `bp.<alias>`（外部扩展或无别名动作节点用 `bp.node("<typeId>", "业务意图名", { ... })`，纯数据节点用 `bp.pure("<typeId>", "业务意图名", { ... })`）、输入/输出 `pinId` 与 `config` 字段名；
- **每个节点必须命名清晰的业务意图标题**（如 `"视觉质检"`、`"筛选低分图"`），以便 Audit-First 画布第一眼呈现业务语义而非技术类型名。

## 2. 颗粒度控制：「四边界法则」（严禁蜘蛛网，严禁黑盒逃生舱）

**一条硬性标尺**：一个操作必须成为独立蓝图节点，**当且仅当**它触碰以下四条边界之一：

1. **副作用边界（🔴）**：写/删/同步文件、执行本地命令（`system.exec`）、Git 拉取、HTTP 外部调用、Python 进程。
2. **成本与随机边界（🟡）**：`ai.agent` 推理及外部 GPU/生图扩展（如安装 ComfyUI 插件后的 `comfy.workflow`）等耗时、耗 Token/GPU 或非确定性环节（便于单独 Pin 锁定缓存与失败重跑）。
3. **检视与介入边界（🟣）**：`flow.pause` 人工核查闸门、触发器入口、需要肉眼审阅图片/表格/Diff 的中间产物节点。
4. **宏观控制边界（🟢）**：`flow.parallel` 并发、`flow.foreach` / `flow.for-range` 批量容错循环、`flow.retry` 重试、关键业务分支 `flow.if`。

**配套约束（防止两种极端退化）**：
- **本地命令超时**：长任务应给 `bp.exec`（`system.exec`）显式设置整数毫秒数，例如 `timeoutMs: 7200000` 表示两小时。默认 30 秒，最短 500 毫秒。超时或取消时引擎会终止本次命令所在的 Windows 作业或 Unix 进程组。已写入的文件不会回滚，重试前先核对产物。
- **禁止微操蜘蛛网**：不触碰四边界的纯内存数据加工（数组过滤、字段重排、统计聚合、字符串格式化、JSON 清洗），**禁止拆成一串 `data.add` / `text.split` / `text.join` / `json.get` 琐碎连线**；统一收口为一个物理无 I/O 的 JS 沙箱纯变换节点 `bp.transform("业务名", { ...inputs }, ({ ... }) => { ... })`（编译为 `code.script` JS 模式，单块建议 ≤ 80 行，超过 80 行会触发 `script-long-transform` 告警）。需要把多个字段分别连给下游节点时，**优先声明命名多输出引脚**并直接解构：`const { outDir, count } = bp.transform("准备计划", { ...inputs }, { outputs: { outDir: "Text", count: "Number" } }, ({ ... }) => ({ outDir, count }))`，彻底避免在 `bp.transform` 后挂一排 `bp.jsonGet`。
- **禁止黑盒逃生舱**：**严禁把“扫描目录 + 调 API/模型 + 写磁盘 + 跑命令”多阶段副作用塞进单个大段 Python 脚本或 `system.exec`**（静态诊断会对 >60 行或混合多项副作用的 Python 脚本触发 `script-blackbox-granularity` 告警）。仅在确实需要外部 Python 计算库（如 PIL/pandas）时，将其收口为单职责加工节点。
- **合理整图规模**：一张主蓝图或子蓝图通常收敛在 **6–15 个高语义阶段节点**；超过时使用 `subgraph(...)` 按阶段折叠封装。

## 3. 核心编排范式（`.bp`）

- **声明式语法与无损编辑**：
  - 使用 `export default workflow("蓝图名", (bp) => { ... })`、`subgraph(...)`、`bp.*` 别名、`bp.node(...)`/`bp.pure(...)`、`bp.transform(...)` 箭头函数、`bp.forEach` / `bp.forRange`、`bp.parallel`、`bp.retry`、`if / else`（或带元数据的 `bp.branch`）、`try / catch`（支持块内多个带 `failed` 出口的节点，自动经 `flow.catch` 汇合实际失败错误到 `err`）、模板字符串插值与 `bp.onGit` / `bp.onCron` / `bp.onTrigger("<typeId>", ...)` 多入口触发器；触发器支持配置 `concurrencyMode`（`"queue"` / `"parallel"` / `"keyed"` / `"skip"`）与 `maxConcurrency`（1–16），同一蓝图内的不同触发器互不阻塞；异步回调/审批类多任务场景建议按 `.bps/tasks/<taskId>.json` 持久化任务上下文与 `ai.agent.context`（`file.write-json` 自动创建父目录），在回调按钮或 `.bps/tasks/by-msg/<messageId>.json` 中绑定 `taskId`，避免多实例覆盖单一全局状态文件；
  - 修改既有 `.bp` 时，先用 `bp_inspect` / `bp inspect <file>` 了解节点 ID、风险分布与子图结构，保留原有稳定节点 `id`、`breakpoint: true` 以及文件末尾的 `// @bp-meta {...}`，不要误删人类在画布里设置的注释框、引脚别名或锁定标记。
  - 用 `bp inspect <file> --json` 或 `bp_inspect` 审阅时，读取每个节点的 `auditTiers` 全部类别，沿 `auditSources` 的 `subgraphId`、`nodeId` 定位来源。`auditTier` 仅表示首要类别。`auditSummary` 按主图节点分项计数，同一调用可同时涉及多类风险，各类数量相加可能超过主图节点数。看板仅展示每类前 32 条来源，完整来源以检视结果为准。遇到 `unknown` 时核查缺失定义、插件声明或循环引用，不能据此认定执行安全。
  - 通过 `bp catalog --json` 或 `bp_catalog` 检查节点的 `executionRequirements`。缺少必需服务时应选择已配置该服务的宿主，或在测试中提供有效的 Pin 输出。只有声明 `skipInDemo: true` 的需求才在演示模式豁免。可选预览不要求编辑器在线。`web:<插件 ID>` 表示该插件的计算模块，默认 CLI、MCP 与浏览器调试桥不提供该服务。静态诊断通过不能证明执行宿主具备该服务。
- **循环跨轮状态优先用循环原生 `state`（避免全局变量传送门）**：
  - 在 `bp.forEach` / `bp.forRange` 中通过 `initialState` 传入初值，循环体内读取 `state` 参数并调用 `bp.setLoopState("更新状态", nextValue)`（对应 `flow.loop-state`），循环结束后从 `loop.finalState` 读取最终状态；
  - 多轮循环对话记忆同理直接走 `initialState: {}` → `ai.agent.context` → `bp.setLoopState`，尽量避免引入跨图隐形的全局 `data.variable.get/set`。仅当确实需要跨运行持久化记忆时，显式接入 `file.write-json`（配合 `file.json` 的 `allowMissing: true`）。
- **AI 能力与输出契约**：
  - 把 `ai.agent` 用于真正需要模糊判断、多模态审图或复杂推理的环节，不拆碎 Agent 原生推理循环；
  - 仅在下游需要消费固定结构字段时开启 `outputFormat: "json"` 或 `"json-schema"` + `outputSchema` 并用 `try { ... } catch (err) { ... }` 接通 `failed` 兜底分支；自由文本保持默认 `text`（零格式税）。
- **并发容错与人工安全闸门**：
  - 独立多路分支用 `bp.parallel`（`fail-fast` / `settle-all`）；大批量任务用 `bp.forEach(..., { concurrency, continueOnError: true })` 以便在画布一键「仅重跑失败项」；
  - 不可逆落盘、发布或需肉眼审图处插入 `bp.pause(...)` 并用 `if (review.approved) { ... } else { ... }` 显式处理通过与驳回分支。
- **人工在环提问（可选）**：仅对人类交互式蓝图中的 `bp.agent` 设置 `interactionMode: "ask-when-needed"`（允许 Agent 中途暂停并弹出结构化选项/回答框）；无人值守或定时/Git 触发器蓝图保持默认 `"autonomous"`，避免后台任务挂起等待。
- **确定性外部蓝图调用（`bp.callBlueprint` / `flow.call-blueprint`）**：需要以零 Token 成本在控制流（含 `bp.parallel` / `bp.forEach`）中确定性复用其他 `.bp` 时，使用 `bp.callBlueprint("业务名", { path: "../expert/expert.bp", inputs: { ... }, pausePolicy: "inherit" | "approve" | "reject" | "fail", failOnChildFailures: true })`。相对路径按当前蓝图目录解析，目标在其自身目录执行且不继承桌面最近列表。`outputs` 返回目标 `workflow` 的全部输出对象，`status` 便捷透出目标的 `status` 输出（默认 `"completed"`）。`pausePolicy` 仅对目标内显式 `bp.pause` 生效，**绝不绕过**断点、命令/脚本安全确认与交互提问。静态路径由 `bp diagnose` 校验存在性与 `flow.start` 入口，并由 `bp inspect` 跨文件传播风险；动态路径在风险审阅中标注为 `unknown`。
- **蓝图入出参契约与 Agent 动态调蓝图（可选）**：需要被复用调用的外部 `.bp` 可通过 `workflow("名称", { description, inputs: { ... }, outputs: { ... } }, (bp, input) => { ... return { ... } })` 声明强类型入参/出参与描述；需要由 AI 自主按目录发现并调用子蓝图或其他 `.bp` 时，在 `bp.agent` 设置 `blueprintTools: "subgraphs"`（仅当前文档子蓝图）或 `"workspace"`（含外部蓝图，可用 `blueprintToolsDir` 指定搜索目录），默认保持 `"off"`。桌面常驻入口可选 `blueprintTools: "recent"`，每次 Agent 激活重新读取跨目录的最近蓝图。要求目标已保存、有手动入口，建议明确声明 description、inputs 和 outputs。先列出再按本次返回的 path 调用。仅用于可信文件与可信请求方，CLI 无桌面最近列表。
- **显式指定可调度蓝图**　在 `bp.agent` 中设置 `blueprintTools: "listed-review"` 和 `blueprintPaths: ["./build.bp", "D:/ops/publish.bp"]`。路径数组不能为空。相对路径以调用方文件所在目录为准。先诊断清单中的全部文件。路径不可用、脚本损坏、缺少插件或手动入口时，按 `blueprint-path-invalid` 修复。真实运行会在父图启动前检查整份可达清单。每轮推理前重新读取这些文件，去重并固定快照，任一文件失效时先修复引用。工具调用仅允许本轮列出的目标，沿用下方参数和风险核查流程。不会扫描目录或读取最近文件。
- **传递图片**　在 `listed-review` 模式，将上游 Image 接到 Agent 的 `blueprintImage`。目标声明单个 Image 入参，模型调用时省略该参数，由引擎直接绑定。缺图时不执行，核查时不能替换图片路径。目标成功后首个 Image 输出经 `resultImage` 返回，按 `hasResultImage` 分支。若需把图片交给模型分析，使用单独的 `images` 引脚。
- **调用前确认**　桌面 Agent 使用 `blueprintTools: "recent-review"` 仅调度最近列表中的外部蓝图。将 `list_blueprints` 给出的 inputs 和 parameters 按 ID 合并到 `run_blueprint.inputs`，省略未指定的常量。优先声明 workflow inputs。主图中已命名、有输出连线的简单文本、数字、布尔常量也可临时修改。每轮最多提交一次核查，批准前不启动目标，修改不写回文件。需要澄清时开启 `interactionMode: "ask-when-needed"`。可信触发器可声明 review 权限并配置 `triggerReview: true` 以在原会话答复。

## 4. 静态诊断、自动排版与 Mock 自动化验证

运行前用 `bp inspect <蓝图.bp> --json` 或 `bp_inspect` 的 `file` 参数检查 `auditTiers` 与 `auditSources`。逐项核对 `fileTarget` 的目录外写入、覆盖和删除提示。路径接线时目标待定，禁止用配置值替代。同步目录默认 `replace` 会先清空目标，其他模式也要检查 `pruneFrom`。要使用默认文件名时省略未接线的目标字段。显式空串、空白和 `null` 会触发 `file-target-invalid`。接线传入空值时写入失败。用解析后的路径判断是否写出目录，包含未创建目录和 `..` 时也要复核。写入目标不能是现有目录，同步源和目标不能相同，批量改后缀前检查原扩展名和新扩展名是否等价。

`bp.callBlueprint` 的静态风险最多沿外部文件展开 5 层，动态、循环、缺失或超深的调用标记为未知。用已保存的父图做严格诊断，按 `blueprint-path-invalid` 的调用链逐层修复文件、入口、编译或插件问题。根文件计为第 0 层，每个文件内的子图单独限制为 16 层。遇到 `subgraph-depth-exceeded` 时检查最长调用链。静态可达的无效调用会在父图首个节点前停止。子文件不继承最近列表，正常执行时，静态可达的外部 `recent` 和 `recent-review` 会使父图在启动前失败。需要继续调度时可显式使用 `listed-review` 和 `blueprintPaths`。动态调用进入时才预检。

`bp.callBlueprint` 的静态 `inputs` 使用 JSON 对象。`pausePolicy` 省略时默认继承，显式设置只可选 `inherit`、`approve`、`reject` 或 `fail`。遇到 `invalid-blueprint-inputs` 或 `invalid-pause-policy` 时先修复参数，父图自动批准也无法跳过校验。

每次创建或修改 `.bp` 后，交付前必须完成静态体检、自动排版，并尽可能用 Pin Mock 跑通核心分支：

```sh
# 1. 静态诊断（--strict 将告警也视为失败；MCP: bp_diagnose）
bp diagnose <蓝图.bp> --json --strict

# 2. 自动排版主图与全部子蓝图，仅原子更新末尾 // @bp-meta 坐标（MCP: bp_layout）
bp layout <蓝图.bp> --write

# 3. 无头运行与零成本 Mock 回归验证（MCP: bp_run / bp_test）
#    --pin 可钉死昂贵的 AI/GPU/外部调用节点；--pause-policy approve|reject 可分别覆盖人工核查双分支；--trace 输出节点级轨迹
bp run <蓝图.bp> --pin ai_check='{"response":"ok","json":{"pass":true}}' --pause-policy approve --trace --json
bp run <蓝图.bp> --from downstream_node --pin upstream_node='{"value":42}' --trace --json

# 4. 多分支声明式测试套件（MCP: bp_test）
bp test <suite.bp-test.json> --no-default-plugins --json
```


MCP 的 `bp_diagnose` 默认开启 `strict: true`（如需放宽可显式传 `strict: false`）；CLI 的 `bp diagnose` 默认非严格，需显式加 `--strict`。`bp_layout` 接受文件并默认写回，预览时传 `write: false`。`bp run` / `bp_run` 另支持 `--entry`（指定触发器/入口）、`--demo`（演示模式）、`--pause-answer`（回答 `ask_user`）与 `--provider-auth <id>=<mode>`；`bp watch` 支持 `--state-file`、`--max-concurrency`（默认 16）、`--demo`、`--provider-auth`、`--plugin-dir` 与 `--no-default-plugins`。`bp_test` 接收套件对象（支持 `file` 或内联 `source`），CLI 从套件文件读取同一格式。可参考 [示例套件](../../fixtures/asset-release-demo.bp-test.json) 和 [CLI / MCP 参数](../../docs/AI_AUTHORING.md#无头执行与回归测试)。使用 `--no-default-plugins` 时，仍可按需通过 `--plugin-dir` 提供测试所依赖的扩展。

用 `bp serve` 验证浏览器画布时，`--ephemeral` 和 `--user-data` 二选一。临时会话使用 `--ephemeral`，需要保留会话数据时使用 `--user-data`。

若 `diagnose` 的 `ok` 为 `false`，根据 `issues` 中的 `nodeId` / `subgraphId` / `code` / `message` 闭环修正直至零报错、零未决告警。

## 蓝图文件路径

文件、目录和命令 cwd 可由变量或输入传入。绝对路径直接使用，允许跨目录，相对路径以当前 .bp 文件所在目录为准。跨文件调用使用被调用蓝图自己的目录，未保存的草稿或无文件的源码使用进程当前目录。桌面端无需选择工作目录，bp run 和 bp watch 不再使用 --workspace，MCP 和测试套件也不再设置 workspace。迁移旧蓝图时将外部工程路径显式传入，尤其应检查覆盖写入和目录同步目标。仅运行可信蓝图。预览授权、插件能力声明、敏感环境变量过滤和高危操作核查保持独立。
