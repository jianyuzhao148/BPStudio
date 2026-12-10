---
name: bp-blueprint-author
description: 使用原生受限蓝图脚本（*.bp.js）与 BP Studio CLI 闭环（catalog -> 编写 .bp.js -> diagnose --strict -> layout --write）安全创建、修改和审计蓝图。
---

# BP Studio 蓝图编写与修改规范

BP Studio 以**受限声明式蓝图脚本（`*.bp.js`）**作为桌面端、Web 端与 CLI 的**唯一原生蓝图文件格式**。加载时静态编译为确定性执行图，画布保存时通过文件末尾的单行 `// @bp-meta {...}` 无损持久化坐标、注释框、断点、引脚重命名、锁定状态与扩展依赖。

## 1. 先查契约，严禁凭记忆猜节点与引脚 ID

在动手编写前，用 CLI 查询准确节点契约、风险分级（`audit`）与脚本别名（`scriptAlias`，若涉及外部扩展，附加 `--plugin-dir <目录>`）：

```sh
# 查看全部节点摘要、风险分类与 bp.* 脚本别名
npm run cli -- catalog

# 精准查看目标节点的完整引脚与配置 Schema
npm run cli -- catalog --node ai.agent,flow.pause,flow.foreach,code.script --json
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
- **禁止微操蜘蛛网**：不触碰四边界的纯内存数据加工（数组过滤、字段重排、统计聚合、字符串格式化、JSON 清洗），**禁止拆成一串 `data.add` / `text.split` / `text.join` / `json.get` 琐碎连线**；统一收口为一个物理无 I/O 的 JS 沙箱纯变换节点 `bp.transform("业务名", { ...inputs }, ({ ... }) => { ... })`（编译为 `code.script` JS 模式，单块建议 ≤ 80 行，超过 80 行会触发 `script-long-transform` 告警）。
- **禁止黑盒逃生舱**：**严禁把“扫描目录 + 调 API/模型 + 写磁盘 + 跑命令”多阶段副作用塞进单个大段 Python 脚本或 `system.exec`**（静态诊断会对 >60 行或混合多项副作用的 Python 脚本触发 `script-blackbox-granularity` 告警）。仅在确实需要外部 Python 计算库（如 PIL/pandas）时，将其收口为单职责加工节点。
- **合理整图规模**：一张主蓝图或子蓝图通常收敛在 **6–15 个高语义阶段节点**；超过时使用 `subgraph(...)` 按阶段折叠封装。

## 3. 核心编排范式（`.bp.js`）

- **声明式语法与无损编辑**：
  - 使用 `export default workflow("蓝图名", (bp) => { ... })`、`subgraph(...)`、`bp.*` 别名、`bp.node(...)`/`bp.pure(...)`、`bp.transform(...)` 箭头函数、`bp.forEach` / `bp.forRange`、`bp.parallel`、`bp.retry`、`if / else`（或带元数据的 `bp.branch`）、`try / catch`（支持块内多个带 `failed` 出口的节点，自动经 `flow.catch` 汇合实际失败错误到 `err`）、模板字符串插值与 `bp.onGit` / `bp.onCron` / `bp.onTrigger("<typeId>", ...)` 多入口触发器；触发器支持配置 `concurrencyMode`（`"queue"` / `"parallel"` / `"keyed"` / `"skip"`）与 `maxConcurrency`（1–16），同一蓝图内的不同触发器互不阻塞；异步回调/审批类多任务场景建议按 `.bps/tasks/<taskId>.json` 持久化任务上下文与 `ai.agent.context`（`file.write-json` 自动在工作区内建父目录），在回调按钮或 `.bps/tasks/by-msg/<messageId>.json` 中绑定 `taskId`，避免多实例覆盖单一全局状态文件；
  - 修改既有 `.bp.js` 时，保留原有稳定节点 `id`、`breakpoint: true` 以及文件末尾的 `// @bp-meta {...}`，不要误删人类在画布里设置的注释框、引脚别名或锁定标记。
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
- **蓝图入出参契约与 Agent 动态调蓝图（可选）**：需要被复用调用的外部 `.bp.js` 可通过 `workflow("名称", { description, inputs: { ... }, outputs: { ... } }, (bp, input) => { ... return { ... } })` 声明强类型入参/出参与描述；需要由 AI 自主按目录发现并调用子蓝图或其他 `.bp.js` 时，在 `bp.agent` 设置 `blueprintTools: "subgraphs"`（仅当前文档子蓝图）或 `"workspace"`（含工作区目录，可用 `blueprintToolsDir` 限定子目录），默认保持 `"off"`。

## 4. 静态诊断与自动排版验收

每次创建或修改 `.bp.js` 后，交付前必须通过静态体检与自动排版：

```sh
# 1. 静态诊断（--strict 将告警也视为失败）
npm run cli -- diagnose <蓝图.bp.js> --json --strict [--plugin-dir <目录>]

# 2. 自动排版主图与全部子蓝图，仅原子更新末尾 // @bp-meta 坐标（保留原有手写代码、注释与 bp.transform）
npm run cli -- layout <蓝图.bp.js> --write [--plugin-dir <目录>]
```

若 `ok` 为 `false`，根据 `issues` 中的 `nodeId` / `subgraphId` / `code` / `message` 闭环修正直至零报错、零未决告警。
