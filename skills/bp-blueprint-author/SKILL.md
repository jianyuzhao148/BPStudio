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

在动手编写前，先获取精简 `bp.d.ts`（约 4KB，包含标准库与已加载外部插件的完整 TypeScript 签名）；如需查看特定节点的详细配置 Schema 与 `executionRequirements`，再按节点 ID 查 JSON：

```sh
# MCP：bp_catalog({}) 默认返回精简 bp.d.ts；bp_catalog({ nodes: ["ai.agent", "flow.pause"] }) 返回详细 JSON
# CLI：
bp catalog --dts
bp catalog --node ai.agent,flow.pause,flow.foreach,file.ops,file.archive,csv.read --json
```

规则：
- 优先使用 **TypeScript-first `.bp` v2**（`import { agent, fs, flow, pause, exec, archive, table, ... } from "bp"`、`import sub from "./sub.bp"`、`import { fn } from "bp/plugins/<id>"`、`export default function main(...)`、`function sub(...)`）；也 100% 兼容既有 `workflow(...)`/`subgraph(...)`/`bp.*` 语法；
- 只使用 `catalog` 中真实存在的导出方法、`typeId`、引脚名与配置字段；
- **每个节点必须命名清晰的业务意图标题**（如 `"视觉质检"`、`"筛选低分图"`），以便 Audit-First 画布第一眼呈现业务语义而非技术类型名。

## 2. 颗粒度控制：「四边界法则」（严禁蜘蛛网，严禁黑盒逃生舱）

**一条硬性标尺**：一个操作必须成为独立蓝图节点，**当且仅当**它触碰以下四条边界之一：

1. **副作用边界（🔴）**：写/删/同步文件、执行本地命令（`system.exec`）、Git 拉取、HTTP 外部调用、Python 进程。
2. **成本与随机边界（🟡）**：`ai.agent` 推理及外部 GPU/生图扩展（如安装 ComfyUI 插件后的 `comfy.workflow`）等耗时、耗 Token/GPU 或非确定性环节（便于单独 Pin 锁定缓存与失败重跑）。
3. **检视与介入边界（🟣）**：`flow.pause` 人工核查闸门、触发器入口、需要肉眼审阅图片/表格/Diff 的中间产物节点。
4. **宏观控制边界（🟢）**：`flow.parallel` 并发、`flow.foreach` / `flow.for-range` 批量容错循环、`flow.retry` 重试、关键业务分支 `flow.if`。

**配套约束（防止两种极端退化）**：
- **本地命令与 `cmd` 参数数组**：`exec`（`system.exec`）优先使用 `cmd: ["git", "status"]` 参数数组。长任务应显式设置整数 `timeoutMs`（如 `7200000` 表示两小时，默认 30 秒，最短 500 毫秒）。超时或取消时引擎会终止本次命令所在的 Windows 作业或 Unix 进程组。已写入的文件不会回滚，重试前先核对产物。
- **托管 Agent 优先（禁止 `exec` 套壳 Agent CLI）**：需要调用 Codex / Antigravity (`agy`) / Claude 等代理时，直接使用 `agent<T>("步骤名", { backend, cwd, access, authMode, timeoutMs, prompt })`（支持 `access: "read" | "write" | "full-auto"`、泛型类型自动生成 JSON Schema 与 `agent<Image>` 原生生图）。通过 `exec` 套壳调用 Agent CLI 会触发 `exec-wraps-agent-cli` 告警并丢失成本计费、Pin 缓存与结构化轨迹。
- **通用原语覆盖高频 I/O**：文件存在/建目录/复制/移动/删除用 `fs.exists` / `fs.mkdir` / `fs.copy` / `fs.move` / `fs.remove`（`file.ops`），压缩/解压用 `archive.zip` / `archive.unzip`（`file.archive`），CSV 读写用 `table.readCsv` / `table.writeCsv`（`csv.read` / `csv.write`），均可自动纳入白盒路径追踪。
- **禁止微操蜘蛛网**：不触碰四边界的纯内存数据加工（数组过滤、字段重排、统计聚合、字符串格式化、JSON 清洗），在 `.bp` v2 中直接写标准 TypeScript 表达式与纯辅助函数（编译器自动折叠为物理无 I/O 的沙箱 `code.script`，单块建议 ≤ 80 行，超过触发 `script-long-transform`），**禁止拆成一串 `data.add` / `text.split` / `text.join` / `json.get` 琐碎连线**。旧式 `bp.transform` 亦支持声明命名多输出引脚 `{ outputs: { outDir: "Text", count: "Number" } }`。
- **禁止黑盒逃生舱**：**严禁把“扫描目录 + 调 API/模型 + 写磁盘 + 跑命令”多阶段副作用塞进单个大段 Python 脚本或复杂 Shell 串接**（静态诊断会对复杂 Shell 串接发出 `exec-blackbox-shell`、对内联或长/多副作用脚本发出 `exec-blackbox-script`、对 >60 行或混合多项副作用的 Python 节点发出 `script-blackbox-granularity` 告警，并在 `audit` 中标为 `unknown`）。仅在确实需要外部专用库（如 PIL/ffmpeg/compiler）时，将其收口为单职责加工节点。
- **合理整图规模**：一张主蓝图或子蓝图通常收敛在 **6–15 个高语义阶段节点**；超过时使用顶层 `function sub(...)`（自动编译为可折叠子蓝图）或 `import sub from "./sub.bp"` 按阶段封装。

