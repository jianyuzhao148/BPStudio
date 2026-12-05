"use strict"
const { asRecord, pin, field, describe } = require("../sdk/node.cjs")
const { stripFence } = require("../sdk/json-contract.cjs")

const configs = (ctx, key, fallback) => ctx.node.config[key] ?? fallback

function unescapeSeparator(value) {
  return String(value ?? "").replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\r/g, "\r")
}

function stringifyInline(value) {
  if (value === undefined || value === null) return ""
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  try { return JSON.stringify(value) } catch { return String(value) }
}

function lookupPath(root, expr) {
  const path = String(expr ?? "").trim()
  if (!path) return { found: true, value: root }
  const tokens = []
  const re = /([^.[\]]+)|\[(\d+|"[^"]*"|'[^']*')\]/g
  let match
  while ((match = re.exec(path))) {
    if (match[1] !== undefined) tokens.push(match[1])
    else {
      const raw = match[2]
      tokens.push(/^["']/.test(raw) ? raw.slice(1, -1) : Number(raw))
    }
  }
  let current = root
  for (const token of tokens) {
    if (current === null || current === undefined) return { found: false, value: undefined }
    if (Array.isArray(current) && typeof token === "number") {
      if (token < 0 || token >= current.length) return { found: false, value: undefined }
      current = current[token]
    } else if (typeof current === "object" && Object.prototype.hasOwnProperty.call(current, token)) {
      current = current[token]
    } else {
      return { found: false, value: undefined }
    }
  }
  return { found: true, value: current }
}

module.exports = {
  group: "文本与 JSON",
  nodes: [
    {
      id: "text.template", label: "文本模板", glyph: "code", style: "data", mode: "pure", width: 186, dynamicInputs: true,
      audit: { tier: "pure", label: "纯计算" },
      script: { alias: "template" },
      inputs: [pin("template", "模板", "Text"), pin("a", "a", "Any"), pin("b", "b", "Any")],
      outputs: [pin("text", "结果文本", "Text")],
      defaults: { template: "{{a}}" },
      summary: { field: "template" },
      fields: [field("template", "模板内容（支持 {{a}}、{{b}} 或自定义引脚名）", "Text", "textarea", { canvas: "text" })],
      steps: describe(["render"], ["渲染模板"]),
      async run(ctx) {
        const text = await ctx.step("render", async () => {
          const tpl = String((await ctx.input("template")) ?? configs(ctx, "template", ""))
          const vars = { a: await ctx.input("a"), b: await ctx.input("b") }
          for (const port of ctx.node.custom ?? []) {
            const val = await ctx.input(port.id)
            vars[port.id] = val
            if (port.label) vars[port.label] = val
          }
          return tpl.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (full, key) => {
            if (Object.prototype.hasOwnProperty.call(vars, key)) return stringifyInline(vars[key])
            const nested = lookupPath(vars, key)
            return nested.found ? stringifyInline(nested.value) : full
          })
        }, (out) => out.length + " 字符")
        return { outputs: { text } }
      },
    },
    {
      id: "text.regex", label: "正则处理", glyph: "code", style: "data", mode: "pure", width: 178,
      audit: { tier: "pure", label: "纯计算" },
      script: { alias: "regex", defaultOutput: "result" },
      inputs: [pin("text", "输入文本", "Text"), pin("pattern", "正则", "Text"), pin("replacement", "替换为", "Text")],
      outputs: [pin("matched", "是否匹配", "Boolean"), pin("result", "结果文本", "Text"), pin("matches", "匹配列表", "Text[]")],
      defaults: { mode: "extract", pattern: "", flags: "g", replacement: "" },
      summary: { field: "pattern", fallback: "正则提取/替换" },
      fields: [
        field("mode", "模式", "Text", "select", { options: [["extract", "提取匹配"], ["replace", "正则替换"]] }),
        field("pattern", "正则表达式", "Text", "text"),
        field("flags", "标志 (如 g, i, m)", "Text", "text"),
        field("replacement", "替换模板", "Text", "text", { when: ["mode", "replace"] }),
      ],
      steps: describe(["regex"], ["执行正则处理"]),
      async run(ctx) {
        const out = await ctx.step("regex", async () => {
          const input = String((await ctx.input("text")) ?? "")
          const pattern = String((await ctx.input("pattern")) ?? configs(ctx, "pattern", ""))
          if (!pattern) throw new Error("请填写正则表达式")
          const flags = String(configs(ctx, "flags", "g") ?? "")
          const mode = configs(ctx, "mode", "extract")
          const regex = new RegExp(pattern, flags)
          const globalRegex = new RegExp(pattern, flags.includes("g") ? flags : flags + "g")
          const found = [...input.matchAll(globalRegex)]
          const matches = found.map((item) => item[1] ?? item[0])
          if (mode === "replace") {
            const replacement = String((await ctx.input("replacement")) ?? configs(ctx, "replacement", ""))
            return { matched: found.length > 0, result: input.replace(regex, replacement), matches }
          }
          return { matched: found.length > 0, result: matches[0] ?? "", matches }
        }, (res) => res.matched ? "匹配 " + res.matches.length + " 处" : "未匹配")
        return { outputs: out }
      },
    },
    {
      id: "text.split", label: "拆分文本", glyph: "list", style: "data", mode: "pure", width: 168,
      audit: { tier: "pure", label: "纯计算" },
      script: { alias: "split" },
      inputs: [pin("text", "文本", "Text"), pin("separator", "分隔符", "Text")],
      outputs: [pin("items", "文本列表", "Text[]")],
      defaults: { separator: "\\n", trim: true },
      summary: { field: "separator" },
      fields: [
        field("separator", "分隔符（支持 \\n、\\t）", "Text", "text"),
        field("trim", "去除首尾空白并忽略空项", "Boolean", "select", { options: [[true, "是"], [false, "否"]] }),
      ],
      steps: describe(["split"], ["拆分为列表"]),
      async run(ctx) {
        const items = await ctx.step("split", async () => {
          const text = String((await ctx.input("text")) ?? "")
          const sep = unescapeSeparator((await ctx.input("separator")) ?? configs(ctx, "separator", "\\n"))
          const parts = text.split(sep)
          return configs(ctx, "trim", true) ? parts.map((item) => item.trim()).filter(Boolean) : parts
        }, (list) => list.length + " 项")
        return { outputs: { items } }
      },
    },
    {
      id: "text.join", label: "合并文本", glyph: "list", style: "data", mode: "pure", width: 168,
      audit: { tier: "pure", label: "纯计算" },
      script: { alias: "join" },
      inputs: [pin("items", "列表", "Any[]"), pin("separator", "连接符", "Text")],
      outputs: [pin("text", "结果文本", "Text")],
      defaults: { separator: "\\n" },
      summary: { field: "separator" },
      fields: [field("separator", "连接符（支持 \\n、\\t）", "Text", "text")],
      steps: describe(["join"], ["合并列表文本"]),
      async run(ctx) {
        const text = await ctx.step("join", async () => {
          const items = (await ctx.input("items")) ?? []
          const sep = unescapeSeparator((await ctx.input("separator")) ?? configs(ctx, "separator", "\\n"))
          return items.map(stringifyInline).join(sep)
        }, (out) => out.length + " 字符")
        return { outputs: { text } }
      },
    },
    {
      id: "json.get", label: "JSON 取字段", glyph: "code", style: "xml", mode: "pure", width: 180,
      audit: { tier: "pure", label: "纯计算" },
      script: { alias: "jsonGet" },
      inputs: [pin("source", "JSON / 对象", "Any"), pin("path", "字段路径", "Text")],
      outputs: [pin("value", "字段值", "Any"), pin("text", "文本值", "Text"), pin("number", "数值", "Number"), pin("found", "是否存在", "Boolean")],
      defaults: { path: "" },
      summary: { field: "path", fallback: "如 data.items[0].name" },
      fields: [field("path", "路径表达式（如 items[0].name）", "Text", "text")],
      steps: describe(["get"], ["读取字段"]),
      async run(ctx) {
        const out = await ctx.step("get", async () => {
          let source = await ctx.input("source")
          if (typeof source === "string") {
            const stripped = stripFence(source)
            if (stripped.startsWith("{") || stripped.startsWith("[")) {
              try { source = JSON.parse(stripped) } catch {}
            }
          }
          const pathExpr = (await ctx.input("path")) ?? configs(ctx, "path", "")
          const result = lookupPath(source, pathExpr)
          const numeric = result.found && result.value !== null && result.value !== "" && typeof result.value !== "boolean"
            ? Number(result.value)
            : NaN
          return {
            found: result.found,
            text: result.found ? stringifyInline(result.value) : "",
            ...(Number.isFinite(numeric) ? { number: numeric } : {}),
            ...(result.found && result.value !== undefined ? { value: result.value } : {}),
          }
        }, (res) => res.found ? "已提取" : "未找到")
        return { outputs: out }
      },
    },
    {
      id: "json.parse", label: "JSON 常量 / 解析", glyph: "code", style: "xml", mode: "pure", width: 196, editableWhenLocked: true,
      audit: { tier: "pure", label: "JSON 常量", inlineable: true },
      script: { alias: "jsonParse" },
      inputs: [pin("text", "JSON 文本", "Text")],
      outputs: [pin("document", "JSON", "JSON")],
      defaults: { text: "{}" },
      summary: { field: "text", fallback: "{}" },
      fields: [field("text", "JSON 文本（未连线时作为 JSON 常量）", "Text", "textarea")],
      diagnose({ config, hasWire }) {
        if (hasWire("text")) return []
        try {
          JSON.parse(stripFence(config.text ?? "{}"))
          return []
        } catch {
          return [{ severity: "error", message: "不是合法的 JSON 文本" }]
        }
      },
      steps: describe(["parse"], ["解析 JSON"]),
      async run(ctx) {
        const document = await ctx.step("parse", async () => {
          return JSON.parse(stripFence((await ctx.input("text")) ?? configs(ctx, "text", "{}")))
        })
        return { outputs: { document } }
      },
    },
    {
      id: "json.stringify", label: "转 JSON 文本", glyph: "code", style: "xml", mode: "pure", width: 176,
      audit: { tier: "pure", label: "纯计算" },
      script: { alias: "jsonStringify" },
      inputs: [pin("value", "任意数据", "Any")],
      outputs: [pin("text", "JSON 文本", "Text")],
      defaults: { pretty: true },
      fields: [field("pretty", "缩进格式化", "Boolean", "select", { options: [[true, "格式化"], [false, "紧凑单行"]] })],
      steps: describe(["encode"], ["序列化 JSON"]),
      async run(ctx) {
        const text = await ctx.step("encode", async () => {
          const val = await ctx.input("value")
          return JSON.stringify(val ?? null, null, configs(ctx, "pretty", true) ? 2 : 0)
        }, (out) => out.length + " 字符")
        return { outputs: { text } }
      },
    },
    {
      id: "data.convert", label: "类型转换", glyph: "math", style: "data", mode: "pure", width: 168,
      audit: { tier: "pure", label: "纯计算" },
      script: { alias: "convert" },
      inputs: [pin("value", "输入值", "Any")],
      outputs: [pin("text", "文本", "Text"), pin("number", "数值", "Number"), pin("boolean", "布尔", "Boolean")],
      steps: describe(["convert"], ["转换类型"]),
      async run(ctx) {
        const out = await ctx.step("convert", async () => {
          const val = await ctx.input("value")
          const text = stringifyInline(val)
          const parsedNum = typeof val === "number" ? val : Number(text)
          const number = Number.isFinite(parsedNum) ? parsedNum : 0
          const lower = text.trim().toLowerCase()
          const boolean = typeof val === "boolean" ? val
            : typeof val === "number" ? val !== 0
              : Boolean(lower) && lower !== "false" && lower !== "0" && lower !== "null" && lower !== "undefined"
          return { text, number, boolean }
        })
        return { outputs: out }
      },
    },
  ],
}
