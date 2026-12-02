"use strict"
const { asRecord, pin, field, action, describe, previewValue } = require("../sdk/node.cjs")

const execIn = pin("in", "执行", "Exec", true)
const done = pin("done", "完成", "Exec")
const configs = (ctx, key, fallback) => ctx.node.config[key] ?? fallback

function formatLogValue(value) {
  if (value === undefined) return ""
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value)
  try { return JSON.stringify(value) } catch { return String(value) }
}

function pad2(n) {
  return String(n).padStart(2, "0")
}

function formatDate(date, format) {
  if (format === "ISO") return date.toISOString()
  const Y = date.getFullYear()
  const M = pad2(date.getMonth() + 1)
  const D = pad2(date.getDate())
  const h = pad2(date.getHours())
  const m = pad2(date.getMinutes())
  const s = pad2(date.getSeconds())
  if (format === "YYYY-MM-DD") return Y + "-" + M + "-" + D
  if (format === "YYYY-MM-DD HH:mm:ss") return Y + "-" + M + "-" + D + " " + h + ":" + m + ":" + s
  return Y + "-" + M + "-" + D + "_" + h + "-" + m + "-" + s
}

module.exports = {
  group: "调试与工具",
  nodes: [
    {
      id: "debug.log", label: "打印日志", glyph: "console", style: "flow", mode: "action", width: 178,
      inputs: [execIn, pin("value", "数据", "T"), pin("label", "前缀", "Text")],
      outputs: [done, pin("value", "数据", "T")],
      defaults: { label: "", level: "info" },
      summary: { field: "label", fallback: "输出到运行日志" },
      fields: [
        field("label", "日志前缀", "Text", "text"),
        field("level", "日志级别", "Text", "select", {
          options: [["info", "信息 (info)"], ["good", "成功 (good)"], ["warn", "警告 (warn)"], ["error", "错误 (error)"]],
        }),
      ],
      steps: describe(["log"], ["输出日志"]),
      async run(ctx) {
        const value = await ctx.input("value")
        const prefix = (await ctx.input("label")) || configs(ctx, "label", "")
        const level = configs(ctx, "level", "info")
        const formatted = formatLogValue(value)
        const text = [prefix, formatted].filter(Boolean).join(" · ") || "(空日志)"
        await ctx.step("log", () => ctx.log(text, level), () => previewValue(value ?? text))
        const outputs = value !== undefined ? { value } : {}
        return action(outputs)
      },
    },
    {
      id: "debug.assert", label: "断言校验", glyph: "stop", style: "flow", mode: "action", width: 174,
      inputs: [execIn, pin("condition", "条件", "Boolean"), pin("message", "失败信息", "Text")],
      outputs: [done, pin("failed", "失败", "Exec"), pin("error", "错误信息", "Text")],
      defaults: { condition: true, message: "断言条件不成立" },
      summary: { field: "message" },
      fields: [
        field("condition", "默认条件", "Boolean", "select", { options: [[true, "成立"], [false, "不成立"]] }),
        field("message", "失败提示", "Text", "text"),
      ],
      steps: describe(["check"], ["校验断言条件"]),
      async run(ctx) {
        await ctx.step("check", async () => {
          const ok = await ctx.input("condition")
          const msg = (await ctx.input("message")) || configs(ctx, "message", "断言条件不成立")
          if (!ok) throw new Error(msg)
          ctx.log("断言通过 · " + msg, "good")
        })
        return action()
      },
    },
    {
      id: "view.preview", label: "结果预览", glyph: "image", style: "data", mode: "action", width: 178,
      inputs: [execIn, pin("value", "内容", "Any"), pin("title", "标题", "Text")],
      outputs: [done, pin("value", "内容", "Any")],
      defaults: { title: "结果预览" },
      summary: { field: "title" },
      fields: [field("title", "预览标题", "Text", "text")],
      steps: describe(["capture"], ["捕获预览结果"]),
      async run(ctx) {
        const value = await ctx.input("value")
        const title = (await ctx.input("title")) || configs(ctx, "title", "结果预览")
        await ctx.step("capture", () => {
          ctx.log("预览 [" + title + "] · " + previewValue(value), "info")
        }, () => previewValue(value))
        const outputs = value !== undefined ? { value } : {}
        return action(outputs)
      },
    },
    {
      id: "data.select", label: "条件选择", glyph: "flow", style: "data", mode: "pure", width: 174,
      inputs: [pin("condition", "条件", "Boolean"), pin("whenTrue", "成立值", "T"), pin("whenFalse", "不成立值", "T")],
      outputs: [pin("value", "结果", "T")],
      defaults: { condition: false },
      fields: [field("condition", "条件", "Boolean", "select", { options: [[false, "不成立"], [true, "成立"]] })],
      steps: describe(["select"], ["按条件取值"]),
      async run(ctx) {
        const value = await ctx.step("select", async () => (await ctx.input("condition"))
          ? await ctx.input("whenTrue")
          : await ctx.input("whenFalse"))
        return { outputs: value !== undefined ? { value } : {} }
      },
    },
    {
      id: "data.length", label: "计算长度", glyph: "math", style: "data", mode: "pure", width: 162,
      inputs: [pin("value", "列表/文本", "Any")],
      outputs: [pin("length", "长度", "Number")],
      steps: describe(["count"], ["统计数量"]),
      async run(ctx) {
        const length = await ctx.step("count", async () => {
          const val = await ctx.input("value")
          if (Array.isArray(val) || typeof val === "string") return val.length
          if (asRecord(val)) return Object.keys(val).length
          return 0
        }, (n) => String(n))
        return { outputs: { length } }
      },
    },
    {
      id: "data.now", label: "当前时间", glyph: "grid", style: "data", mode: "pure", width: 172,
      inputs: [],
      outputs: [pin("text", "时间文本", "Text"), pin("timestamp", "时间戳", "Number")],
      defaults: { format: "YYYY-MM-DD_HH-mm-ss" },
      summary: { field: "format" },
      fields: [
        field("format", "格式", "Text", "select", {
          options: [
            ["YYYY-MM-DD_HH-mm-ss", "文件名友好 (YYYY-MM-DD_HH-mm-ss)"],
            ["YYYY-MM-DD HH:mm:ss", "标准时间 (YYYY-MM-DD HH:mm:ss)"],
            ["YYYY-MM-DD", "仅日期 (YYYY-MM-DD)"],
            ["ISO", "ISO 8601"],
          ],
        }),
      ],
      steps: describe(["now"], ["读取当前时间"]),
      async run(ctx) {
        const result = await ctx.step("now", () => {
          const date = new Date()
          return { text: formatDate(date, configs(ctx, "format", "YYYY-MM-DD_HH-mm-ss")), timestamp: date.getTime() }
        }, (out) => out.text)
        return { outputs: result }
      },
    },
  ],
}
