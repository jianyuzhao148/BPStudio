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
| `bp catalog` | `bp_catalog` | 查询节点、引脚、脚本别名和风险级别。支持 `--group` / `group` 与 `--node` / `nodes` 过滤。 |
| `bp diagnose` | `bp_diagnose` | CLI 接受文件路径（默认非严格，加 `--strict` 启用）；MCP 接受文件或内联 `source`（默认 `strict: true`，可传 `strict: false` 放宽）。 |
| `bp inspect` | `bp_inspect` | CLI 接受文件路径，MCP 接受文件或内联 `source`。可用 `--with-script` 或 `includeScript: true` 返回反编译脚本。 |
| `bp layout` | `bp_layout` | 接受文件。CLI 用 `--write` 写回，MCP 默认写回，可用 `write: false` 预览。 |
| `bp run` | `bp_run` | CLI 支持 `bp <蓝图.bp>` 简写，MCP 接受文件或内联 `source`。CLI 通过 `--trace` 附带轨迹，MCP 默认附带。 |
| `bp test` | `bp_test` | CLI 读取测试套件 JSON，MCP 接收套件对象（支持 `file` 或内联 `source`、`pluginDirs`、`includeDefaultPlugins` 与 `providerAuth`）。 |
| `bp verify-plugin` | `bp_verify_plugin` | 接受显式插件目录（MCP 传 `dirs` 数组）。可用 `--static` 或 `staticOnly: true` 校验而不启动插件。 |

用 `bp inspect <file> --json` 或 `bp_inspect` 审阅时，读取每个节点的 `auditTiers` 全部类别，沿 `auditSources` 的 `subgraphId`、`nodeId` 定位来源。`auditTier` 仅表示首要类别。`auditSummary` 按主图节点分项计数，同一调用可同时涉及多类风险，各类数量相加可能超过主图节点数。看板仅展示每类前 32 条来源，完整来源以检视结果为准。遇到 `unknown` 时核查缺失定义、插件声明或循环引用，不能据此认定执行安全。

通过 `bp catalog --json` 或 `bp_catalog` 检查节点的 `executionRequirements`。缺少必需服务时应选择已配置该服务的宿主，或在测试中提供有效的 Pin 输出。只有声明 `skipInDemo: true` 的需求才在演示模式豁免。可选预览不要求编辑器在线。`web:<插件 ID>` 表示该插件的计算模块，默认 CLI、MCP 与浏览器调试桥不提供该服务。静态诊断通过不能证明执行宿主具备该服务。

### 编写与核对

1. 用 `bp catalog --node ai.agent,flow.pause,flow.foreach,code.script --json` 核对节点契约。编辑已有蓝图前，用 `bp inspect` 核对当前入口、子图和稳定节点 ID。
2. 编写或修改 `.bp`。保留已有稳定 ID，以及 `// @bp-meta {...}` 中的手工坐标、注释框、引脚标签与锁定标记。
3. 执行 `bp diagnose path/to/blueprint.bp --json --strict`。处理报告中的语法、类型、必填参数和颗粒度问题。
4. 执行 `bp layout path/to/blueprint.bp --write`。该命令更新主图及各子图的坐标元数据，保留蓝图源代码。
5. 使用无头测试覆盖关键分支，需要检查画布时再启动本地调试桥。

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

- `bp run`（可简写为 `bp <蓝图.bp> [参数...]`）使用 `--input key=value` 或 `--inputs '@inputs.json'` 传入工作流参数，使用 `--pins '@mocks.json'` 传入按节点 ID 索引的输出快照，也可用 `--pin 'nodeId={"value":42}'` 添加单个快照。另支持 `--entry <节点ID>` 指定触发器/入口、`--demo` 启用演示模式、`--provider-auth <id>=<mode>` 覆盖模型鉴权。
- `--only-node` 与 `--from` 二选一，可配合 `--subgraph` 定位子图。较早节点的输出通过 Pin 提供。
- CLI 的 `--pause-policy` 接受 `interactive`、`approve`、`reject`、`fail`。默认交互模式依赖终端。MCP 的 `bp_run` 和测试用例默认使用 `fail`。可通过 `--pause-comment` / `pauseComment` 模拟审核意见，通过 `--pause-answer` / `pauseAnswer` 模拟 `ask_user` 回答。
- 套件 `expect.ok` 默认为 `true`；`expect.outputs` 逐字段精确比较，`outputsContain` 支持字符串包含、对象子集和数组子集匹配。也可断言 `errorContains`、`maxFailures`、`nodesCompleted`、`nodesFailed`、`nodesNotExecuted` 和 `pausesAt`。执行 `bp --help` 可查看当前命令选项。

