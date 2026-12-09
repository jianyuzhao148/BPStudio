"use strict"
const { asRecord, pin, field, action, describe } = require("../sdk/node.cjs")

const validators = {
  Exec: () => false,
  Text: (value) => typeof value === "string",
  Image: (value) => value?.kind === "image" && typeof value.path === "string",
  "Image[]": (value) => Array.isArray(value) && value.every(validators.Image),
  Number: Number.isFinite,
  Boolean: (value) => typeof value === "boolean",
  Record: asRecord,
  "Record[]": (value) => Array.isArray(value) && value.every(asRecord),
  XML: asRecord,
  File: (value) => value?.kind === "file" && typeof value.path === "string",
  JSON: (value) => value === null || ["string", "boolean"].includes(typeof value) || Number.isFinite(value)
    || Array.isArray(value) || asRecord(value),
}

const typeDefs = [
  { id: "Exec", slug: "exec", label: "执行线", color: "#eeeaf3" },
  { id: "Text", slug: "text", label: "文本", color: "#ed9ad5", variable: { editor: "text", initial: "" } },
  { id: "Number", slug: "number", label: "数值", color: "#c9dc78", variable: { editor: "number", initial: 0 } },
  { id: "Boolean", slug: "boolean", label: "布尔", color: "#fa8785", variable: { editor: "boolean", initial: false } },
  { id: "Image", slug: "image", label: "图片", color: "#79b9ff", variable: { editor: "image", initial: { kind: "image", path: "" } } },
  { id: "Image[]", slug: "images", label: "图片列表", color: "#59d9db", variable: { editor: "json", initial: [] } },
  { id: "Record", slug: "record", label: "数据记录", color: "#a4d4a2", variable: { editor: "json", initial: {} } },
  { id: "Record[]", slug: "records", label: "数据行", color: "#88d3a8", variable: { editor: "json", initial: [] } },
  { id: "XML", slug: "xml", label: "XML", color: "#f2b66e", variable: { editor: "json", initial: {} } },
  { id: "File", slug: "file-ref", label: "文件", color: "#acc1dc", variable: { editor: "file-ref", initial: { kind: "file", path: "" } } },
  { id: "JSON", slug: "json", label: "JSON", color: "#d8b2ff", variable: { editor: "json", initial: {} } },
]

const types = typeDefs.map((entry) => ({ ...entry, accepts: validators[entry.id] }))

const execIn = pin("in", "执行", "Exec", true)
const done = pin("done", "完成", "Exec")
const configs = (ctx, key, fallback) => ctx.node.config[key] ?? fallback

