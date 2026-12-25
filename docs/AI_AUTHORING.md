# BP Studio AI 搭蓝图指南

BP Studio **不建议人工手拉节点搭建蓝图**——日常流程由 AI（Codex、Antigravity、Claude Code 等）按需求编写与修改，人类在 **Audit-First 白盒审阅台** 中一眼审阅副作用与 AI 成本、打断点、锁缓存（Pin Output）、人工核查并可控执行。

为避免 AI 手写数百行分离存储 `nodes[]`/`edges[]` 的底层 JSON 引发**图语法降智**，BP Studio 以**受限声明式蓝图脚本（`*.bp`）作为唯一原生蓝图文件格式**：AI 直接编写清晰可读的 `.bp`，桌面端可打开和保存 `.bp`，CLI 可直接诊断、布局与执行，实现**零降智编写 + 单文件真源 + 图与执行 100% 同构**。

---

## 一、标准工作流：MCP / 纯 Rust `bp` CLI 闭环

### 安装及 MCP 接入

在 BP Studio 源码仓库运行 `npm run cli:install` 可构建并安装独立的 `bp`。Windows 默认安装到 `%LOCALAPPDATA%\BP Studio\bin`，其他平台默认安装到 `~/.local/bin`。安装器打印绝对路径和配置示例。若安装目录尚未加入 `PATH`，可直接调用绝对路径。在源码仓库也可用 `npm run cli -- <子命令>`。

使用支持 `mcpServers` 配置的客户端时，可按下例注册 stdio 服务，并将 `command` 替换为安装路径。

```json
{
  "mcpServers": {
    "bp-studio": {
      "command": "/absolute/path/to/bp",
      "args": ["mcp"]
    }
  }
}
```

| CLI | MCP 工具 | 输入或行为 |
| --- | --- | --- |
| `bp catalog` | `bp_catalog` | 查询节点、引脚、脚本别名和风险级别。CLI 支持 `--dts` 输出精简 TypeScript 声明 `bp.d.ts`（约 4KB）；MCP `bp_catalog({})` 默认返回 `bp.d.ts`，传 `format: "json"` 或指定 `group`/`nodes` 返回完整 JSON Schema。 |
| `bp diagnose` | `bp_diagnose` | CLI 接受文件路径（默认非严格，加 `--strict` 启用）；MCP 接受文件或内联 `source`（默认 `strict: true`，可传 `strict: false` 放宽）。 |
| `bp inspect` | `bp_inspect` | CLI 接受文件路径，MCP 接受文件或内联 `source`。返回风险分布、`whiteboxSummary`（检测黑盒逃生舱与自动折叠纯计算节点）；`--with-script` / `includeScript: true` 同时返回 `formattedScript` 与 TypeScript 版 `formattedScriptTs`。 |
| `bp layout` | `bp_layout` | 接受文件。CLI 用 `--write` 写回，MCP 默认写回，可用 `write: false` 预览。 |
| `bp run` | `bp_run` | CLI 支持 `bp <蓝图.bp>` 简写、`--fn <子蓝图名或ID>` 直接单元测试任意子蓝图，MCP 接受 `file`/`source` 与 `fn`。CLI 通过 `--trace` 附带轨迹，MCP 默认附带。 |
| `bp test` | `bp_test` | CLI 读取测试套件 JSON，MCP 接收套件对象（支持 `file` 或内联 `source`、用例级 `fn` 单测子蓝图、`pluginDirs`、`includeDefaultPlugins` 与 `providerAuth`）。 |
| `bp verify-plugin` | `bp_verify_plugin` | 接受显式插件目录（MCP 传 `dirs` 数组）。可用 `--static` 或 `staticOnly: true` 校验而不启动插件。 |

用 `bp inspect <file> --json` 或 `bp_inspect` 审阅时，读取每个节点的 `auditTiers` 全部类别，沿 `auditSources` 的 `subgraphId`、`nodeId` 定位来源。`auditTier` 仅表示首要类别。`auditSummary` 按主图节点分项计数，同一调用可同时涉及多类风险，各类数量相加可能超过主图节点数。看板仅展示每类前 32 条来源，完整来源以检视结果为准。遇到 `unknown` 时核查缺失定义、插件声明或循环引用，不能据此认定执行安全。

通过 `bp catalog --json` 或 `bp_catalog` 检查节点的 `executionRequirements`。缺少必需服务时应选择已配置该服务的宿主，或在测试中提供有效的 Pin 输出。只有声明 `skipInDemo: true` 的需求才在演示模式豁免。可选预览不要求编辑器在线。`web:<插件 ID>` 表示该插件的计算模块，默认 CLI、MCP 与浏览器调试桥不提供该服务。静态诊断通过不能证明执行宿主具备该服务。

### 编写与核对