### 浏览器调试

```sh
npm run tauri:frontend
bp serve --ephemeral --no-default-plugins
```

打开终端打印的本地地址。可通过 `--open` 预先载入已有蓝图，`--port 0` 分配空闲端口，`--dist` 指向已构建的前端目录。调试桥可运行真实蓝图，运行产生的工作区写入和外部调用仍会发生。`--ephemeral` 使用自动创建的临时数据目录，退出时清理。`--user-data` 指定要保留的数据目录。这两个参数互斥。

调试桥支持保存已绑定路径的蓝图，运行时可读取本机的服务和插件配置。配置修改、服务登录、原生文件选择、拖拽导入、另存为与离屏渲染在 Tauri 端验证。源码仓库内先构建 `bp`，再运行 `npm run ui:verify` 检查前端资产、RPC 及 SSE 运行完成事件。

### 蓝图脚本（`*.bp`）示例

```js
const checkSub = subgraph("单图质检子图", {
  id: "check_image",
  inputs: { image: "Image" },
  outputs: { report: "JSON" },
}, (bp, inp) => {
  const ai = bp.agent("视觉模型审图", {
    agentId: "agent-codex",
    provider: "codex",
    prompt: "检查图片是否存在明显瑕疵，输出 JSON",
    images: [inp.image],
    outputFormat: "json-schema",
    outputSchema: '{"type":"object","properties":{"pass":{"type":"boolean"},"score":{"type":"number"}}}',
  })
  return { report: ai.json }
})

export default workflow("批量资产处理与人工审图", (bp) => {
  const dir = bp.listDir("扫描原图目录", { dir: "assets/raw", extensions: "png,jpg" })

  // 循环原生状态（initialState -> state -> setLoopState -> finalState），无需全局变量传送门
  const batch = bp.forEach("逐张质检汇总", dir.images, {
    concurrency: 1,
    continueOnError: true,
    initialState: [],
  }, (img, index, state) => {
    const checked = bp.call("执行单图质检", checkSub, { image: img })
    // 纯内存数据变换：直接写 JS 箭头函数，编译为物理无 I/O 的沙箱 code.script
    const merged = bp.transform("合并质检记录", { state, index, report: checked.report }, ({ state, index, report }) => [
      ...(state || []),
      { index, ...report },
    ])
    bp.setLoopState("更新汇总列表", merged.result)
  })

  // 人工核查闸门：if (review.approved) 直接接通 approved / rejected 出口
  const review = bp.pause("人工审阅质检报告", {
    data: batch.finalState,
    note: "请核对低分项，确认通过后同步到目标目录。",
  })
  if (review.approved) {
    try {
      bp.syncDir("同步通过资源", { source: "assets/raw", target: "dist/assets", mode: "merge" })
    } catch (err) {
      bp.log("记录同步失败", { value: err, label: "SYNC_ERR", level: "error" })
    }
  } else {
    bp.log("记录人工驳回", { value: review.comment, label: "REJECTED", level: "warn" })
  }
})
```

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
- **本地命令超时**：长任务应给 `bp.exec`（`system.exec`）显式设置整数毫秒数，例如 `timeoutMs: 7200000` 表示两小时。默认 30 秒，最短 500 毫秒。超时或取消时引擎会终止本次命令所在的 Windows 作业或 Unix 进程组。已写入的文件不会回滚，重试前先核对产物。
- **不拆微操蜘蛛网**：纯内存字段提取、数组过滤、格式拼装统一放进物理无 I/O 的 `bp.transform`（JS 沙箱 `code.script`），避免拼接大量 `data.add` / `text.split` / `text.join` 节点；
- **禁止黑盒逃生舱**：严禁把“扫目录 + 调接口 + 写文件 + 跑命令”全塞进单个大段 Python 脚本或 `system.exec`（静态诊断会对 >60 行或混合多项副作用的 Python 脚本发出 `script-blackbox-granularity` 告警，对 >80 行的 JS 脚本发出 `script-long-transform` 告警）；
- **循环状态局部化**：优先使用 `flow.foreach` / `flow.for-range` 原生 `initialState` / `state` / `finalState` + `flow.loop-state` 传递循环累加结果与多轮记忆，避免滥用跨图隐形的全局 `data.variable.get/set`。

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
