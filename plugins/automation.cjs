"use strict"
const { asRecord, pin, field, action, describe } = require("../sdk/node.cjs")

const execIn = pin("in", "执行", "Exec", true)
const done = pin("done", "完成", "Exec")
const configs = (ctx, key, fallback) => ctx.node.config[key] ?? fallback

module.exports = {
  group: "网络与系统",
  nodes: [
    {
      id: "net.http", label: "HTTP 请求", glyph: "link", style: "agent", mode: "action", width: 192,
      inputs: [execIn, pin("url", "请求地址", "Text"), pin("body", "请求体", "Any"), pin("headers", "请求头", "JSON")],
      outputs: [
        done,
        pin("failed", "失败", "Exec"),
        pin("status", "状态码", "Number"),
        pin("text", "响应文本", "Text"),
        pin("json", "响应 JSON", "JSON"),
        pin("error", "错误信息", "Text"),
      ],
      defaults: { method: "GET", url: "", timeoutMs: 15000 },
      summary: { field: "url", fallback: "HTTP 请求" },
      fields: [
        field("method", "请求方法", "Text", "select", { options: [["GET", "GET"], ["POST", "POST"], ["PUT", "PUT"], ["PATCH", "PATCH"], ["DELETE", "DELETE"]] }),
        field("url", "请求 URL", "Text", "text"),
        field("timeoutMs", "超时 (ms)", "Number", "text"),
      ],
      steps: describe(["request", "response"], ["发送 HTTP 请求", "解析响应"]),
      async run(ctx) {
        const req = await ctx.step("request", async () => {
          const url = String((await ctx.input("url")) || configs(ctx, "url", "")).trim()
          if (!url) throw new Error("请设置 HTTP 请求地址")
          const method = configs(ctx, "method", "GET")
          const headers = await ctx.input("headers")
          const body = await ctx.input("body")
          const timeoutMs = Number(configs(ctx, "timeoutMs", 15000)) || 15000
          if (!ctx.services.http) throw new Error("宿主尚未提供 HTTP 请求服务")
          return ctx.services.http({ method, url, headers: asRecord(headers) ? headers : undefined, body, timeoutMs }, ctx.signal)
        }, (res) => "HTTP " + res.status)
        const parsed = await ctx.step("response", () => {
          let json = null
          try { json = JSON.parse(req.text) } catch {}
          return { status: req.status, text: req.text, json }
        }, (res) => res.text.length + " 字符")
        return action(parsed)
      },
    },
    {
      id: "file.list-dir", label: "扫描目录", glyph: "file", style: "file", mode: "action", width: 184,
      inputs: [execIn, pin("dir", "相对目录", "Text"), pin("extensions", "扩展名过滤", "Text")],
      outputs: [done, pin("files", "文件列表", "File[]"), pin("images", "图片列表", "Image[]"), pin("count", "数量", "Number")],
      defaults: { dir: ".", extensions: "", recursive: false },
      summary: { field: "dir" },
      fields: [
        field("dir", "目录（相对工作目录）", "Text", "text"),
        field("extensions", "扩展名过滤（逗号分隔，如 png,jpg）", "Text", "text"),
        field("recursive", "递归扫描子目录", "Boolean", "select", { options: [[false, "仅当前目录"], [true, "包含子目录"]] }),
      ],
      steps: describe(["scan"], ["扫描目录文件"]),
      async run(ctx) {
        const result = await ctx.step("scan", async () => {
          if (!ctx.services.listDir) throw new Error("宿主尚未提供目录扫描服务")
          const dir = String((await ctx.input("dir")) ?? configs(ctx, "dir", ".")).trim() || "."
          const extRaw = String((await ctx.input("extensions")) ?? configs(ctx, "extensions", ""))
          const extensions = extRaw.split(/[,;\s]+/).map((s) => s.replace(/^\./, "").trim().toLowerCase()).filter(Boolean)
          const recursive = Boolean(configs(ctx, "recursive", false))
          return ctx.services.listDir({ dir, extensions, recursive }, ctx.signal)
        }, (res) => res.files.length + " 个文件 · " + res.images.length + " 张图片")
        return action({ files: result.files, images: result.images, count: result.files.length })
      },
    },
    {
      id: "system.exec", label: "本地命令", glyph: "console", style: "agent", mode: "action", width: 192,
      inputs: [execIn, pin("command", "命令", "Text"), pin("args", "参数", "Text"), pin("cwd", "工作目录", "Text")],
      outputs: [
        done,
        pin("failed", "失败", "Exec"),
        pin("stdout", "标准输出", "Text"),
        pin("stderr", "标准错误", "Text"),
        pin("exitCode", "退出码", "Number"),
        pin("error", "错误信息", "Text"),
      ],
      defaults: { command: "", args: "", cwd: "", timeoutMs: 30000 },
      summary: { field: "command", fallback: "桌面受控命令" },
      fields: [
        field("command", "可执行命令", "Text", "text"),
        field("args", "命令行参数（空格分隔）", "Text", "text"),
        field("cwd", "执行目录（留空使用当前工作目录）", "Text", "text"),
        field("timeoutMs", "超时 (ms)", "Number", "text"),
      ],
      steps: describe(["exec"], ["执行本地命令"]),
      async run(ctx) {
        const res = await ctx.step("exec", async (report) => {
          if (!ctx.services.exec) throw new Error("本地命令节点仅支持在桌面版或 CLI 环境中运行")
          const command = String((await ctx.input("command")) || configs(ctx, "command", "")).trim()
          if (!command) throw new Error("请填写要执行的命令")
          const args = String((await ctx.input("args")) ?? configs(ctx, "args", "")).trim()
          const cwd = String((await ctx.input("cwd")) ?? configs(ctx, "cwd", "")).trim()
          const timeoutMs = Number(configs(ctx, "timeoutMs", 30000)) || 30000
          let loggedLines = 0
          const out = await ctx.services.exec({
            command,
            args,
            cwd,
            timeoutMs,
            onLine(line, isErr) {
              report(line.slice(0, 88))
              const isMilestone = /^(?:\[|=====|>>>|全部处理完成|开始时间)/.test(line)
              loggedLines += 1
              if (isErr || isMilestone || loggedLines <= 60 || loggedLines % 200 === 0) {
                ctx.log("[" + command + "] " + line, isErr ? "warn" : "info")
              }
            },
          }, ctx.signal)
          if (out.exitCode !== 0) {
            const errTail = (out.stderr || "").trim().split(/\r?\n/).filter(Boolean).slice(-12).join("\n")
            const outTail = (out.stdout || "").trim().split(/\r?\n/).filter(Boolean).slice(-12).join("\n")
            const parts = []
            if (errTail) parts.push(errTail)
            if (outTail && outTail !== errTail) parts.push("【stdout 尾部】\n" + outTail)
            throw new Error("命令退出码 " + out.exitCode + (parts.length ? "：\n" + parts.join("\n") : ""))
          }
          return out
        }, (out) => "退出码 " + out.exitCode)
        return action({ stdout: res.stdout, stderr: res.stderr, exitCode: res.exitCode })
      },
    },
  ],
}