1. 先用 `bp catalog --dts`（或 MCP `bp_catalog({})`）获取精简 `bp.d.ts` 类型声明；如需查看特定节点的完整配置字段 Schema，再调用 `bp catalog --node ai.agent,flow.pause --json`。编辑已有蓝图前，用 `bp inspect` 核对当前入口、子图和稳定节点 ID。
2. 优先使用 **TypeScript-first `.bp` v2** 编写或修改 `.bp`（同时 100% 兼容既有 `workflow(...)` / `subgraph(...)` 写法）。保留已有稳定 ID，以及 `// @bp-meta {...}` 中的手工坐标、注释框、引脚标签与锁定标记。
3. 执行 `bp diagnose path/to/blueprint.bp --json --strict`。处理报告中的语法、类型、必填参数与反黑盒问题（含 `exec-wraps-agent-cli`、`exec-blackbox-shell`、`exec-blackbox-script`）。
4. 执行 `bp layout path/to/blueprint.bp --write`。该命令更新主图及各子图的坐标元数据，保留蓝图源代码。
5. 使用无头测试（支持 `bp run --fn <子蓝图>` 单独回归单个子函数）覆盖关键分支，需要检查画布时再启动本地调试桥。

### 运行前核对外部调用和文件目标

使用 `bp inspect path/to/blueprint.bp --json` 或 MCP `bp_inspect` 的 `file` 参数检视已保存的文档。每个主图节点的 `auditTiers` 列出风险类别，`auditSources` 列出来源。静态 `bp.callBlueprint` 从调用方目录寻找文件，逐级切换到子文件目录，最多展开 5 层。调用路径接线、目标缺失、循环或超深时按未知处理。`ai.agent` 除 `cost` 外，开启 `approveForMe` 会计入 `side-effect`，开启 `ask-when-needed` 或 `recent-review`/`listed-review` 会计入 `gate`，其中 `listed-review` 的静态 `blueprintPaths` 也会展开并上浮目标蓝图的嵌套风险与 `fileTarget`。

用已保存的父图执行 `bp diagnose <父图.bp> --strict --json`。静态目标失效、缺少手动入口、脚本编译失败或缺少插件、路径成环和超过 5 层时，按 `blueprint-path-invalid` 消息中的调用链定位文件。子文件内部的诊断保留原错误码，定位到父图的调用节点。每个文件内的子图最多嵌套 16 层，超限报 `subgraph-depth-exceeded`。多个分支可以调用同一个目标。运行会在父图首个节点前检查静态可达调用。接线产生的动态目标要到实际调用时才能检查，此时上游写入可能已完成。

`bp.callBlueprint` 的静态 `inputs` 使用 JSON 对象或内容为对象的 JSON 字符串。传入数组会触发 `invalid-blueprint-inputs`。省略 `pausePolicy` 时沿用父图。显式策略仅接受 `inherit`、`approve`、`reject`、`fail`。空白、`null` 或拼写错误触发 `invalid-pause-policy`，即使父级设置了自动批准也会停止。

内置写文本、JSON、图片、XML、Excel、批量改后缀和同步目录的来源含 `fileTarget`。检查 `operation`、`path`、`outsideBlueprintDir`、`mayOverwrite`、`mayDelete` 和 `description`。连线驱动的目标路径为 `null`，不要将配置里的备用值当成实际去向。同步的默认 `replace` 会先清空目标目录，`merge` 可能覆盖同名文件，`missing-only` 只复制缺失项。后两种模式若设置 `pruneFrom`，仍可能删除冲突文件。脚本、系统命令和插件内部写入需要单独审阅。

需要默认文件名时省略未接线的字段。例如 `bp.writeText("保存", { text: "完成" })` 使用 `compare-report.md`，`bp.writeJson` 省略 `path` 时使用 `output.json`。显式空串、纯空白、`null` 或含空字符的路径会触发 `file-target-invalid`。接线传入空值时写入失败，默认文件保持原样。

`file-target-invalid` 还会报告写入目标指向现有目录、目录同步模式无效、源与目标相同或存在禁止的包含关系、扩展名非法或相同等问题。批量改后缀时 `txt` 和 `.TXT` 视作相同。中间目录尚未创建时，`new/../../result.txt` 仍会标成目录外写入。确认 `outsideBlueprintDir` 和最终路径后再执行。

外部蓝图无法使用父图的桌面最近文件列表。对可解析的静态调用，若子文件中的可达 Agent 要求 `recent` 或 `recent-review`，正常运行会在父图产生副作用前终止。需要子文件继续调度时可显式配置 `listed-review` 和 `blueprintPaths`。动态目标进入时再检查，父图前序步骤可能已经执行。

### 无头执行与回归测试

```sh
bp diagnose fixtures/asset-release-demo.bp --strict --json
bp inspect fixtures/asset-release-demo.bp --json
bp test fixtures/asset-release-demo.bp-test.json --no-default-plugins --json
```

[示例套件](../fixtures/asset-release-demo.bp-test.json) 用 `pins` 预设 AI 输出，覆盖通过、驳回、无核查策略时阻断、以及从中间节点重跑。CLI 套件中的相对 `file` 和 `pluginDirs` 以套件文件目录为基准。

