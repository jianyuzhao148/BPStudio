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
  await ctx.step("loop", async (report) => {
    for (const [index, item] of items.entries()) {
      report("第 " + (index + 1) + " / " + items.length + " 项")
      if (!await ctx.loop("each", index, { item, index })) break
    }
  })
  await ctx.step("done", () => {})
  return action()
}

const flow = {
  group: "流程控制",
  types,
  nodes: [
    {
      id: "flow.start", label: "开始", glyph: "play", style: "flow", mode: "action", width: 131, entry: true,
      inputs: [], outputs: [done],
      steps: describe(["init", "dispatch"], ["初始化", "发出执行信号"]),
      async run(ctx) {
        await ctx.step("init", () => ctx.log("开始执行 · " + ctx.document.name))
        await ctx.step("dispatch", () => {})
        return action()
      },
    },
    {
      id: "flow.if", label: "条件分支", glyph: "flow", style: "flow", mode: "action", width: 172,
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
      id: "flow.foreach", label: "ForEach 循环", glyph: "loop", style: "flow", mode: "control", width: 186,
      inputs: [execIn, pin("items", "列表", "T[]")],
      outputs: [pin("each", "每一项", "Exec"), done, pin("item", "当前项", "T"), pin("index", "索引", "Number")],
      steps: describe(["input", "loop", "done"], ["读取列表", "逐项执行", "结束循环"]),
      run: runForEach,
    },
    {
      id: "flow.foreach-records", label: "ForEach 数据行", glyph: "loop", style: "flow", mode: "control", width: 190, hidden: true,
      inputs: [execIn, pin("items", "数据行", "Record[]")],
      outputs: [pin("each", "每一行", "Exec"), done, pin("item", "当前行", "Record"), pin("index", "索引", "Number")],
      steps: describe(["input", "loop", "done"], ["读取数据行", "逐行执行", "结束循环"]),
      run: runForEach,
    },
    {
      id: "flow.break", label: "Break", glyph: "stop", style: "flow", mode: "control", width: 150,
      inputs: [execIn], outputs: [],
      steps: describe(["stop"], ["结束当前循环"]),
      async run(ctx) { await ctx.step("stop", () => {}); ctx.break() },
    },
    {
      id: "flow.pause", label: "人工核查", glyph: "pause", style: "flow", mode: "action", width: 192,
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
          editable: collected.data !== undefined && editableTypes.has(collected.dataType),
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
      id: "flow.for-range", label: "次数循环", glyph: "loop", style: "flow", mode: "control", width: 184,
      inputs: [execIn, pin("start", "起始", "Number"), pin("end", "结束(不含)", "Number"), pin("step", "步长", "Number")],
      outputs: [pin("each", "每次", "Exec"), done, pin("index", "当前值", "Number")],
      defaults: { start: 0, end: 5, step: 1 },
      summary: { field: "end", fallback: "范围循环" },
      fields: [field("start", "起始", "Number"), field("end", "结束(不含)", "Number"), field("step", "步长", "Number")],
      steps: describe(["loop", "done"], ["按范围循环", "结束循环"]),
      async run(ctx) {
        const start = Number((await ctx.input("start")) ?? configs(ctx, "start", 0))
        const end = Number((await ctx.input("end")) ?? configs(ctx, "end", 5))
        const step = Number((await ctx.input("step")) ?? configs(ctx, "step", 1))
        if (!Number.isFinite(step) || step === 0) throw new Error("步长不能为 0")
        await ctx.step("loop", async (report) => {
          let count = 0
          for (let value = start; step > 0 ? value < end : value > end; value += step) {
            if (++count > 5000) throw new Error("次数循环超过单次上限 (5000)")
            report("当前值 " + value)
            if (!await ctx.loop("each", value, { index: value })) break
          }
        })
        await ctx.step("done", () => {})
        return action()
      },
    },
    {
      id: "flow.delay", label: "延时等待", glyph: "pause", style: "flow", mode: "action", width: 168,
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
      id: "flow.subgraph", label: "子蓝图调用", glyph: "grid", style: "flow", mode: "action", width: 196, subgraphRole: "call",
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
      inputs: [], outputs: [done],
      steps: describe(["enter"], ["接收子蓝图输入"]),
      async run(ctx) {
        const outputs = await ctx.step("enter", () => ctx.subgraphInputs())
        return action(outputs)
      },
    },
    {
      id: "subgraph.output", label: "子蓝图输出", glyph: "stop", style: "flow", mode: "action", width: 168, hidden: true, subgraphRole: "output",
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

function migrateImageList(node, doc) {
  const input = doc.edges.filter((edge) => edge?.to?.nodeId === node.id && ["first", "second"].includes(edge.to.pinId))
  const incoming = ["first", "second"].flatMap((id) => input.filter((edge) => edge.to.pinId === id))
  doc.edges = doc.edges.filter((edge) => !input.includes(edge))
  for (const edge of incoming) {
    if (doc.edges.some((other) => other?.to?.nodeId === node.id && other.to.pinId === "images"
        && other?.from?.nodeId === edge.from?.nodeId && other.from.pinId === edge.from.pinId)) continue
    doc.edges.push({ ...edge, to: { nodeId: node.id, pinId: "images" } })
  }
}

const data = {
  group: "数据与运算",
  nodes: [
    {
      id: "data.list", label: "组装列表", glyph: "list", style: "data", mode: "pure", width: 168, version: 2,
      inputs: [pin("images", "元素", "T", true)],
      outputs: [pin("items", "列表", "T[]")],
      steps: describe(["read", "list"], ["读取输入元素", "组装列表"]),
      migrations: { 1: migrateImageList },
      async run(ctx) {
        const values = await ctx.step("read", () => ctx.input("images"))
        const items = await ctx.step("list", () => values.filter((value) => value !== undefined), (result) => result.length + " 项")
        return { outputs: { items } }
      },
    },
    {
      id: "data.add", label: "二元运算", glyph: "math", style: "data", mode: "pure", width: 164,
      inputs: [pin("a", "A", "Number"), pin("b", "B", "Number")],
      outputs: [pin("value", "结果", "Number")],
      defaults: { op: "+", a: 0, b: 0 },
      summary: { field: "op", map: { "+": "A + B", "-": "A - B", "*": "A × B", "/": "A ÷ B", "%": "A % B", min: "min(A, B)", max: "max(A, B)" } },
      fields: [
        field("op", "运算符", "Text", "select", { options: [["+", "加法 (+)"], ["-", "减法 (-)"], ["*", "乘法 (×)"], ["/", "除法 (÷)"], ["%", "取模 (%)"], ["min", "最小值"], ["max", "最大值"]] }),
        field("a", "A", "Number"),
        field("b", "B", "Number"),
      ],
      steps: describe(["read", "add"], ["读取操作数", "计算结果"]),
      async run(ctx) {
        const [a, b] = await ctx.step("read", async () => [await ctx.input("a"), await ctx.input("b")])
        const op = configs(ctx, "op", "+")
        const value = await ctx.step("add", () => {
          if (op === "+") return a + b
          if (op === "-") return a - b
          if (op === "*") return a * b
          if (op === "/") { if (b === 0) throw new Error("除数不能为 0"); return a / b }
          if (op === "%") { if (b === 0) throw new Error("取模除数不能为 0"); return a % b }
          if (op === "min") return Math.min(a, b)
          if (op === "max") return Math.max(a, b)
          throw new Error("不支持的运算符：" + op)
        }, (result) => String(result))
        return { outputs: { value } }
      },
    },
    {
      id: "data.greater", label: "数值比较", glyph: "math", style: "data", mode: "pure", width: 164,
      inputs: [pin("a", "A", "Number"), pin("b", "B", "Number")],
      outputs: [pin("value", "结果", "Boolean")],
      defaults: { op: ">", a: 0, b: 0 },
      summary: { field: "op", map: { ">": "A > B", ">=": "A ≥ B", "<": "A < B", "<=": "A ≤ B", "==": "A = B", "!=": "A ≠ B" } },
      fields: [
        field("op", "比较方式", "Text", "select", { options: [[">", "大于 (>)"], [">=", "大于等于 (≥)"], ["<", "小于 (<)"], ["<=", "小于等于 (≤)"], ["==", "等于 (=)"], ["!=", "不等于 (≠)"]] }),
        field("a", "A", "Number"),
        field("b", "B", "Number"),
      ],
      steps: describe(["compare"], ["比较数值"]),
      async run(ctx) {
        const op = configs(ctx, "op", ">")
        const value = await ctx.step("compare", async () => {
          const [a, b] = [await ctx.input("a"), await ctx.input("b")]
          if (op === ">") return a > b
          if (op === ">=") return a >= b
          if (op === "<") return a < b
          if (op === "<=") return a <= b
          if (op === "==") return a === b
          if (op === "!=") return a !== b
          throw new Error("不支持的比较方式：" + op)
        }, (result) => result ? "成立" : "不成立")
        return { outputs: { value } }
      },
    },
    {
      id: "data.column", label: "取数值字段", glyph: "table", style: "data", mode: "pure", width: 174,
      inputs: [pin("record", "当前行", "Record")],
      outputs: [pin("value", "结果", "Number")],
      defaults: { field: "库存" },
      summary: { field: "field" },
      fields: [field("field", "字段名")],
      steps: describe(["column"], ["读取字段"]),
      async run(ctx) {
        const value = await ctx.step("column", async () => {
          const number = Number((await ctx.input("record"))?.[configs(ctx, "field", "库存")])
          if (!Number.isFinite(number)) throw new Error("字段缺失或无法转换为数值")
          return number
        })
        return { outputs: { value } }
      },
    },
  ],
}

const files = {
  group: "文件与格式",
  nodes: [
    {
      id: "file.image", label: "读取图片", glyph: "image", style: "file", mode: "pure", width: 172,
      inputs: [], outputs: [pin("image", "图片", "Image")],
      defaults: { filename: "" },
      summary: { field: "filename" },
      fields: [field("filename", "图片路径", "Text", "file")],
      fileImport: { field: "filename", extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp", "svg", "tiff", "tif", "avif", "heic", "heif", "ico"] },
      steps: describe(["path", "reference"], ["解析文件名", "准备图片引用"]),
      async run(ctx) {
        const path = await ctx.step("path", () => configs(ctx, "filename", ""), (value) => value || "未设置文件")
        const image = await ctx.step("reference", () => ctx.services.image(path))
        return { outputs: { image } }
      },
    },
    {
      id: "file.save-image", label: "保存图片", glyph: "image", style: "file", mode: "action", width: 172,
      inputs: [execIn, pin("image", "图片", "Image"), pin("path", "路径", "Text")],
      outputs: [done, pin("saved", "已保存", "Image")],
      defaults: { path: "output.png" },
      summary: { field: "path" },
      fields: [field("path", "输出路径")],
      steps: describe(["input", "write"], ["读取图片引用", "保存图片文件"]),
      async run(ctx) {
        const image = await ctx.step("input", async () => {
          const value = await ctx.input("image")
          if (!value) throw new Error("保存图片需要连接图片输入")
          return value
        })
        const path = (await ctx.input("path")) || configs(ctx, "path", "output.png")
        const saved = await ctx.step("write", async () => {
          const output = await ctx.services.saveImage(image, path, ctx.signal)
          ctx.log("保存图片" + (ctx.services.demo ? "（演示）" : "") + " · " + output.path)
          return output
        }, (result) => result.path)
        return action({ saved })
      },
    },
    {
      id: "file.read", label: "读取文本", glyph: "file", style: "file", mode: "action", width: 168,
      inputs: [execIn, pin("path", "路径", "Text")],
      outputs: [done, pin("text", "正文", "Text")],
      summary: { field: "path" },
      fields: [field("path", "文件路径", "Text", "file")],
      fileImport: { field: "path", extensions: ["txt", "md", "markdown", "log", "csv", "tsv", "yaml", "yml", "toml", "ini"] },
      steps: describe(["read"], ["读取文本"]),
      async run(ctx) {
        const text = await ctx.step("read", async () => ctx.services.readText(await ctx.input("path")), (value) => value.length + " 字符")
        return action({ text })
      },
    },
    {
      id: "file.write", label: "写入文本", glyph: "file", style: "file", mode: "action", width: 168,
      inputs: [execIn, pin("text", "内容", "Text")],
      outputs: [done],
      defaults: { filename: "compare-report.md" },
      summary: { field: "filename" },
      fields: [field("filename", "输出路径"), field("text", "写入内容", "Text", "textarea")],
      steps: describe(["input", "write"], ["检查文本输入", "写入文本文件"]),
      async run(ctx) {
        const text = await ctx.step("input", async () => {
          const value = await ctx.input("text")
          if (typeof value !== "string") throw new Error("写入文本需要连接文本输入")
          return value
        }, (value) => value.length + " 字符")
        const path = configs(ctx, "filename", "compare-report.md")
        await ctx.step("write", async () => {
          await ctx.services.writeText(path, text, ctx.signal)
          ctx.log("写入文本" + (ctx.services.demo ? "（演示）" : "") + " · " + path)
        }, () => path)
        return action()
      },
    },
    {
      id: "file.json", label: "读取 JSON", glyph: "code", style: "xml", mode: "action", width: 168,
      inputs: [execIn, pin("path", "路径", "Text")],
      outputs: [done, pin("document", "文档", "JSON")],
      summary: { field: "path" },
      fields: [field("path", "JSON 路径", "Text", "file")],
      fileImport: { field: "path", extensions: ["json"] },
      steps: describe(["read"], ["读取并解析 JSON"]),
      async run(ctx) {
        const document = await ctx.step("read", async () => JSON.parse((await ctx.services.readText(await ctx.input("path"))).replace(/^\uFEFF/, "")))
        return action({ document })
      },
    },
    {
      id: "file.write-json", label: "写入 JSON", glyph: "code", style: "xml", mode: "action", width: 168,
      inputs: [execIn, pin("document", "文档", "JSON"), pin("path", "路径", "Text")],
      outputs: [done],
      defaults: { path: "output.json" },
      summary: { field: "path" },
      fields: [field("path", "输出路径")],
      steps: describe(["write"], ["格式化并保存 JSON"]),
      async run(ctx) {
        const document = await ctx.input("document")
        const path = (await ctx.input("path")) || configs(ctx, "path", "output.json")
        await ctx.step("write", async () => {
          await ctx.services.writeText(path, JSON.stringify(document, null, 2), ctx.signal)
          ctx.log("写入 JSON" + (ctx.services.demo ? "（演示）" : "") + " · " + path)
        }, () => path)
        return action()
      },
    },
    {
      id: "excel.read", label: "读取 Excel", glyph: "table", style: "excel", mode: "action", width: 168,
      inputs: [execIn, pin("path", "路径", "Text")],
      outputs: [done, pin("rows", "数据行", "Record[]")],
      defaults: { path: "data.xlsx" },
      summary: { field: "path" },
      fields: [field("path", "工作簿路径", "Text", "file")],
      fileImport: { field: "path", extensions: ["xlsx", "xlsm"] },
      steps: describe(["path", "read"], ["解析工作簿路径", "读取表头和数据行"]),
      async run(ctx) {
        const path = await ctx.step("path", () => ctx.input("path"), (value) => value)
        const rows = await ctx.step("read", () => ctx.services.readExcel(path), (value) => value.length + " 行")
        return action({ rows })
      },
    },
    {
      id: "excel.write", label: "写入 Excel", glyph: "table", style: "excel", mode: "action", width: 168,
      inputs: [execIn, pin("rows", "数据行", "Record[]"), pin("path", "路径", "Text")],
      outputs: [done],
      defaults: { path: "output.xlsx" },
      summary: { field: "path" },
      fields: [field("path", "输出工作簿路径")],
      steps: describe(["input", "write"], ["校验数据行", "写入工作簿"]),
      async run(ctx) {
        const rows = await ctx.step("input", async () => (await ctx.input("rows")) ?? [], (value) => value.length + " 行")
        const path = (await ctx.input("path")) || configs(ctx, "path", "output.xlsx")
        await ctx.step("write", async () => {
          await ctx.services.writeExcel(path, rows, ctx.signal)
          ctx.log("写入 Excel" + (ctx.services.demo ? "（演示）" : "") + " · " + path)
        }, () => path)
        return action()
      },
    },
    {
      id: "xml.load", label: "加载 XML", glyph: "code", style: "xml", mode: "action", width: 168,
      inputs: [execIn, pin("path", "路径", "Text")],
      outputs: [done, pin("document", "文档", "XML")],
      defaults: { path: "document.xml" },
      summary: { field: "path" },
      fields: [field("path", "XML 路径", "Text", "file")],
      fileImport: { field: "path", extensions: ["xml"] },
      steps: describe(["path", "parse"], ["解析文件路径", "解析 XML 文档"]),
      async run(ctx) {
        const path = await ctx.step("path", () => ctx.input("path"), (value) => value)
        const document = await ctx.step("parse", () => ctx.services.readXml(path))
        return action({ document })
      },
    },
    {
      id: "xml.save", label: "保存 XML", glyph: "code", style: "xml", mode: "action", width: 168,
      inputs: [execIn, pin("document", "文档", "XML")],
      outputs: [done],
      defaults: { path: "output.xml" },
      summary: { field: "path" },
      fields: [field("path", "输出路径")],
      steps: describe(["write"], ["保存 XML"]),
      async run(ctx) {
        await ctx.step("write", async () => ctx.services.writeXml(configs(ctx, "path", "output.xml"), await ctx.input("document"), ctx.signal))
        return action()
      },
    },
    {
      id: "file.reference", label: "文件引用", glyph: "file", style: "file", mode: "pure", width: 168,
      inputs: [], outputs: [pin("file", "文件", "File")],
      summary: { field: "path" },
      fields: [field("path", "文件路径", "Text", "file")],
      fileImport: { field: "path", fallback: true },
      steps: describe(["reference"], ["准备文件引用"]),
      async run(ctx) {
        const file = await ctx.step("reference", () => ctx.services.file(configs(ctx, "path", "")))
        return { outputs: { file } }
      },
    },
  ],
}

const agents = {
  group: "AI 与自动化",
  nodes: [
    {
      id: "ai.agent", label: "AI Agent", glyph: "agent", style: "agent", mode: "action", width: 214, dynamicInputs: true,
      inputs: [execIn, pin("prompt", "提示词", "Text"), pin("images", "图片", "Image[]"), pin("context", "上下文", "JSON")],
      outputs: [
        done,
        pin("failed", "失败", "Exec"),
        pin("response", "响应文本", "Text"),
        pin("trace", "执行轨迹", "JSON"),
        pin("error", "错误信息", "Text"),
      ],
      defaults: {
        agentId: "agent-codex",
        agentName: "Codex 代码助手",
        provider: "codex",
        model: "",
        systemPrompt: "",
        skills: [],
        mcpServers: [],
        maxSteps: 8,
        prompt: "",
      },
      summary: { field: "agentName", fallback: "AI Agent" },
      fields: [
        field("agentId", "Agent 配置", "Text", "agent-profile"),
        field("provider", "底层模型服务", "Text", "select", {
          when: ["agentId", "inline"],
          options: [
            ["codex", "OpenAI / Codex"],
            ["deepseek", "DeepSeek"],
            ["anthropic", "Anthropic Claude"],
            ["custom", "自定义 OpenAI 兼容"],
          ],
        }),
        field("model", "覆盖模型 ID（可选）", "Text", "text"),
        field("systemPrompt", "附加系统提示词", "Text", "textarea"),
        field("skills", "附加 Skills", "JSON", "skill-picker"),
        field("mcpServers", "附加 MCP 服务", "JSON", "mcp-picker"),
        field("prompt", "提示词", "Text", "textarea"),
        field("images", "图片输入", "Image[]", "linked"),
        field("context", "上下文数据", "JSON", "linked"),
      ],
      steps: describe(["prepare", "capabilities", "invoke", "publish"], ["收集输入与配置", "装配 Skills 与 MCP", "推理与工具循环", "输出响应与轨迹"]),
      async run(ctx) {
        const request = await ctx.step("prepare", async () => {
          const prompt = await ctx.input("prompt")
          if (!prompt?.trim()) throw new Error("AI Agent 缺少提示词")
          const images = (await ctx.input("images")) ?? []
          const context = await ctx.input("context")
          const extras = {}
          for (const port of ctx.node.custom) extras[port.id] = await ctx.input(port.id)
          const cfg = ctx.node.config
          const inline = cfg.agentId === "inline"
          return {
            agentId: inline ? "inline" : (cfg.agentId || undefined),
            provider: inline ? (cfg.provider || "codex") : undefined,
            model: cfg.model?.trim() || undefined,
            systemPrompt: cfg.systemPrompt || undefined,
            skills: Array.isArray(cfg.skills) ? cfg.skills : [],
            mcpServers: Array.isArray(cfg.mcpServers) ? cfg.mcpServers : [],
            maxSteps: cfg.maxSteps ?? 8,
            prompt,
            images,
            context,
            extras,
          }
        }, (value) => "提示词 " + value.prompt.length + " 字符 · " + value.images.length + " 张图片")

        let capabilitySummary = ""
        await ctx.step("capabilities", () => {
          if (!ctx.services.agents?.run) throw new Error("宿主尚未配置统一 Agent 运行时")
          const plan = ctx.services.agents.resolvePlan?.(request)
          capabilitySummary = plan
            ? plan.agentName + " (" + plan.providerId + ") · " + plan.skillIds.length + " Skills · " + plan.mcpServerIds.length + " MCP"
            : "准备完成"
        }, () => capabilitySummary)

        const result = await ctx.step("invoke", (report) => ctx.services.agents.run(request, ctx.signal, {
          report,
          log: ctx.log,
          onSkills: (list) => { if (list.length) report("已加载 " + list.length + " 个 Skill") },
          onMcpReady: ({ servers, tools }) => { if (servers.length) report("已连接 " + servers.length + " 个 MCP · " + tools.length + " 工具") },
        }), (out) => (out.trace?.turns ?? 1) + " 轮推理 · " + (out.trace?.toolCalls?.length ?? 0) + " 次工具调用")

        await ctx.step("publish", () => ctx.log((result.trace?.agentName || "AI Agent") + " · " + result.response))
        return action({ response: result.response, trace: result.trace ?? {} })
      },
    },
    {
      id: "openai.codex-agent", label: "CodexAgent", glyph: "agent", style: "agent", mode: "action", width: 207, dynamicInputs: true,
      inputs: [execIn, pin("prompt", "提示词", "Text"), pin("images", "图片", "Image[]")],
      outputs: [done, pin("failed", "失败", "Exec"), pin("response", "响应文本", "Text"), pin("error", "错误信息", "Text")],
      defaults: { prompt: "", model: "default", skills: [], mcpServers: [] },
      summary: { field: "model", map: { default: "宿主默认模型", custom: { field: "modelId", fallback: "自定义模型" } } },
      fields: [
        field("prompt", "提示词", "Text", "textarea"),
        field("images", "图片输入", "Image[]", "linked"),
        field("model", "模型", "Text", "select", { options: [["default", "使用宿主默认模型"], ["custom", "自定义模型"]] }),
        field("modelId", "模型 ID", "Text", "text", { when: ["model", "custom"] }),
        field("skills", "挂载 Skills", "JSON", "skill-picker"),
        field("mcpServers", "挂载 MCP 服务", "JSON", "mcp-picker"),
      ],
      steps: describe(["prepare", "request", "invoke", "publish"], ["收集输入", "组装请求", "调用模型服务", "输出响应文本"]),
      async run(ctx) {
        const request = await ctx.step("prepare", async () => {
          const prompt = await ctx.input("prompt")
          if (!prompt?.trim()) throw new Error("CodexAgent 缺少提示词")
          const images = (await ctx.input("images")) ?? []
          const extras = {}
          for (const port of ctx.node.custom) extras[port.id] = await ctx.input(port.id)
          const skills = Array.isArray(ctx.node.config.skills) ? ctx.node.config.skills : []
          const mcpServers = Array.isArray(ctx.node.config.mcpServers) ? ctx.node.config.mcpServers : []
          return { prompt, images, extras, skills, mcpServers }
        }, (value) => "提示词 " + value.prompt.length + " 字符 · " + value.images.length + " 张图片")
        await ctx.step("request", () => {
          request.model = ctx.node.config.model === "custom" ? ctx.node.config.modelId : undefined
        }, () => request.model || "宿主默认模型")
        const useUnified = (request.skills.length > 0 || request.mcpServers.length > 0) && ctx.services.agents?.run
        const response = await ctx.step("invoke", async (report) => {
          if (useUnified) {
            const out = await ctx.services.agents.run({ ...request, provider: "codex" }, ctx.signal, { report, log: ctx.log })
            return out.response
          }
          return ctx.services.codex.run(request, ctx.signal, { report, log: ctx.log })
        })
        await ctx.step("publish", () => ctx.log("CodexAgent · " + response))
        return action({ response })
      },
    },
  ],
}

module.exports = { flow, data, files, agents }