## 3. 核心编排范式（`.bp`）

- **声明式语法与无损编辑**：
  - 推荐使用 **TypeScript-first `.bp` v2**：`import { agent, fs, flow, pause, exec, archive, table, ... } from "bp"`、`import child from "./child.bp"`、`type` / `interface`、`agent<T>(...)` 泛型 Schema / `<Image>` 契约、顶层 `function`（含副作用自动成为可折叠子蓝图，纯函数自动成为纯计算辅助）、`export default function main(arg = default)`、相邻纯 TS 自动折叠、`for (const x of list)`、`flow.map` 有序结果收集、`const [a, b, ...] = flow.parallel(...)`（支持 2–16 路并发返回）、`flow.retry` 返回值与跨分支 `let`；同时 100% 兼容既有 `workflow(...)`、`subgraph(...)`、`bp.*` 语法；
  - 触发器支持 `flow.onGit` / `flow.onCron` / `flow.onTrigger`（或 `bp.onGit` / `bp.onCron` / `bp.onTrigger`），配置 `concurrencyMode`（`"queue"` / `"parallel"` / `"keyed"` / `"skip"`）与 `maxConcurrency`（1–16），同一蓝图内的不同触发器互不阻塞；异步回调/审批类多任务场景建议按 `.bps/tasks/<taskId>.json` 持久化任务上下文与 `ai.agent.context`（`file.write-json` 自动创建父目录），在回调按钮或 `.bps/tasks/by-msg/<messageId>.json` 中绑定 `taskId`，避免多实例覆盖单一全局状态文件；
  - 修改既有 `.bp` 时，先用 `bp_inspect` / `bp inspect <file>` 了解节点 ID、风险分布与子图结构，保留原有稳定节点 `id`、`breakpoint: true` 以及文件末尾的 `// @bp-meta {...}`，不要误删人类在画布里设置的注释框、引脚别名或锁定标记。
  - 用 `bp inspect <file> --json` 或 `bp_inspect` 审阅时，读取每个节点的 `auditTiers` 全部类别，沿 `auditSources` 的 `subgraphId`、`nodeId` 定位来源。`auditTier` 仅表示首要类别。`auditSummary` 按主图节点分项计数，同一调用可同时涉及多类风险，各类数量相加可能超过主图节点数。看板仅展示每类前 32 条来源，完整来源以检视结果为准。遇到 `unknown` 时核查缺失定义、插件声明或循环引用，不能据此认定执行安全。
  - 通过 `bp catalog --json` 或 `bp_catalog` 检查节点的 `executionRequirements`。缺少必需服务时应选择已配置该服务的宿主，或在测试中提供有效的 Pin 输出。只有声明 `skipInDemo: true` 的需求才在演示模式豁免。可选预览不要求编辑器在线。`web:<插件 ID>` 表示该插件的计算模块，默认 CLI、MCP 与浏览器调试桥不提供该服务。静态诊断通过不能证明执行宿主具备该服务。