- `bp run`（可简写为 `bp <蓝图.bp> [参数...]`）使用 `--input key=value` 或 `--inputs '@inputs.json'` 传入工作流参数，使用 `--fn <子蓝图名或ID>` 直接单元测试单个子蓝图（入参映射为子蓝图输入，输出即为子蓝图返回值，且 `--pin` 支持直接写子图内节点 ID），使用 `--pins '@mocks.json'` 或 `--pin 'nodeId={"value":42}'` 钉死昂贵节点输出。另支持 `--entry <节点ID>` 指定触发器/入口、`--demo` 启用演示模式、`--provider-auth <id>=<mode>` 覆盖模型鉴权。
- `--only-node` 与 `--from` 二选一，可配合 `--subgraph` 定位子图。较早节点的输出通过 Pin 提供。
- CLI 的 `--pause-policy` 接受 `interactive`、`approve`、`reject`、`fail`。默认交互模式依赖终端。MCP 的 `bp_run` 和测试用例默认使用 `fail`。可通过 `--pause-comment` / `pauseComment` 模拟审核意见，通过 `--pause-answer` / `pauseAnswer` 模拟 `ask_user` 回答。
- 套件 `expect.ok` 默认为 `true`；`expect.outputs` 逐字段精确比较，`outputsContain` 支持字符串包含、对象子集和数组子集匹配。也可断言 `errorContains`、`maxFailures`、`nodesCompleted`、`nodesFailed`、`nodesNotExecuted` 和 `pausesAt`。执行 `bp --help` 可查看当前命令选项。

### 进化任务与研究员

用户只给需求时，在「运行 → 蓝图进化」或用 `bp evolve auto [已有蓝图.bp] --goal "一句需求" [--agent-provider ID] [--agent ID] [--out 新目录] [--assessment auto|exact|visual|interactive] [--host-trials] [--json]`。省略文件从空图开始。自动模式会告知并启用完整研究员，能改动本机文件、运行命令、联网和消耗额度。工作版默认独立进程纯计算，`--host-trials` 允许在本机重复执行模型、插件和文件操作。无需外部驱动程序、Skill、预制研究员或用例。默认由研究员选择验收方式。研究员拿不准验收依据时可在定标准前联网查证。检查 `report.json` 中的 `research`，区分搜索完成、尝试访问来源和独立核验原文。涉及审美可强制 `--assessment visual`，需要实际试玩则用 `--assessment interactive`。返回自包含 HTML、SVG 或真实图像。交互任务交付离线 HTML，按 960×600 设计。需要本机 Chromium 系浏览器及可接收截图的模型。质量任务核对 `review-plan.json`、逐步截图、两次评审的逐项证据、分歧、换题结果与源码摘要。研究员设计接口、固定值与用例并迭代。冻结后重跑，质量复测未过时保留两轮记录并继续修订，达标后再换未用输入首跑。用 `report.json` 核对 `verified`、摘要和新题实际输出。精确模式用 `bp test transfer.bp-test.json` 在会话目录复核。退出码 0 表示换题通过，2 表示有报告但未验证通过，1 表示启动错误。高级任务与版本沿用下列入口。

编辑器的研究员和自改版本以普通蓝图权限运行。CLI 在登记和执行可信研究员时为每次命令加 `--full-researcher`，例如 `bp evolve explore seed.bp --researcher r0 --full-researcher`。按本机配置选择模型、插件、MCP、文件、命令和蓝图调度。支持工具调用的 HTTP 模型与 Codex CLI 可直接用 `rsi_catalog` 查节点、用 `rsi_probe` 试跑原生源码。只做诊断时传 `checkOnly: true`，默认会真实执行。完整研究员可读取本地评测文件和凭据、联网、改动文件并产生费用。工作版仍按原授权评测。省略该参数沿用受限模式，`cycle` 的 `--research-files` 仅适用于受限模式。

