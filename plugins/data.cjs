"use strict"
const { pin, field, describe } = require("../sdk/node.cjs")

const configs = (ctx, key, fallback) => ctx.node.config[key] ?? fallback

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
  ],
}

const literals = {
  group: "输入与常量",
  nodes: [
    {
      id: "data.text", label: "文本 / 提示词", glyph: "file", style: "data", mode: "pure", width: 214,
      inputs: [],
      outputs: [pin("text", "文本", "Text")],
      defaults: { text: "" },
      summary: { field: "text", fallback: "输入提示词或文本…" },
      fields: [field("text", "文本 / 提示词内容", "Text", "textarea", { canvas: "text" })],
      steps: describe(["value"], ["输出文本"]),
      async run(ctx) {
        const text = await ctx.step("value", () => String(configs(ctx, "text", "")), (v) => v.length + " 字符")
        return { outputs: { text } }
      },
    },
    {
      id: "data.number", label: "数值", glyph: "math", style: "data", mode: "pure", width: 158,
      inputs: [],
      outputs: [pin("value", "数值", "Number")],
      defaults: { value: 0 },
      summary: { field: "value", fallback: "0" },
      fields: [field("value", "数值", "Number")],
      steps: describe(["value"], ["输出数值"]),
      async run(ctx) {
        const value = await ctx.step("value", () => {
          const num = Number(configs(ctx, "value", 0))
          if (!Number.isFinite(num)) throw new Error("请输入有效数值")
          return num
        }, (v) => String(v))
        return { outputs: { value } }
      },
    },
    {
      id: "data.boolean", label: "布尔值", glyph: "flow", style: "data", mode: "pure", width: 158,
      inputs: [],
      outputs: [pin("value", "布尔", "Boolean")],
      defaults: { value: true },
      summary: { field: "value", map: { true: "成立 (true)", false: "不成立 (false)" } },
      fields: [field("value", "布尔值", "Boolean", "select", { options: [[true, "成立 (true)"], [false, "不成立 (false)"]] })],
      steps: describe(["value"], ["输出布尔值"]),
      async run(ctx) {
        const value = await ctx.step("value", () => Boolean(configs(ctx, "value", true)), (v) => v ? "成立" : "不成立")
        return { outputs: { value } }
      },
    },
  ],
}

module.exports = { data, literals }
