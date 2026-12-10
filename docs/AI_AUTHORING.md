# BP Studio AI 搭蓝图指南

BP Studio **不建议人工手拉节点搭建蓝图**——日常流程由 AI（Codex、Antigravity、Claude Code 等）按需求编写与修改，人类在 **Audit-First 白盒审阅台** 中一眼审阅副作用与 AI 成本、打断点、锁缓存（Pin Output）、人工核查并可控执行。

为避免 AI 手写数百行分离存储 `nodes[]`/`edges[]` 的底层 JSON 引发**图语法降智**，BP Studio 以**受限声明式蓝图脚本（`*.bp.js`）作为唯一原生蓝图文件格式**：AI 直接编写清晰可读的 `.bp.js`，桌面端、Web 端与 CLI 均直接打开、运行并无损保存 `.bp.js`，实现**零降智编写 + 单文件真源 + 图与执行 100% 同构**。

---

## 一、标准工作流：`.bp.js` 原生闭环

编写或修改蓝图时，严格按以下 4 步闭环执行：

1. **查契约（禁止猜测节点名、引脚名与别名）**
   ```sh
   # 查看全部节点、风险分级（audit）与 bp.* 脚本别名
   npm run cli -- catalog [--plugin-dir <外部插件目录>]

   # 按分组或节点 ID 精准查询完整 Schema
   npm run cli -- catalog --node ai.agent,flow.pause,flow.foreach,code.script --json
   ```
2. **编写或直接编辑 `.bp.js` 蓝图文件**
   - 直接使用 `workflow(...)`、`subgraph(...)`、`bp.<alias>(...)`、`bp.node("<typeId>", ...)`、`bp.pure("<typeId>", ...)`、`bp.transform(...)`、`if / else`、`try / catch`；
   - 若编辑画布保存过的 `.bp.js`，请尽量保留文件末尾的 `// @bp-meta {...}` 单行元信息（包含画布坐标、注释框、引脚重命名、锁定状态与外部插件依赖）及原有稳定节点 `id`。
3. **静态诊断（语法编译 + 类型推导 + 必填参数 + 反黑盒粒度检查）**
   ```sh
   npm run cli -- diagnose <蓝图.bp.js> --json --strict [--plugin-dir <目录>]
   ```
4. **自动排版并原子更新画布坐标（可选运行验证）**
   ```sh
   # 重新计算主图与全部子蓝图的防重叠坐标，仅原子更新末尾 // @bp-meta（无损保留手写注释、bp.transform 与模板字符串）
   npm run cli -- layout <蓝图.bp.js> --write [--plugin-dir <目录>]

   # 无界面运行验证（支持通用 --provider-auth <providerId>=<authMode> 覆盖）
   npm run cli -- run <蓝图.bp.js> [--workspace <目录>] [--plugin-dir <目录>]
   ```

### 蓝图脚本（`*.bp.js`）示例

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
- **纯数据变换**：`bp.transform("业务名", { a: ref1, b: ref2 }, ({ a, b }) => ...)` 自动提取箭头函数体并编译为物理无 I/O 沙箱 `code.script`；
- **自动装箱与插值**：数组字面量 `[img1, img2]` 自动编译为 `data.list`（向多线输入引脚如 `bp.list({ images: [...] })` 传数组时自动展开直连）；模板字符串 `` `共 ${dir.count} 项` `` 自动编译为 `text.template`；
- **多路控制流**：`bp.parallel("名称", { failureMode }, [() => { ... }, () => { ... }])`、`bp.retry("名称", { maxAttempts, delayMs }, (attempt) => { ... })`、`if / else`（含带元数据的 `bp.branch(...)`）、`try / catch`（块内包含多个带 `failed` 出口的节点时自动插入 `flow.catch` 汇合异常，`catch (err)` 始终拿到实际失败节点的错误信息）、`break`（编译为 `flow.break`）；
- **触发器并发策略与跨运行任务上下文**：所有触发器节点均支持在配置中声明 `concurrencyMode`（`"queue"` 串行排队 / `"parallel"` 并发多实例不阻塞 / `"keyed"` 按会话键分组并发、同会话保序且跨会话无队头阻塞 / `"skip"` 忙时跳过）与 `maxConcurrency`（1–16），同一蓝图内的不同触发器彼此独立互不阻塞（如定时任务与消息回调同时运行）；消息类入口（如 `telegram.on-message`）默认采用 `parallel`（4 并发）+ `queue: "all"`，超限时按序在内存队列补位执行（停止监听会清空待运行队列）；多任务异步回调场景推荐将任务上下文按 `.bps/tasks/<taskId>.json` 落盘（`file.write-json` 自动在工作区内安全创建嵌套父目录），并在按钮回调值或消息索引 `.bps/tasks/by-msg/<messageId>.json` 中携带 `taskId`，恢复时把保存的 `agentContext` 接回 `ai.agent.context`。
- **双/多入口触发器**：可在同一 `workflow(...)` 中并存主流程与 `bp.onGit("监听主干", { ... }, (ev) => { ... })`、`bp.onCron("定时巡检", { ... }, (ev) => { ... })` 以及任意外部插件自定义触发器 `bp.onTrigger("<typeId>", "触发名", { ... }, (ev) => { ... })`（若扩展节点声明了 `script.alias`，亦可直接 `bp.<alias>(..., (ev) => { ... })`）；`npm run cli -- watch` 支持可选 `--max-concurrency <N>` 控制全局并发上限；
- **Agent 遇疑问向用户提问**：交互式蓝图可在 `bp.agent(..., { interactionMode: "ask-when-needed" })` 按需开启中途向用户提问（复用 `ctx.pause(reason: "question")` 弹出结构化选项/输入框，支持 API / Codex CLI / Antigravity CLI，后台定时与无头 CLI 自动安全降级为自主完成）；批处理/无人值守蓝图保持默认 `"autonomous"` 即可；
- **蓝图可选入出参契约与 Agent 蓝图调度**：顶层 `workflow("名称", { description, inputs, outputs }, (bp, input) => { ... return { ... } })` 支持可选入参、出参与用途描述（无损编译至 `flow.start` / `flow.output`）；在 `bp.agent` 中设置 `blueprintTools: "subgraphs" | "workspace"`（配合可选 `blueprintToolsDir` 限定工作区子目录）后，Agent 可通过通用工具 `list_blueprints` / `run_blueprint`（API 内置 Tool + Codex CLI 托管桥接 MCP）按目录发现并调用当前子蓝图或其他 `.bp.js` 蓝图，运行过程沿统一 `callId` 事件流实时呈现于节点副标题、嵌套轨迹卡片、只读面包屑画布与看板运行树，并完整透传人工核查、断点与取消信号；
- **全端统一打开与保存**：桌面版、Web 版（打开/保存/拖拽导入）与 CLI 均原生读写 `.bp.js`。