- **循环跨轮状态优先用循环原生 `state`（避免全局变量传送门）**：
  - 在 `bp.forEach` / `bp.forRange` 中通过 `initialState` 传入初值，循环体内读取 `state` 参数并调用 `bp.setLoopState("更新状态", nextValue)`（对应 `flow.loop-state`），循环结束后从 `loop.finalState` 读取最终状态；
  - 多轮循环对话记忆同理直接走 `initialState: {}` → `ai.agent.context` → `bp.setLoopState`，尽量避免引入跨图隐形的全局 `data.variable.get/set`。仅当确实需要跨运行持久化记忆时，显式接入 `file.write-json`（配合 `file.json` 的 `allowMissing: true`）。
- **AI 能力与输出契约**：
  - 使用 Codex CLI、Gemini（Antigravity CLI 或 Gemini API）原生生图时选 `outputFormat: "image"`，至少需要一张生成图片，失败接 `failed`，不自动重试。CLI 可用 `--provider-auth codex=codex-cli` 或 `--provider-auth gemini=antigravity-cli`，这两种模式可留空模型。Gemini API 需支持图片输出的模型，如 `gemini-3.1-flash-image`。参考图接 `images`，首张输出为 `generatedImage`，全部图片为 `generatedImages`。生图可选时保持文本或 JSON 契约，用 `hasGeneratedImage` 分支。模型回复中的路径不作为图片，`resultImage` 仍专供指定蓝图返回。Pin 引用临时文件，要持久保存请单独接 `bp.saveImage`。见 [Codex 示例](../../fixtures/agent-images.bp) 和 [Gemini 示例](../../fixtures/agent-images-gemini.bp)。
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

# 3. 无头运行、子蓝图单测与零成本 Mock 回归验证（MCP: bp_run / bp_test）
#    --fn 可直接单元测试任意子蓝图；--pin 可钉死昂贵的 AI/GPU/外部调用节点；--pause-policy approve|reject 可分别覆盖人工核查双分支；--trace 输出节点级轨迹
bp run <蓝图.bp> --fn checkImage --input image='{"kind":"image","path":"a.png"}' --pin ai_eval='{"pass":true,"score":92}' --trace --json
bp run <蓝图.bp> --pin ai_check='{"response":"ok","json":{"pass":true}}' --pause-policy approve --trace --json
bp run <蓝图.bp> --from downstream_node --pin upstream_node='{"value":42}' --trace --json