async function runForEach(ctx) {
  const items = await ctx.step("input", async () => (await ctx.input("items")) ?? [], (values) => values.length + " 项")
  const initialState = await ctx.input("initialState")
  const tracksState = initialState !== undefined || ctx.isOutputConnected?.("state") || ctx.isOutputConnected?.("finalState")
  const stateBox = {
    hasValue: tracksState,
    value: initialState !== undefined ? structuredClone(initialState) : (tracksState ? null : undefined),
  }
  const concurrency = Math.min(16, Math.max(1, Math.floor(Number(configs(ctx, "concurrency", 1)) || 1)))
  const continueOnError = configs(ctx, "continueOnError", false) === true
  const filter = ctx.replayFilter instanceof Set && ctx.replayFilter.size ? ctx.replayFilter : null
  const workQueue = []
  for (let index = 0; index < items.length; index++) {
    if (filter && !filter.has(index)) continue
    workQueue.push({ index, item: items[index] })
  }
  const failures = []
  const iterOutputs = (entry) => ({
    item: entry.item,
    index: entry.index,
    ...(stateBox.hasValue ? { state: structuredClone(stateBox.value) } : {}),
  })
  await ctx.step("loop", async (report) => {
    if (!workQueue.length) {
      report("无需处理的项目")
      return
    }
    if (concurrency === 1 && !continueOnError && !filter) {
      for (const entry of workQueue) {
        report("第 " + (entry.index + 1) + " / " + items.length + " 项")
        if (!await ctx.loop("each", entry.index, iterOutputs(entry), stateBox)) break
      }
      return
    }
    const batchAbort = new AbortController()
    const onParentAbort = () => batchAbort.abort(ctx.signal.reason)
    if (ctx.signal.aborted) batchAbort.abort(ctx.signal.reason)
    else ctx.signal.addEventListener("abort", onParentAbort, { once: true })

    let cursor = 0
    let finished = 0
    let broke = false
    let fatalError = null
    const workerCount = Math.min(concurrency, workQueue.length)

    const worker = async () => {
      while (cursor < workQueue.length && !broke && !fatalError && !batchAbort.signal.aborted) {
        const entry = workQueue[cursor++]
        const res = await ctx.tryLoop("each", entry.index, iterOutputs(entry), batchAbort.signal, stateBox)
        finished++
        if (res.ok) {
          if (res.broke) broke = true
        } else {
          if (continueOnError) {
            const msg = res.error?.message || String(res.error)
            failures.push({ index: entry.index, item: entry.item, error: msg })
            ctx.log("ForEach 第 " + (entry.index + 1) + " 项失败（已隔离继续）：" + msg, "warn")
            ctx.trace?.({
              kind: "error",
              status: "failed",
              title: "第 " + (entry.index + 1) + " 项失败",
              summary: msg.slice(0, 120),
              detail: msg,
              data: { index: entry.index },
            })
          } else if (!fatalError) {
            fatalError = res.error
            batchAbort.abort(res.error)
          }
        }
        report(
          (filter ? "仅重跑失败项 · " : "")
          + finished + " / " + workQueue.length + " 项"
          + (concurrency > 1 ? " · " + concurrency + " 并发" : "")
          + (failures.length ? " · 失败 " + failures.length : "")
        )
      }
    }

    try {
      await Promise.all(Array.from({ length: workerCount }, () => worker()))
    } finally {
      ctx.signal.removeEventListener("abort", onParentAbort)
    }
    ctx.signal.throwIfAborted()
    if (fatalError) throw fatalError
  }, () => (filter ? "重跑 " : "") + workQueue.length + " 项" + (failures.length ? " · 失败 " + failures.length + " 项" : " · 全部成功"))

  failures.sort((a, b) => a.index - b.index)
  const failedItems = failures.map((f) => f.item)
  const failedIndices = failures.map((f) => f.index)
  const errors = failures.map((f) => "#" + (f.index + 1) + ": " + f.error)
  ctx.setBatchFailures?.(failedIndices)
  await ctx.step("done", () => {})
  return action({
    failedItems,
    failedIndices,
    failedCount: failures.length,
    errors,
    ...(stateBox.hasValue ? { state: structuredClone(stateBox.value), finalState: structuredClone(stateBox.value) } : {}),
  })
}