---

## 二、颗粒度控制：四边界法则与反黑盒约束

为了让画布保持 **10 秒可读、风险一眼扫清**，切分节点严格遵守「**四边界法则**」：

1. **副作用边界（🔴）**：写/删/同步文件、执行命令、Git 拉取、HTTP 调用、Python 外部进程 → **必须独立成节点**，让人类一眼锁定动硬盘与外联风险；
2. **成本与随机边界（🟡）**：`ai.agent` 及外部 GPU/生图扩展节点（如安装了 ComfyUI 插件时的 `comfy.workflow`）→ **必须独立成节点**，以便单独 Pin 锁定输出缓存、重试与局部重跑；
3. **检视与介入边界（🟣）**：`flow.pause`、触发器、需要肉眼预览图片/表格/Diff 的中间产物 → **必须独立成节点**；
4. **宏观控制边界（🟢）**：`flow.parallel`、`flow.foreach`、`flow.for-range`、`flow.retry`、关键 `flow.if` → **必须独立成节点**。

**防退化约束**：
- **不拆微操蜘蛛网**：纯内存字段提取、数组过滤、格式拼装统一放进物理无 I/O 的 `bp.transform`（JS 沙箱 `code.script`），避免拼接大量 `data.add` / `text.split` / `text.join` 节点；
- **禁止黑盒逃生舱**：严禁把“扫目录 + 调接口 + 写文件 + 跑命令”全塞进单个大段 Python 脚本或 `system.exec`（静态诊断会对 >60 行或混合多项副作用的 Python 脚本发出 `script-blackbox-granularity` 告警，对 >80 行的 JS 脚本发出 `script-long-transform` 告警）；
- **循环状态局部化**：优先使用 `flow.foreach` / `flow.for-range` 原生 `initialState` / `state` / `finalState` + `flow.loop-state` 传递循环累加结果与多轮记忆，避免滥用跨图隐形的全局 `data.variable.get/set`。

---

## 三、单文件无损元信息与图结构约束

编辑器保存 `.bp.js` 或执行 `cli layout --write` 时，会在文件最末行附加一条合法 JS 注释，用于 100% 无损保留画布表现层状态（AI 手写新蓝图时无需手写，由 `cli layout --write` 自动生成）：

```js
// @bp-meta {"positions":{"start":[0,40],"step1":[240,40]},"comments":[...],"pinLabels":{...},"locked":true,"plugins":[...]}
```

画布中未连到入口的草稿节点或任意非标准残余连线，保存时会自动收口在 `bp.draft(() => { ... })` 与 `bp.wire("fromNode", "fromPin", "toNode", "toPin")` 中，确保任意编辑状态保存再打开 100% 无损。

### 关键结构约束
- **节点 ID 规则**：仅允许 `/^[\w.-]{1,100}$/`，同一作用域唯一；显式传入 `{ id: "..." }` 或使用 `const <id> = bp.<alias>(...)` 可保持稳定节点 ID；
- **入口节点**：主蓝图至多 1 个 `flow.start`（可与多个 `bp.onGit` / `bp.onCron` 共存，至少保留 1 个入口；纯触发器蓝图可加 `{ noStart: true }`）；子蓝图通过 `subgraph(...)` 定义，内部使用 `input.<pin>` 与 `return { ... }`；
- **执行流 vs 数据流**：`action` / `control` 节点按语句顺序自动串联 `Exec`；`pure` 节点无 `Exec` 引脚，按需被下游表达式拉取；
- **外部扩展插件**：所有 CLI 命令均支持重复传入 `--plugin-dir <目录>` 或设置 `BP_STUDIO_PLUGIN_DIRS`。

## 契约与文档同步说明
- 本指南与 [skills/bp-blueprint-author/SKILL.md](../skills/bp-blueprint-author/SKILL.md) **不维护静态全量节点清单**，新增节点、引脚、`audit` 分类或字段由 `npm run cli -- catalog` 实时输出。
- 当改动涉及蓝图格式、蓝图脚本语法、CLI 命令参数、诊断契约或核心编排范式时，须同步更新本指南与 `skills/bp-blueprint-author/SKILL.md`。