# 4. 多分支声明式测试套件（MCP: bp_test）
bp test <suite.bp-test.json> --no-default-plugins --json
```


MCP 的 `bp_diagnose` 默认开启 `strict: true`（如需放宽可显式传 `strict: false`）；CLI 的 `bp diagnose` 默认非严格，需显式加 `--strict`。`bp_layout` 接受文件并默认写回，预览时传 `write: false`。`bp run` / `bp_run` 另支持 `--entry`（指定触发器/入口）、`--demo`（演示模式）、`--pause-answer`（回答 `ask_user`）与 `--provider-auth <id>=<mode>`；`bp watch` 支持 `--state-file`、`--max-concurrency`（默认 16）、`--demo`、`--provider-auth`、`--plugin-dir` 与 `--no-default-plugins`。`bp_test` 接收套件对象（支持 `file` 或内联 `source`），CLI 从套件文件读取同一格式。可参考 [示例套件](../../fixtures/asset-release-demo.bp-test.json) 和 [CLI / MCP 参数](../../docs/AI_AUTHORING.md#无头执行与回归测试)。使用 `--no-default-plugins` 时，仍可按需通过 `--plugin-dir` 提供测试所依赖的扩展。

用 `bp serve` 验证浏览器画布时，`--ephemeral` 和 `--user-data` 二选一。临时会话使用 `--ephemeral`，需要保留会话数据时使用 `--user-data`。

若 `diagnose` 的 `ok` 为 `false`，根据 `issues` 中的 `nodeId` / `subgraphId` / `code` / `message` 闭环修正直至零报错、零未决告警。

## 可选的进化实验

用户只给需求时，在「运行 → 蓝图进化」或用 `bp evolve auto [已有蓝图.bp] --goal "一句需求" [--agent-provider ID] [--agent ID] [--out 新目录] [--assessment auto|exact|visual|interactive] [--host-trials] [--json]`。省略文件从空图开始。自动模式会告知并启用完整研究员，能改动本机文件、运行命令、联网和消耗额度。工作版默认独立进程纯计算，`--host-trials` 允许在本机重复执行模型、插件和文件操作。无需外部驱动程序、Skill、预制研究员或用例。默认由研究员选择验收方式。研究员拿不准验收依据时可在定标准前联网查证。检查 `report.json` 中的 `research`，区分搜索完成、尝试访问来源和独立核验原文。涉及审美可强制 `--assessment visual`，需要实际试玩则用 `--assessment interactive`。返回自包含 HTML、SVG 或真实图像。交互任务交付离线 HTML，按 960×600 设计。需要本机 Chromium 系浏览器及可接收截图的模型。质量任务核对 `review-plan.json`、逐步截图、两次评审的逐项证据、分歧、换题结果与源码摘要。研究员设计接口、固定值与用例并迭代。冻结后重跑，质量复测未过时保留两轮记录并继续修订，达标后再换未用输入首跑。用 `report.json` 核对 `verified`、摘要和新题实际输出。精确模式用 `bp test transfer.bp-test.json` 在会话目录复核。退出码 0 表示换题通过，2 表示有报告但未验证通过，1 表示启动错误。高级任务与版本沿用下列入口。

编辑器的研究员和自改版本以普通蓝图权限运行。CLI 在登记和执行可信研究员时为每次命令加 `--full-researcher`，例如 `bp evolve explore seed.bp --researcher r0 --full-researcher`。按本机配置选择模型、插件、MCP、文件、命令和蓝图调度。支持工具调用的 HTTP 模型与 Codex CLI 可直接用 `rsi_catalog` 查节点、用 `rsi_probe` 试跑原生源码。只做诊断时传 `checkOnly: true`，默认会真实执行。完整研究员可读取本地评测文件和凭据、联网、改动文件并产生费用。工作版仍按原授权评测。省略该参数沿用受限模式，`cycle` 的 `--research-files` 仅适用于受限模式。

用户要求在授权范围内运行真实工作流时，先完成 catalog、严格诊断和排版，核对原蓝图、固定依赖、评测脚本和预算。按仓库 `docs/EVOLUTION.md` 的本机授权约定执行 `bp evolve cycle worker.bp --grant grant.json --task local-1 --agent-provider custom`。根据授权范围区分整图改写（`"editScope":"blueprint"`）与单个文本节点追加。整图模式需要审阅宿主操作的动态参数和图像流向。已有图像输入的工作 Agent 可沿用同一作用域和节点 ID。新增看图 Agent 复用原图时，种子须已有看图 Agent，且 `file.image` 的绝对路径和摘要须在 `dependencies` 中。宿主负责执行与评测，人工审批保持原策略。用户要求自主实验时，不能提供人工候选替代研究员提案。用 `bp evolve tree worker.bp --task local-1 --json` 查看，使用 `bp evolve pause worker.bp cycle --task local-1` 在边界暂停，原命令可续跑。

授权连续进化中，`rounds` 供研究员探索，`repeats` 包含初测和对归档源码的独立复测。系统将上代公开训练观测放入 `context.previous`，双方都从 `context.source` 指向的已验证版本出发。核对 `replayOf`、实际运行编号和训练及留出两组的稳定通过项。保留原有授权、评分和人工终审条件。

同一蓝图跨授权继承时，在新任务的授权文件中设置 `startFrom.task` 与 `startFrom.workerSha256`。原种子及其摘要保持不变。核实来源已结束、最佳源码与摘要相符，研究员另按归档摘要固定。以新基线的实测成绩为准。

通过 `retainResearch:true` 可在授权竞赛中保留复测稳定的研究起点。提交修改时以 `context.source`、`context.evidence` 和当前附件为准。`context.target` 为 `research` 时，正式对照仍由 `context.comparison` 指定。交付使用 `bestFile`，研究起点单独见 `researchFile`。跨任务可在 `startFrom` 追加 `researchSha256`，会在当前预算中重新实跑。整图模式下，新增外部命令需单独配置 `trialExec` 并核实隔离启动器及依赖，执行目录使用本轮 `outputs` 或其子目录。

研究起点须保住正式对照的训练通过总数和全部必需项。通过数与新增通过数均相同时沿用已有起点。真实竞赛中自改研究员时，`context.source` 仍是自身源码，工作起点见 `context.feedback.workerSource`，训练未通过项和公开反馈见 `context.failed` 和 `context.evidence`。追读结果中带 `unavailable` 的条目没有授权数据，请核对本次清单里的完整 ID。其他条目仍可用。

整图候选若改接 `system.exec` 的命令、参数或工作目录来源，也要使用已授权的 `trialExec`。保留种子 Python 节点的代码来源。试验新脚本可通过已授权的解释器和隔离启动器执行。

`bp evolve cycle` 的整图授权若含 `trialAssets`，工作蓝图可以用 `bp.agent` 的 `agentId:"inline"`、`provider:"codex"`、授权中的 `model` 和 `outputFormat:"image"` 生成或编辑图片。参考图使用 `images` 传递已固定的原图或本次 `outputs/` 内的图片。将 `generatedImage` 接到 `bp.saveImage`，也可将 `saved` 交给下一个看图节点。新素材须实际参与产物构建和复测，输入文件与旧结果分开保留。服务、程序路径和授权示例见 `docs/EVOLUTION.md`。

`cycle` 授权中的 `width` 控制每轮工作提案数，`mutations` 控制每代自改提案数。两者默认为 1。每代预留 `(1 + mutations) × (rounds × width + repeats - 1)` 次实跑。隔离进化中的 HTTP 429 和 5xx 可在剩余额度和时限内重试，重试也计入模型请求数。

新授权可选 `repeatBaseline:true`，用 `repeats` 次基线实测的逐项交集对照候选，计入 `maxRuns`。可选 `skipRepeatedCandidates:true`，跳过当前探索与已结算代中重复的工作提案。仅移动坐标或修改外层注释不会产生新方案。必要的独立复测照常执行。两项默认关闭。

授权 `cycle` 的 `context.workerMemories` 为 `false` 时，提案不要附带工作节点的 `memories`。失败后先看 `context.feedback` 和 `context.recent` 中的 `error`，按诊断代码、失败节点或执行阶段定位问题。授权可选 `trialJsUsesWorkerTimeout:true`，使试跑中使用默认 5000 毫秒的 JS 脚本沿用 `timeoutMs`，按工作进程时限和取消信号管控循环执行。显式填写 5000 的效果相同，其他超时值按常规规则处理。

已明确授权研究员查看实际产物时，在 `bp evolve cycle` 增加 `--research-files results.json`。按 `docs/EVOLUTION.md` 选定 `outputs/` 内必需的 `attach` 文件、按需读取的 `inspect` 文件和上一代的 `previous` 反馈。仅在返修时产生的报告可列入 `attachIfPresent`，存在时自动发送，路径和内容校验与必需附件一致。JSON 可用 `#/字段`。核对实际模型请求中的图像、评审记录与来源实跑编号。追读计入原有预算。代际暂停后可首次接入，后续续跑保持清单不变。