module.exports = {
  group: "流程控制",
  types,
  nodes: [
    {
      id: "flow.start", label: "开始", glyph: "play", style: "flow", mode: "action", width: 131, entry: true, workflowRole: "input",
      audit: { tier: "pure", label: "手动入口" },
      inputs: [], outputs: [done],
      steps: describe(["init", "dispatch"], ["初始化", "发出执行信号"]),
      async run(ctx) {
        const incoming = await ctx.step("init", () => {
          ctx.log("开始执行 · " + ctx.document.name)
          const raw = ctx.workflowInputs?.() ?? {}
          const outputs = {}
          for (const p of ctx.document?.inputs ?? []) {
            if (Object.prototype.hasOwnProperty.call(raw, p.id) && raw[p.id] !== undefined) {
              outputs[p.id] = raw[p.id]
            }
          }
          return outputs
        })
        await ctx.step("dispatch", () => {})
        return action(incoming)
      },
    },
    {
      id: "flow.output", label: "蓝图输出", glyph: "stop", style: "flow", mode: "action", width: 168, hidden: true, workflowRole: "output",
      audit: { tier: "pure", label: "蓝图出口" },
      inputs: [execIn], outputs: [],
      steps: describe(["exit"], ["返回蓝图输出"]),
      async run(ctx) {
        await ctx.step("exit", async () => {
          const values = {}
          for (const p of ctx.document?.outputs ?? []) {
            const val = await ctx.input(p.id)
            if (val !== undefined) values[p.id] = val
          }
          ctx.setWorkflowOutputs?.(values)
        })
        return { outputs: {}, next: null }
      },
    },
    {
      id: "flow.if", label: "条件分支", glyph: "flow", style: "flow", mode: "action", width: 172,
      audit: { tier: "pure", label: "控制流" },
      inputs: [execIn, pin("value", "条件", "Boolean")],
      outputs: [pin("true", "成立", "Exec"), pin("false", "不成立", "Exec")],
      defaults: { value: false },
      fields: [field("value", "条件", "Boolean", "select", { options: [[false, "不成立"], [true, "成立"]] })],
      steps: describe(["condition", "branch"], ["读取条件", "选择出口"]),
      async run(ctx) {
        const value = await ctx.step("condition", () => ctx.input("value"))
        const next = value ? "true" : "false"
        await ctx.step("branch", () => ctx.log("条件分支 · " + (value ? "成立" : "不成立")))
        return action({}, next)
      },
    },
    {
      id: "flow.foreach", label: "ForEach 循环", glyph: "loop", style: "flow", mode: "control", width: 196,
      audit: { tier: "pure", label: "批量循环" },
      script: { alias: "forEach", defaultOutput: "finalState" },
      inputs: [execIn, pin("items", "列表", "T[]"), pin("initialState", "初始状态", "Any")],
      outputs: [
        pin("each", "每一项", "Exec"),
        done,
        pin("item", "当前项", "T"),
        pin("index", "索引", "Number"),
        pin("state", "当前状态", "Any"),
        pin("finalState", "最终状态", "Any"),
        pin("failedItems", "失败项列表", "T[]"),
        pin("failedIndices", "失败索引", "Number[]"),
        pin("failedCount", "失败数量", "Number"),
        pin("errors", "错误列表", "Text[]"),
      ],
      defaults: { concurrency: 1, continueOnError: false },
      summary: { field: "concurrency", map: { 1: "顺序遍历", 2: "2 路并发", 3: "3 路并发", 4: "4 路并发", 8: "8 路并发", 16: "16 路并发" } },
      fields: [
        field("concurrency", "并发数", "Number", "select", {
          options: [[1, "1（顺序执行）"], [2, "2 并发"], [3, "3 并发"], [4, "4 并发"], [8, "8 并发"], [16, "16 并发"]],
        }),
        field("continueOnError", "单条失败隔离", "Boolean", "select", {
          options: [[false, "关闭（遇错中止）"], [true, "开启（隔离失败继续跑其余项）"]],
        }),
      ],
      steps: describe(["input", "loop", "done"], ["读取列表", "执行循环项", "结束循环"]),
      run: runForEach,
    },
    {
      id: "flow.loop-state", label: "更新循环状态", glyph: "loop", style: "flow", mode: "control", width: 178,
      audit: { tier: "pure", label: "循环状态" },
      script: { alias: "setLoopState", aliases: ["loopState"] },
      inputs: [execIn, pin("value", "新状态", "Any")],
      outputs: [done, pin("value", "新状态", "Any")],
      steps: describe(["update"], ["更新当前循环状态"]),
      async run(ctx) {
        const value = await ctx.step("update", async () => {
          const next = await ctx.input("value")
          ctx.setLoopState(next)
          return next
        })
        return action(value !== undefined ? { value } : {})
      },
    },
    {
      id: "flow.break", label: "Break", glyph: "stop", style: "flow", mode: "control", width: 150,
      audit: { tier: "pure", label: "控制流" },
      script: { alias: "break" },
      inputs: [execIn], outputs: [],
      steps: describe(["stop"], ["结束当前循环"]),
      async run(ctx) { await ctx.step("stop", () => {}); ctx.break() },
    },
    {
      id: "flow.pause", label: "人工核查", glyph: "pause", style: "flow", mode: "action", width: 192,
      audit: { tier: "gate", label: "人工核查" },
      script: { alias: "pause", defaultOutput: "value", paramAliases: { message: "note" } },
      inputs: [execIn, pin("data", "核查数据", "T"), pin("note", "核查说明", "Text")],
      outputs: [pin("approved", "通过", "Exec"), pin("rejected", "驳回", "Exec"), pin("value", "核查数据", "T"), pin("comment", "核查备注", "Text")],
      defaults: { note: "请核查上游结果，确认无误后继续执行。" },
      summary: { field: "note" },
      fields: [field("note", "核查说明", "Text", "textarea")],
      steps: describe(["collect", "review", "proceed"], ["收集核查数据", "等待人工确认", "恢复流转"]),
      async run(ctx) {
        const editableTypes = new Set(["Text", "Number", "Boolean", "JSON", "Record", "Record[]", "XML"])
        const collected = await ctx.step("collect", async () => {
          const data = await ctx.input("data")
          const note = (await ctx.input("note")) || configs(ctx, "note", "")
          const dataType = ctx.portType("in", "data")
          return { data, note, dataType }
        }, ({ data }) => data !== undefined ? "已捕获上游数据" : "无附加数据")
        const decision = await ctx.step("review", () => ctx.pause({
          reason: "gate",
          title: "人工核查 · " + (ctx.node.name || "人工核查"),
          note: collected.note,
          data: collected.data,
          dataType: collected.dataType,
          editable: collected.data !== undefined && (
            typeof ctx.isTypeEditable === "function"
              ? ctx.isTypeEditable(collected.dataType)
              : editableTypes.has(collected.dataType)
          ),
          hasRejectBranch: ctx.hasOutputEdge("rejected"),
        }), (result) => result.action === "reject" ? "人工驳回" : "人工通过")
        await ctx.step("proceed", () => {})
        if (decision.action === "reject") {
          if (!ctx.hasOutputEdge("rejected")) {
            throw new Error("人工核查已驳回" + (decision.comment ? "：" + decision.comment : ""))
          }
          const outputs = { comment: decision.comment }
          if (collected.data !== undefined) outputs.value = collected.data
          return action(outputs, "rejected")
        }
        const outputs = { comment: decision.comment }
        if (decision.value !== undefined) outputs.value = decision.value
        return action(outputs, "approved")
      },
    },
    {
      id: "flow.sequence", label: "顺序执行", glyph: "flow", style: "flow", mode: "control", width: 168,
      audit: { tier: "pure", label: "控制流" },
      script: { alias: "sequence" },
      inputs: [execIn],
      outputs: [pin("then0", "步骤 1", "Exec"), pin("then1", "步骤 2", "Exec"), pin("then2", "步骤 3", "Exec")],
      steps: describe(["seq"], ["按顺序触发分支"]),
      async run(ctx) {
        await ctx.step("seq", async (report) => {
          for (const [index, exit] of ["then0", "then1", "then2"].entries()) {
            if (!ctx.hasOutputEdge(exit)) continue
            report("执行步骤 " + (index + 1))
            await ctx.dispatch(exit)
          }
        })
        return { outputs: {}, next: null }
      },
    },
    {
      id: "flow.parallel", label: "并行执行", glyph: "flow", style: "flow", mode: "control", width: 192,
      audit: { tier: "pure", label: "并发控制" },
      script: { alias: "parallel" },
      inputs: [execIn],
      outputs: [
        pin("branch0", "并行 1", "Exec"),
        pin("branch1", "并行 2", "Exec"),
        pin("branch2", "并行 3", "Exec"),
        pin("done", "汇合完成", "Exec"),
        pin("failed", "失败", "Exec"),
        pin("errors", "错误列表", "Text[]"),
        pin("error", "错误信息", "Text"),
      ],
      defaults: { failureMode: "fail-fast" },
      summary: { field: "failureMode", map: { "fail-fast": "并行 · 遇错中止", "settle-all": "并行 · 全部结束" } },
      fields: [
        field("failureMode", "失败策略", "Text", "select", {
          options: [
            ["fail-fast", "任一失败即中止（fail-fast）"],
            ["settle-all", "等待全部完成并收集错误（settle-all）"],
          ],
        }),
      ],
      steps: describe(["parallel", "join"], ["并发执行各分支", "汇合结果"]),
      async run(ctx) {
        const failureMode = configs(ctx, "failureMode", "fail-fast")
        const failFast = failureMode !== "settle-all"
        const exits = ["branch0", "branch1", "branch2"].filter((exit) => ctx.hasOutputEdge(exit))
        const outcome = await ctx.step("parallel", async (report) => {
          if (!exits.length) {
            report("未连接并行分支")
            return { ok: true, errors: [] }
          }
          report("启动 " + exits.length + " 路并行分支")
          return ctx.parallel(exits, { failFast })
        }, (res) => res.ok ? exits.length + " 路全部完成" : "失败 " + res.errors.length + " 路")
        await ctx.step("join", () => {})
        if (outcome.ok) return action({ errors: [] }, "done")
        const errorList = outcome.errors.map((err) => err.exit + ": " + err.message)
        const summary = errorList.join("；")
        if (ctx.hasOutputEdge("failed")) {
          return action({ errors: errorList, error: summary }, "failed")
        }
        throw new Error("并行分支失败：" + summary)
      },
    },
    {
      id: "flow.for-range", label: "次数循环", glyph: "loop", style: "flow", mode: "control", width: 184,
      audit: { tier: "pure", label: "次数循环" },
      script: { alias: "forRange", defaultOutput: "finalState" },
      inputs: [execIn, pin("start", "起始", "Number"), pin("end", "结束(不含)", "Number"), pin("step", "步长", "Number"), pin("initialState", "初始状态", "Any")],
      outputs: [pin("each", "每次", "Exec"), done, pin("index", "当前值", "Number"), pin("state", "当前状态", "Any"), pin("finalState", "最终状态", "Any")],
      defaults: { start: 0, end: 5, step: 1 },
      summary: { field: "end", fallback: "范围循环" },
      fields: [field("start", "起始", "Number"), field("end", "结束(不含)", "Number"), field("step", "步长", "Number")],
      steps: describe(["loop", "done"], ["按范围循环", "结束循环"]),
      async run(ctx) {
        const start = Number((await ctx.input("start")) ?? configs(ctx, "start", 0))
        const end = Number((await ctx.input("end")) ?? configs(ctx, "end", 5))
        const step = Number((await ctx.input("step")) ?? configs(ctx, "step", 1))
        if (!Number.isFinite(step) || step === 0) throw new Error("步长不能为 0")
        const initialState = await ctx.input("initialState")
        const tracksState = initialState !== undefined || ctx.isOutputConnected?.("state") || ctx.isOutputConnected?.("finalState")
        const stateBox = {
          hasValue: tracksState,
          value: initialState !== undefined ? structuredClone(initialState) : (tracksState ? null : undefined),
        }
        await ctx.step("loop", async (report) => {
          let count = 0
          for (let value = start; step > 0 ? value < end : value > end; value += step) {
            if (++count > 5000) throw new Error("次数循环超过单次上限 (5000)")
            report("当前值 " + value)
            const iterOut = { index: value, ...(stateBox.hasValue ? { state: structuredClone(stateBox.value) } : {}) }
            if (!await ctx.loop("each", value, iterOut, stateBox)) break
          }
        })
        await ctx.step("done", () => {})
        return action(stateBox.hasValue ? { state: structuredClone(stateBox.value), finalState: structuredClone(stateBox.value) } : {})
      },
    },
    {
      id: "flow.delay", label: "延时等待", glyph: "pause", style: "flow", mode: "action", width: 168,
      audit: { tier: "pure", label: "控制流" },
      script: { alias: "delay" },
      inputs: [execIn, pin("ms", "毫秒", "Number")],
      outputs: [done],
      defaults: { ms: 1000 },
      summary: { field: "ms", fallback: "延时" },
      fields: [field("ms", "等待时长 (ms)", "Number")],
      steps: describe(["wait"], ["等待延时"]),
      async run(ctx) {
        const ms = Math.max(0, Number((await ctx.input("ms")) ?? configs(ctx, "ms", 1000)))
        await ctx.step("wait", async () => {
          if (ctx.services.sleep) await ctx.services.sleep(ms, ctx.signal)
          else await new Promise((resolve) => setTimeout(resolve, ms))
        }, () => ms + " ms")
        return action()
      },
    },
    {
      id: "flow.retry", label: "失败重试", glyph: "loop", style: "flow", mode: "control", width: 186,
      audit: { tier: "pure", label: "重试控制" },
      script: { alias: "retry" },
      inputs: [execIn, pin("maxAttempts", "最大次数", "Number"), pin("delayMs", "间隔(ms)", "Number")],
      outputs: [pin("try", "尝试执行", "Exec"), done, pin("failed", "最终失败", "Exec"), pin("attempt", "当前次数", "Number"), pin("error", "错误信息", "Text")],
      defaults: { maxAttempts: 3, delayMs: 500 },
      summary: { field: "maxAttempts", fallback: "失败重试" },
      fields: [field("maxAttempts", "最大尝试次数", "Number"), field("delayMs", "失败后等待 (ms)", "Number")],
      steps: describe(["retry"], ["尝试执行与重试"]),
      async run(ctx) {
        const maxAttempts = Math.max(1, Math.min(20, Math.floor(Number((await ctx.input("maxAttempts")) ?? configs(ctx, "maxAttempts", 3)))))
        const delayMs = Math.max(0, Number((await ctx.input("delayMs")) ?? configs(ctx, "delayMs", 500)))
        let lastError = null
        let succeeded = false
        let finalAttempt = 0
        await ctx.step("retry", async (report) => {
          for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            finalAttempt = attempt
            report("第 " + attempt + " / " + maxAttempts + " 次尝试")
            const outcome = await ctx.tryBranch("try", attempt, { attempt })
            if (outcome.ok) { succeeded = true; return }
            lastError = outcome.error
            ctx.log("第 " + attempt + " 次尝试失败：" + lastError.message, "warn")
            if (attempt < maxAttempts && delayMs > 0) {
              if (ctx.services.sleep) await ctx.services.sleep(delayMs, ctx.signal)
            }
          }
        }, () => succeeded ? "第 " + finalAttempt + " 次成功" : "全部 " + maxAttempts + " 次失败")
        if (succeeded) return action({ attempt: finalAttempt }, "done")
        if (ctx.hasOutputEdge("failed")) return action({ attempt: finalAttempt, error: lastError?.message ?? "重试失败" }, "failed")
        throw lastError ?? new Error("重试失败")
      },
    },
    {
      id: "flow.catch", label: "捕获异常", glyph: "flow", style: "flow", mode: "action", width: 172,
      audit: { tier: "pure", label: "异常汇合" },
      script: { alias: "catchError", defaultOutput: "error" },
      inputs: [execIn],
      outputs: [done, pin("error", "错误信息", "Text")],
      steps: describe(["catch"], ["捕获失败分支错误"]),
      async run(ctx) {
        const error = await ctx.step("catch", () => String(ctx.getCaughtError?.() ?? ""), (msg) => msg ? msg.slice(0, 60) : "无错误信息")
        return action({ error })
      },
    },
    {
      id: "flow.subgraph", label: "子蓝图调用", glyph: "grid", style: "flow", mode: "action", width: 196, hidden: true, subgraphRole: "call",
      audit: { tier: "pure", label: "子蓝图" },
      script: { alias: "call" },
      inputs: [execIn], outputs: [done, pin("failed", "失败", "Exec"), pin("error", "错误信息", "Text")],
      defaults: { subgraphId: "" },
      summary: { field: "subgraphId", fallback: "选择子蓝图" },
      fields: [field("subgraphId", "子蓝图 ID", "Text", "text")],
      steps: describe(["call"], ["执行子蓝图"]),
      async run(ctx) {
        const sgId = configs(ctx, "subgraphId", "")
        if (!sgId) throw new Error("请先为「子蓝图调用」选择子蓝图 ID")
        const sg = (ctx.document.subgraphs ?? []).find((item) => item.id === sgId)
        if (!sg) throw new Error("找不到子蓝图：" + sgId)
        const inputValues = {}
        for (const p of sg.inputs ?? []) inputValues[p.id] = await ctx.input(p.id)
        const outputs = await ctx.step("call", () => ctx.runSubgraph(sgId, inputValues), () => sg.name)
        return action(outputs)
      },
    },
    {
      id: "subgraph.input", label: "子蓝图输入", glyph: "play", style: "flow", mode: "action", width: 168, entry: true, hidden: true, subgraphRole: "input",
      audit: { tier: "pure", label: "子图入口" },
      inputs: [], outputs: [done],
      steps: describe(["enter"], ["接收子蓝图输入"]),
      async run(ctx) {
        const outputs = await ctx.step("enter", () => ctx.subgraphInputs())
        return action(outputs)
      },
    },
    {
      id: "subgraph.output", label: "子蓝图输出", glyph: "stop", style: "flow", mode: "action", width: 168, hidden: true, subgraphRole: "output",
      audit: { tier: "pure", label: "子图出口" },
      inputs: [execIn], outputs: [],
      steps: describe(["exit"], ["返回子蓝图输出"]),
      async run(ctx) {
        await ctx.step("exit", async () => {
          const values = {}
          for (const p of ctx.subgraph?.outputs ?? []) values[p.id] = await ctx.input(p.id)
          ctx.setSubgraphOutputs(values)
        })
        return { outputs: {}, next: null }
      },
    },
  ],
}