对于需要读图、运行外部程序或写入产物的工作蓝图，可在本机明确授权后使用 `bp evolve cycle worker.bp --grant grant.json --task local-1 --agent-provider custom`。先核查原工作流与评测程序，按[授权边界与评测约定](EVOLUTION.md#本机授权连续进化)固定文件摘要、编辑范围及预算。研究员读取 `context.evidence` 和逐轮 `feedback`，显式整图授权 `editScope=blueprint` 时可基于 `context.source` 生成任意位置的修改并提交完整 `.bp`。文本授权保持原有单节点追加语义。通过 `bp evolve pause worker.bp cycle --task local-1` 请求暂停，以原命令续跑。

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

整图授权中，`trialJson` 可允许新增 JSON 节点并将全部 JSON 节点的读写限定在本次 `outputs/` 的 `.json` 文件。核对已有路径能否使用该目录。`acceptLongTransformWarning` 可单独允许只有长计算脚本警告的候选进入实测，诊断留在 `diagnostics.json`。两项默认关闭，研究员调用与工作流使用授权中的 `timeoutMs`。 种子中已有看图 Agent 时，在 `dependencies` 中固定 `file.image` 输入的绝对路径和摘要，新增 Agent 即可复用已授权原图，发送前核验图片内容。

纯计算蓝图可用 `bp evolve init seed.bp --suite seed.bp-test.json [--goal 目标] [--budget 32] [--timeout-ms 10000]` 固定基线。用例必须有唯一名称与非空输出断言。`bp evolve submit seed.bp candidate.bp [--role worker|researcher] [--parent 版本] [--note 说明]` 从指定版本分支。研究员必须只有 `context: JSON` 输入和 `proposals: JSON` 输出。登记后用 `bp evolve step seed.bp --researcher r0 [--parent w0]` 显式运行。用 `bp evolve tree seed.bp` 核对版本关系与成绩，`bp evolve source seed.bp w0` 提取源码。五个命令均支持 `--task ID` 和 `--json`。本阶段通过 CLI 或「运行 → 蓝图进化」使用，详见[范围、回归规则和示例](EVOLUTION.md)。

Agent 任务在 `init` 时用 `--agent-provider <ID>` 锁定已配置的 HTTP 服务及默认模型，可设 `--max-agent-calls <1–128>`，默认 16，单次试验默认超时 120000 毫秒。后续 `submit`、`step` 和记忆操作也需指定同一服务。仅限无工具的文本 Agent。用 `tree --json` 读取各版本的 `agents` 与 `memories`。以下三个命令都从指定版本操作，也支持 `--task` 和 `--json`。

```sh
bp evolve suggest seed.bp w0 --node grip --observation "描述问题" --agent-provider custom
bp evolve remember seed.bp w0 --node grip --text "审阅后的经验全文" --agent-provider custom
bp evolve rollback seed.bp w1 --node grip --to empty --agent-provider custom
```

`suggest` 只生成草稿。保存和回滚各创建一个分支并消耗一次版本预算。`--to` 支持当前节点的祖先记忆 ID 或 `empty`。完整示例见[三个 Agent 的独立记忆](EVOLUTION.md#第二阶段--三个-agent-的独立记忆)。

### 多轮自主探索

为已登记的研究员选择工作起点后，使用 `bp evolve explore seed.bp --researcher r0 [--parent w0] [--rounds 5] [--width 3] [--patience 3] [--max-requests 64]`。`bp evolve tree seed.bp --json` 的 `task.explorations` 记录轮次、请求和停止原因。在另一终端用 `bp evolve pause seed.bp x0` 请求本轮结束后暂停。`bp evolve resume seed.bp x0` 续跑最近一次已暂停且没有新增提交的探索。各命令均可加 `--task ID` 和 `--json`。Agent 任务的 `explore` 和 `resume` 都需要 `--agent-provider <ID>`。

仅 `context.mode === "explore"` 时，研究员能读取当前工作节点记忆。利用 `feedback` 中各方案相对父版新增和丢失的用例名，按 `limit` 提出独立或组合方案。每项包含非空 `note`，可同时包含完整 `source`、`prompts` 和 `memories`。后两项均按 `agents` 的节点路径映射至新全文。更改节点系统提示词将重置其原有记忆。探索会自动建立候选快照，应先确认数据适合发给所选模型。详见[探索协议及样例](EVOLUTION.md)。

### L4 研究员自改与竞争

先登记研究员。运行 `bp evolve compete seed.bp --researchers r0,r1 --holdout holdout.json [--parent w0] [--generations 2] [--mutations 1] [--repeats 2] [--rounds 2] [--width 2] [--max-requests 32]`。只登记一位时可用 `--researchers r0` 引导其生成对手。至少有两位时可设 `--mutations 0` 只做对照。首次需独立留出集，输入与训练集分离，同任务后续沿用。Agent 任务追加 `--agent-provider <ID>`。`--max-requests` 约束每位研究员每次复测的探索请求，另计留出基线、每代自改和每次留出验证，各按单进程上限。

仅 `context.mode === "evolveResearcher"` 时，`source` 和 `agents` 指研究员自身，`previous` 给出过往训练表现。返回 `note` 与自改的 `source`、`prompts` 或 `memories`。保持研究员的 `context: JSON → proposals: JSON` 接口，并保留普通单步、多轮与自改分支。详见 [Agent 研究员](../fixtures/evolution/explorer.bp) 和[纯计算研究员](../fixtures/evolution/self-researcher.bp)。

`bp evolve pause seed.bp c0` 在代末暂停，`bp evolve resume seed.bp c0` 沿用未完成代数。用 `tree --json` 检查 `task.competitions` 与 `task.champion`。竞赛只更新研究员选择。已有冠军后，`step` 和 `explore` 可省略 `--researcher`，继续从工作树生成候选。

### 浏览器调试

```sh
npm run tauri:frontend
bp serve --ephemeral --no-default-plugins
```

打开终端打印的本地地址。可通过 `--open` 预先载入已有蓝图，`--port 0` 分配空闲端口，`--dist` 指向已构建的前端目录。调试桥可运行真实蓝图，运行产生的工作区写入和外部调用仍会发生。`--ephemeral` 使用自动创建的临时数据目录，退出时清理。`--user-data` 指定要保留的数据目录。这两个参数互斥。

调试桥支持保存已绑定路径的蓝图，运行时可读取本机的服务和插件配置。配置修改、服务登录、原生文件选择、拖拽导入、另存为与离屏渲染在 Tauri 端验证。源码仓库内先构建 `bp`，再运行 `npm run ui:verify` 检查前端资产、RPC 及 SSE 运行完成事件。

### 蓝图脚本（`*.bp`）示例（推荐 TypeScript-first `.bp` v2）

```ts
import { agent, fs, flow, pause, log } from "bp"
import postprocess from "./postprocess.bp" // 静态跨文件蓝图调用（自动传播白盒风险）

type CheckReport = { pass: boolean; score: number; issues?: string[] }

// 纯函数自动作为无 I/O 沙箱辅助函数内联，不额外建子图
function summarize(reports: CheckReport[]) {
  const low = reports.filter((r) => !r.pass || r.score < 80)
  return { total: reports.length, lowCount: low.length, low }
}

// 含副作用/AI 调用的顶层 function 自动编译为可折叠子蓝图，并支持 `bp run --fn checkImage` 单测
function checkImage(image: Image) {
  // agent<T> 自动将 TS 类型编译为 JSON Schema；backend/cwd/access 直连托管 CLI/API
  const report = agent<CheckReport>("视觉模型审图", {
    backend: "codex",
    access: "read",
    prompt: "检查图片是否存在明显瑕疵",
    images: [image],
  })
  return { report }
}

// export default function 作为工作流入口，默认参数自动提升，return 自动推导输出契约
export default function main(rawDir = "assets/raw", outDir = "dist/assets") {
  const dir = fs.list("扫描原图目录", { dir: rawDir, ext: ["png", "jpg"] })

  // 并发容错映射：即使 concurrency > 1 也按原序返回结果数组
  const reports = flow.map("批量质检", dir.images, { concurrency: 2, continueOnError: true }, (img) => {
    const res = checkImage(img)
    return res.report
  })

  // 普通 TS 纯逻辑自动折叠为零 I/O 沙箱计算节点（无需手写 bp.transform / Python）
  const summary = summarize(reports)

  const review = pause("人工审阅质检报告", {
    data: summary,
    note: `共 ${summary.total} 张，低分 ${summary.lowCount} 张，确认后同步发布。`,
  })
  if (review.approved) {
    fs.sync("同步通过资源", { from: rawDir, to: outDir, mode: "merge" })
    postprocess({ dir: outDir })
  } else {
    log("记录人工驳回", { value: review.comment, label: "REJECTED", level: "warn" })
  }
  return { approved: review.approved, summary }
}
```

> 既有 `export default workflow("...", (bp) => { ... })` / `subgraph(...)` 写法继续 100% 兼容，所有内置标准库能力（`fs`、`archive`、`table`、`xml`、`http`、`git`、`flow`、`agent`、`pause`、`exec`）均可在 `bp catalog --dts` 中查看精确签名。

### Agent 生图

在 Agent 属性的「输出格式契约」选择「必须生成图片（Codex CLI / Gemini）」，对应 `outputFormat: "image"`。参考图接 `images`，生成图片接「保存图片」。真实运行会消耗生图额度。请先确认所用账号和模型支持生图。

| 方式 | 设置 | 示例 |
|---|---|---|
| Codex CLI | 选择 Codex CLI 登录，模型留空使用 CLI 配置。 | [Codex 生图与保存](../fixtures/agent-images.bp) |
| Gemini · Antigravity CLI | 在 Google Gemini 服务中选择 Antigravity 账号认证，使用已登录的 `agy`，模型留空。生成器由 CLI 选择。 | [Gemini 生图与保存](../fixtures/agent-images-gemini.bp) |
| Gemini API | 在同一服务中选择 API Key。可在节点「覆盖模型」中选 [Nano Banana 2](https://aistudio.google.com/docs/models/gemini-3.1-flash-image)（`gemini-3.1-flash-image`）或其他支持 `generateContent` 图像输出的模型。节点和 Agent 均未指定模型，服务模型为空或原厂默认 `gemini-2.5-flash` 时，图片契约自动选择 Nano Banana 2。 | 同一 Gemini 示例 |

```sh
bp run fixtures/agent-images.bp --provider-auth codex=codex-cli --pause-policy interactive
bp run fixtures/agent-images-gemini.bp --provider-auth gemini=antigravity-cli --pause-policy interactive
bp run fixtures/agent-images-gemini.bp --provider-auth gemini=api-key --pause-policy interactive
```

两个示例核查通过后分别写入或覆盖 `fixtures/.bpstudio-outputs/boat.png` 和 `fixtures/.bpstudio-outputs/gemini-boat.png`。图片契约要求至少一张新图片，不支持的服务会在执行前报错。服务繁忙、仅返回计划或取不到图片时走 `failed`，不会自动切换付费渠道或触发 JSON 修复重试。演示模式仅提供带 `demo: true` 的占位图片，不调用模型或写文件。

| 输出 | 类型 | 用途 |
| --- | --- | --- |
| `generatedImage` | `Image` | 首张生成图片，可接到「保存图片」的 `image`。无图时省略。 |
| `generatedImages` | `Image[]` | 本次执行生成的图片，按推理轮次与文件写入时间排列，可接批处理或审图 Agent。无图时为空列表。 |
| `hasGeneratedImage` | `Boolean` | 图片可选时按此值分支。 |

默认文本及 JSON 契约也会收集以上服务实际返回的图片，不主动切换模型。文本契约不要求生图，`response` 仍是默认输出。模型回复中的路径、参考图和 `listed-review` 的 `resultImage` 不会计入生成图片。图片以文件引用进入 Pin 和回放，系统清理临时目录后可能失效。长期保留请单独使用 `bp.saveImage`。

### 蓝图脚本语法要点
- **支持 `await` 透明写法**：`const x = await bp.readText(...)` 与 `const x = bp.readText(...)` 等价；
- **通用扩展调用**：外部插件或无别名节点按 `mode` 区分调用——动作节点用 `bp.node("<typeId>", "业务名", { ... })`，纯数据节点用 `bp.pure("<typeId>", "业务名", { ... })`（即使目标扩展尚未安装，占位编译也能精准保持执行流与数据流连线）；
- **纯数据变换与命名多输出引脚**：`bp.transform("业务名", { a: ref1, b: ref2 }, ({ a, b }) => ...)` 自动提取箭头函数体并编译为物理无 I/O 沙箱 `code.script`；需要向多个下游节点传递不同字段时，可在函数前传入 `{ outputs: { outDir: "Text", count: "Number" } }` 并配合 `const { outDir, count } = bp.transform(...)` 直接解构出强类型命名输出引脚（`bp.script` / `bp.python` 亦支持 `outputs` / `customOutputs`），免去大量 `bp.jsonGet` 胶水节点；
- **自动装箱与插值**：数组字面量 `[img1, img2]` 自动编译为 `data.list`（向多线输入引脚如 `bp.list({ images: [...] })` 传数组时自动展开直连）；模板字符串 `` `共 ${dir.count} 项` `` 自动编译为 `text.template`；
- **多路控制流**：`bp.parallel("名称", { failureMode }, [() => { ... }, () => { ... }])`、`bp.retry("名称", { maxAttempts, delayMs }, (attempt) => { ... })`、`if / else`（含带元数据的 `bp.branch(...)`）、`try / catch`（块内包含多个带 `failed` 出口的节点时自动插入 `flow.catch` 汇合异常，`catch (err)` 始终拿到实际失败节点的错误信息）、`break`（编译为 `flow.break`）；
- **触发器并发策略与跨运行任务上下文**：所有触发器节点均支持在配置中声明 `concurrencyMode`（`"queue"` 串行排队 / `"parallel"` 并发多实例不阻塞 / `"keyed"` 按会话键分组并发、同会话保序且跨会话无队头阻塞 / `"skip"` 忙时跳过）与 `maxConcurrency`（1–16），同一蓝图内的不同触发器彼此独立互不阻塞（如定时任务与消息回调同时运行）；消息类入口（如 `telegram.on-message`）默认采用 `parallel`（4 并发）+ `queue: "all"`，超限时按序在内存队列补位执行（停止监听会清空待运行队列）；多任务异步回调场景推荐将任务上下文按 `.bps/tasks/<taskId>.json` 落盘（`file.write-json` 自动创建嵌套父目录），并在按钮回调值或消息索引 `.bps/tasks/by-msg/<messageId>.json` 中携带 `taskId`，恢复时把保存的 `agentContext` 接回 `ai.agent.context`。
- **双/多入口触发器**：可在同一 `workflow(...)` 中并存主流程与 `bp.onGit("监听主干", { ... }, (ev) => { ... })`、`bp.onCron("定时巡检", { ... }, (ev) => { ... })` 以及任意外部插件自定义触发器 `bp.onTrigger("<typeId>", "触发名", { ... }, (ev) => { ... })`（若扩展节点声明了 `script.alias`，亦可直接 `bp.<alias>(..., (ev) => { ... })`）；`bp watch` 支持 `--state-file <状态文件>`、`--max-concurrency <N>`（1–16，默认 16）、`--demo`、`--provider-auth <id>=<mode>`、`--plugin-dir <目录>` 与 `--no-default-plugins`；
- **Agent 遇疑问向用户提问**：交互式蓝图可在 `bp.agent(..., { interactionMode: "ask-when-needed" })` 开启结构化提问，通过桌面面板或可交互终端回答。测试时可使用核查策略和模拟答案。无人值守流程可保留默认 `"autonomous"`。
- **桌面最近蓝图调度**可在 `bp.agent` 配置 `blueprintTools: "recent"`。每次进入 Agent 时读取桌面最近 10 个文件，排除自身、重复项、读取或脚本编译失败的文件及没有手动入口的蓝图。用 `list_blueprints` 读取名称、用途、签名和风险计数，再按返回的 path 调用 `run_blueprint`。仍可调用当前文档子图。目录参数无效。候选可以跨目录，路径和说明会提供给模型。仅对可信文件、可信消息来源启用。运行中保存的修改在下次进入 Agent 时生效。外部调用不继承最近列表。CLI、独立 MCP 与浏览器调试桥缺少桌面列表，真实执行会在预检时报告。
- **显式指定可调度蓝图**　在 `bp.agent` 中设置 `blueprintTools: "listed-review"` 和 `blueprintPaths: ["./build.bp", "D:/ops/publish.bp"]`。路径数组不能为空。相对路径以调用方文件所在目录为准。编辑器和 `bp diagnose` 对整份清单检查路径、脚本编译、依赖插件和手动入口，用 `blueprint-path-invalid` 标出问题。真实运行在父图启动前检查可达 Agent 的整份清单。每轮推理前重新读取这些文件，去重并固定快照，任一文件失效时先修复引用。工具调用仅允许本轮列出的目标，沿用下方参数和风险核查流程。不会扫描目录或读取最近文件。
- **传递图片**　在 `listed-review` 模式，将上游 Image 接到 Agent 的 `blueprintImage`。目标声明单个 Image 入参，模型调用时省略该参数，由引擎直接绑定。缺图时不执行，核查时不能替换图片路径。目标成功后首个 Image 输出经 `resultImage` 返回，按 `hasResultImage` 分支。若需把图片交给模型分析，使用单独的 `images` 引脚。
- **调用前确认**　桌面 Agent 使用 `blueprintTools: "recent-review"` 仅调度最近列表中的外部蓝图。将 `list_blueprints` 给出的 inputs 和 parameters 按 ID 合并到 `run_blueprint.inputs`，省略未指定的常量。优先声明 workflow inputs。主图中已命名、有输出连线的简单文本、数字、布尔常量也可临时修改。每轮最多提交一次核查，批准前不启动目标，修改不写回文件。需要澄清时开启 `interactionMode: "ask-when-needed"`。可信触发器可声明 review 权限并配置 `triggerReview: true` 以在原会话答复。
- **确定性外部蓝图调用（`bp.callBlueprint`）**：在多专家编排或分层流水线中，优先使用内置控制流节点 `bp.callBlueprint("业务名", { path: "../expert/expert.bp", inputs: { ... }, pausePolicy: "inherit" })`（对应 `flow.call-blueprint`），天然支持 `bp.parallel` 并发与 `bp.forEach` 批量扇出，运行期发出 `child-run-start/end` 支持画布白盒下钻查看，静态路径自动参与跨文件诊断、风险传播与能力预检。`pausePolicy` 可选 `inherit` / `approve` / `reject` / `fail`，仅控制子蓝图内显式 `bp.pause` 门禁，绝不绕过断点与高危命令安全确认。
- **蓝图可选入出参契约与 Agent 蓝图调度**：顶层 `workflow("名称", { description, inputs, outputs }, (bp, input) => { ... return { ... } })` 支持可选入参、出参与用途描述（无损编译至 `flow.start` / `flow.output`）；在 `bp.agent` 中设置 `blueprintTools: "subgraphs" | "workspace"`（配合可选 `blueprintToolsDir` 指定搜索目录）后，Agent 可通过通用工具 `list_blueprints` / `run_blueprint`（API 内置 Tool + Codex CLI 托管桥接 MCP）按目录发现并调用当前子蓝图或其他 `.bp` 蓝图，运行过程沿统一 `callId` 事件流实时呈现于节点副标题、嵌套轨迹卡片、只读面包屑画布与看板运行树，并完整透传人工核查、断点与取消信号；
- **蓝图存取**：桌面端打开并保存 `.bp`，CLI 的 `layout --write` 更新布局元数据，调试桥保存已绑定路径的蓝图。

---

## 二、颗粒度控制：四边界法则与反黑盒约束

为了让画布保持 **10 秒可读、风险一眼扫清**，切分节点严格遵守「**四边界法则**」：

1. **副作用边界（🔴）**：写/删/同步文件、执行命令、Git 拉取、HTTP 调用、Python 外部进程 → **必须独立成节点**，让人类一眼锁定动硬盘与外联风险；
2. **成本与随机边界（🟡）**：`ai.agent` 及外部 GPU/生图扩展节点（如安装了 ComfyUI 插件时的 `comfy.workflow`）→ **必须独立成节点**，以便单独 Pin 锁定输出缓存、重试与局部重跑；
3. **检视与介入边界（🟣）**：`flow.pause`、触发器、需要肉眼预览图片/表格/Diff 的中间产物 → **必须独立成节点**；
4. **宏观控制边界（🟢）**：`flow.parallel`、`flow.foreach`、`flow.for-range`、`flow.retry`、关键 `flow.if` → **必须独立成节点**。

**防退化约束**：
- **本地命令与 `cmd` 参数数组**：`exec`（`system.exec`）优先使用 `cmd: ["git", "status"]` 免 Shell 参数数组。长任务应显式设置整数 `timeoutMs`（如 `7200000` 表示两小时，默认 30 秒，最短 500 毫秒）。超时或取消时引擎会终止本次命令所在的 Windows 作业或 Unix 进程组。已写入的文件不会回滚，重试前先核对产物。
- **禁止 `exec` 套壳 Agent CLI**：调用 Codex / Antigravity (`agy`) / Claude 等模型代理请直接使用托管 `agent<T>({ backend, cwd, access, authMode, timeoutMs })` 节点，不要通过 `system.exec` 套壳调用（静态诊断会发出 `exec-wraps-agent-cli` 告警，且套壳会丢失成本计费、Pin 缓存、JSON Schema 修复与嵌套 Trace）。
- **不拆微操蜘蛛网**：纯内存字段提取、数组过滤、格式拼装直接写标准 TypeScript 表达式/语句（编译器自动折叠为无 I/O 沙箱 `code.script`）或 `bp.transform`，避免拼接大量 `data.add` / `text.split` / `text.join` 节点；
- **禁止黑盒逃生舱**：严禁把“扫目录 + 调接口 + 写文件 + 跑命令”全塞进单个大段 Python 脚本或复杂 Shell 串接（静态诊断会对复杂 Shell 串接发出 `exec-blackbox-shell`、对内联/多副作用脚本发出 `exec-blackbox-script`、对 >60 行或混合多项副作用的 Python 节点发出 `script-blackbox-granularity`、对 >80 行的 JS 脚本发出 `script-long-transform` 告警，且套壳 Shell/脚本 `system.exec` 会在白盒审阅中标记为 `unknown`）；
- **通用原语优先**：存在性检查/建目录/复制/移动/删除用 `fs.exists` / `fs.mkdir` / `fs.copy` / `fs.move` / `fs.remove`（`file.ops`），打包/解压用 `archive.zip` / `archive.unzip`（`file.archive`），CSV 读写用 `table.readCsv` / `table.writeCsv`（`csv.read` / `csv.write`），均可自动享受路径白盒审计与目录外写入提示。
- **循环状态局部化**：批量映射优先用 `flow.map`（或 `for (const x of list)`），需要跨轮累加时使用 `flow.foreach` / `flow.for-range` 原生 `initialState` / `state` / `finalState` + `flow.loop-state`，避免滥用跨图隐形的全局 `data.variable.get/set`。

---

## 三、单文件无损元信息与图结构约束

编辑器保存 `.bp` 或执行 `bp layout --write` 时，会在文件最末行附加一条合法 JS 注释，用于 100% 无损保留画布表现层状态（AI 手写新蓝图时无需手写，由 `bp layout --write` 自动生成）：

```js
// @bp-meta {"positions":{"start":[0,40],"step1":[240,40]},"comments":[...],"pinLabels":{...},"locked":true,"plugins":[...],"pluginAliases":{...}}
```

画布中未连到入口的草稿节点或任意非标准残余连线，保存时会自动收口在 `bp.draft(() => { ... })` 与 `bp.wire("fromNode", "fromPin", "toNode", "toPin")` 中，确保任意编辑状态保存再打开 100% 无损。

### 关键结构约束
- **节点 ID 规则**：仅允许 `/^[\w.-]{1,100}$/`，同一作用域唯一；显式传入 `{ id: "..." }` 或使用 `const <id> = bp.<alias>(...)` 可保持稳定节点 ID；
- **入口节点**：主蓝图至多 1 个 `flow.start`（可与多个 `bp.onGit` / `bp.onCron` 共存，至少保留 1 个入口；纯触发器蓝图可加 `{ noStart: true }`）；子蓝图通过 `subgraph(...)` 定义，内部使用 `input.<pin>` 与 `return { ... }`；
- **执行流 vs 数据流**：`action` / `control` 节点按语句顺序自动串联 `Exec`；`pure` 节点无 `Exec` 引脚，按需被下游表达式拉取；
- **外部扩展插件**：加载节点目录的 CLI 命令默认扫描桌面插件目录并应用信任策略。`--no-default-plugins` 关闭这一扫描，`--plugin-dir` 可重复追加目录，CLI 也可从 `BP_STUDIO_PLUGIN_DIRS` 读取目录。MCP 对应参数为 `includeDefaultPlugins` 与 `pluginDirs`。插件校验命令使用显式目录。详见 [插件规范](PLUGINS.md)。

## 契约与文档同步说明
- 本指南与 [skills/bp-blueprint-author/SKILL.md](../skills/bp-blueprint-author/SKILL.md) **不维护静态全量节点清单**，新增节点、引脚、`audit` 分类或字段由 `bp catalog` / MCP `bp_catalog` 实时输出。
- 当改动涉及蓝图格式、蓝图脚本语法、CLI 命令参数、诊断契约或核心编排范式时，须同步更新本指南与 `skills/bp-blueprint-author/SKILL.md`。

## 蓝图文件路径

文件、目录和命令 cwd 可由变量或输入传入。绝对路径直接使用，允许跨目录，相对路径以当前 .bp 文件所在目录为准。跨文件调用使用被调用蓝图自己的目录，未保存的草稿或无文件的源码使用进程当前目录。桌面端无需选择工作目录，bp run 和 bp watch 不再使用 --workspace，MCP 和测试套件也不再设置 workspace。迁移旧蓝图时将外部工程路径显式传入，尤其应检查覆盖写入和目录同步目标。仅运行可信蓝图。预览授权、插件能力声明、敏感环境变量过滤和高危操作核查保持独立。