整图授权中，`trialJson` 可允许新增 JSON 节点并将全部 JSON 节点的读写限定在本次 `outputs/` 的 `.json` 文件。核对已有路径能否使用该目录。`acceptLongTransformWarning` 可单独允许只有长计算脚本警告的候选进入实测，诊断留在 `diagnostics.json`。两项默认关闭，研究员调用与工作流使用授权中的 `timeoutMs`。

用户要求比较、保留和迭代纯计算蓝图时，先完成上述编写、严格诊断和排版。使用 CLI 的 `bp evolve init seed.bp --suite suite.bp-test.json [--goal 目标] [--budget N] [--timeout-ms N]` 固定基线。每个用例需有名称和非空 `expect.outputs` 或 `expect.outputsContain`。用 `bp evolve submit seed.bp candidate.bp [--role worker|researcher] [--parent 版本] [--note 说明]` 交付候选。研究员是独立的 `context: JSON → proposals: JSON` 蓝图，登记后用 `bp evolve step seed.bp --researcher r0 [--parent w0]` 运行一轮。用 `bp evolve tree seed.bp` 检查逐例证据与全局最佳，再用 `bp evolve source seed.bp w1` 读回指定版本。所有操作支持 `--task ID` 和 `--json`。请勿直接改归档或用评测答案替代算法。第一阶段不运行 Agent、插件、外部蓝图和文件操作。详见[蓝图进化](../../docs/EVOLUTION.md)。

第二阶段支持显式授权的无工具文本 `ai.agent`。保持节点和子图调用 ID 稳定。仅在用户要求真实模型试验时，为 `init`、`submit`、`step` 及下列记忆操作传 `--agent-provider <ID>`。先核对服务、费用和默认模型，`init` 可设 `--max-agent-calls 16` 与 `--timeout-ms 120000`，上限按每个进程计算。使用 `tree --json` 获取节点路径和记忆 ID。`bp evolve suggest seed.bp w0 --node grip --observation "现象"` 只提炼草稿。审阅后用 `bp evolve remember seed.bp w0 --node grip --text "经验全文"` 创建新版本。用 `bp evolve rollback seed.bp w2 --node grip --to m0` 回滚到祖先记忆，或传 `--to empty`。三条命令都需追加服务授权。禁止将回归答案、临时对话或敏感信息写入经验。详见[进化实验与节点记忆](../../docs/EVOLUTION.md)。

第三阶段用 `bp evolve explore seed.bp --researcher r0 [--parent w0] [--rounds 5] [--width 3] [--patience 3] [--max-requests 64]` 自主探索。只在 `context.mode` 为 `explore` 时按 `feedback` 和 `limit` 输出多种假设，每项含非空 `note`，可组合完整 `source` 与按 `agents` 路径映射的 `prompts`、`memories` 全文。系统提示词变化会重置该节点旧记忆。研究员可读取当前工作记忆，实验会自动保存新候选快照。核对 `tree --json` 的 `task.explorations`、`best` 及逐例结果。在另一终端用 `bp evolve pause seed.bp x0` 请求在轮次间暂停，用 `bp evolve resume seed.bp x0` 沿用剩余预算。沿用一致的 `--task ID`。Agent 任务的 `explore`、`resume` 需追加 `--agent-provider <ID>`，`pause` 无需模型授权。

第四阶段用 `bp evolve compete seed.bp --researchers r0,r1 --holdout holdout.json [--parent w0] [--generations 2] [--mutations 1] [--repeats 2] [--rounds 2] [--width 2] [--max-requests 32]` 评测研究员。首次传与训练集输入分离的留出集，后续沿用。可从一位支持自改的研究员开始，或对多个已有版本设 `--mutations 0`。Agent 任务须显式授权同一服务，核对每人每次探索请求上限及独立计算的自改、留出验证费用。

仅 `context.mode` 为 `evolveResearcher` 时，依据 `previous` 和 `limit` 对研究员自己的 `source`、`agents` 提交改进。保留 `context: JSON → proposals: JSON` 接口与工作探索能力。不得触碰评测器或在提案中携带测试答案。用 `bp evolve pause seed.bp c0` 在代末暂停，`bp evolve resume seed.bp c0` 续跑。检查 `tree --json` 中的 `task.competitions`、`task.champion` 和 `task.best`。后续 `step` 与 `explore` 省略 `--researcher` 即使用当选版本。具体协议和预算见[研究员竞赛](../../docs/EVOLUTION.md)。

## 蓝图文件路径

文件、目录和命令 cwd 可由变量或输入传入。绝对路径直接使用，允许跨目录，相对路径以当前 .bp 文件所在目录为准。跨文件调用使用被调用蓝图自己的目录，未保存的草稿或无文件的源码使用进程当前目录。桌面端无需选择工作目录，bp run 和 bp watch 不再使用 --workspace，MCP 和测试套件也不再设置 workspace。迁移旧蓝图时将外部工程路径显式传入，尤其应检查覆盖写入和目录同步目标。仅运行可信蓝图。预览授权、插件能力声明、敏感环境变量过滤和高危操作核查保持独立。
