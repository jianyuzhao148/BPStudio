"use strict"
const { asRecord, pin, field, action, describe, withWorkspaceDiff } = require("../sdk/node.cjs")
const { classifyExecRisk, classifyScriptRisk } = require("../sdk/exec-safety.cjs")

const execIn = pin("in", "执行", "Exec", true)
const done = pin("done", "完成", "Exec")
const configs = (ctx, key, fallback) => ctx.node.config[key] ?? fallback

module.exports = {
  group: "网络与系统",
  nodes: [
    {
      id: "net.http", label: "HTTP 请求", glyph: "link", style: "agent", mode: "action", width: 192,
      script: { alias: "http", defaultOutput: "text" },
      audit: {
        tier: "side-effect",
        label: "HTTP 请求",
        byConfig: {
          field: "method",
          map: {
            GET: { tier: "side-effect", label: "HTTP 读取" },
            POST: { tier: "side-effect", label: "HTTP 写入" },
            PUT: { tier: "side-effect", label: "HTTP 写入" },
            PATCH: { tier: "side-effect", label: "HTTP 写入" },
            DELETE: { tier: "side-effect", label: "HTTP 删除" },
          },
        },
      },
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
        field("url", "请求 URL", "Text", "text", { required: "尚未填写 HTTP 请求地址" }),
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
      audit: { tier: "pure", label: "只读扫描" },
      script: { alias: "listDir", defaultOutput: "files" },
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
      audit: { tier: "side-effect", label: "本地命令" },
      script: { alias: "exec", defaultOutput: "stdout" },
      inputs: [execIn, pin("command", "命令", "Text"), pin("args", "参数", "Text"), pin("cwd", "工作目录", "Text")],
      outputs: [
        done,
        pin("failed", "失败", "Exec"),
        pin("stdout", "标准输出", "Text"),
        pin("stderr", "标准错误", "Text"),
        pin("exitCode", "退出码", "Number"),
        pin("error", "错误信息", "Text"),
      ],
      defaults: { command: "", args: "", cwd: "", timeoutMs: 30000, confirmBeforeRun: false, trackFileChanges: true },
      summary: { field: "command", fallback: "桌面受控命令" },
      fields: [
        field("command", "可执行命令", "Text", "text", { required: "尚未填写本地命令" }),
        field("args", "命令行参数（空格分隔）", "Text", "text"),
        field("cwd", "执行目录（留空使用当前工作目录）", "Text", "text"),
        field("timeoutMs", "超时 (ms)", "Number", "text"),
        field("confirmBeforeRun", "执行前人工确认", "Boolean", "select", {
          options: [
            [false, "仅高危命令自动暂停确认（推荐）"],
            [true, "每次执行前均暂停确认"],
          ],
        }),
        field("trackFileChanges", "工作区变更追踪", "Boolean", "select", {
          options: [[true, "开启（自动记录工作区变更 Diff）"], [false, "关闭"]],
        }),
      ],
      diagnose({ config }) {
        const risk = classifyExecRisk(config.command, config.args)
        if (!risk.risky) return []
        return [{
          severity: "warn",
          code: "exec-high-risk",
          message: "检测到高危本地命令（" + risk.reasons.join("；") + "），运行时将自动暂停等待人工确认",
        }]
      },
      steps: describe(["exec"], ["执行本地命令"]),
      async run(ctx) {
        const res = await ctx.step("exec", async (report) => {
          if (!ctx.services.exec) throw new Error("本地命令节点仅支持在桌面版或 CLI 环境中运行")
          const command = String((await ctx.input("command")) || configs(ctx, "command", "")).trim()
          if (!command) throw new Error("请填写要执行的命令")
          const args = String((await ctx.input("args")) ?? configs(ctx, "args", "")).trim()
          const cwd = String((await ctx.input("cwd")) ?? configs(ctx, "cwd", "")).trim()
          const timeoutMs = Number(configs(ctx, "timeoutMs", 30000)) || 30000
          const confirmBeforeRun = configs(ctx, "confirmBeforeRun", false) === true
          const risk = classifyExecRisk(command, args)
          if (confirmBeforeRun || risk.risky) {
            const note = risk.risky
              ? "命中高危命令规则：" + risk.reasons.join("；") + "。请核对命令、参数与执行目录后再放行。"
              : "节点已开启「执行前人工确认」，请核对以下命令与参数后再放行。"
            const decision = await ctx.pause({
              reason: "gate",
              title: (risk.risky ? "安全确认 · " : "执行确认 · ") + (ctx.node.name || "本地命令"),
              note,
              data: {
                command,
                args,
                cwd: cwd || "(当前工作目录)",
                risks: risk.reasons,
              },
              dataType: "JSON",
              editable: false,
              hasRejectBranch: ctx.hasOutputEdge("failed"),
            })
            if (decision.action === "reject") {
              throw new Error("已拒绝执行本地命令" + (decision.comment ? "：" + decision.comment : ""))
            }
          }
          const trackFileChanges = configs(ctx, "trackFileChanges", true) !== false
          let loggedLines = 0
          return withWorkspaceDiff(ctx, trackFileChanges, async () => {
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
          })
        }, (out) => "退出码 " + out.exitCode)
        return action({ stdout: res.stdout, stderr: res.stderr, exitCode: res.exitCode })
      },
    },
    {
      id: "code.script", label: "脚本变换", glyph: "code", style: "data", mode: "action", width: 204, dynamicInputs: true,
      script: { alias: "script", aliases: ["python"], aliasPresets: { python: { language: "python" } }, defaultOutput: "result" },
      audit: {
        tier: "pure",
        label: "纯变换",
        byConfig: {
          field: "language",
          map: {
            javascript: { tier: "pure", label: "纯变换" },
            python: { tier: "side-effect", label: "Python 进程" },
          },
        },
      },
      inputs: [
        execIn,
        pin("input", "输入数据", "Any"),
        pin("code", "脚本代码", "Text"),
      ],
      outputs: [
        done,
        pin("failed", "失败", "Exec"),
        pin("result", "返回值", "Any"),
        pin("json", "JSON 结果", "JSON"),
        pin("text", "文本结果", "Text"),
        pin("stdout", "日志输出", "Text"),
        pin("error", "错误信息", "Text"),
      ],
      defaults: { language: "javascript", code: "return input", timeoutMs: 5000, pythonBin: "python", confirmBeforeRun: false, trackFileChanges: true },
      summary: { field: "language", map: { javascript: "JS 沙箱脚本", python: "Python 受控脚本" } },
      fields: [
        field("language", "脚本语言", "Text", "select", {
          options: [
            ["javascript", "JavaScript（隔离沙箱 · 全平台）"],
            ["python", "Python（独立受控进程 · 桌面 / CLI）"],
          ],
        }),
        field("code", "脚本代码（JS 用 input/inputs/log 并 return；Python 用 INPUT/INPUTS/log 并赋 RESULT）", "Text", "textarea", {
          canvas: "text",
          required: "请填写脚本代码",
        }),
        field("pythonBin", "Python 可执行文件", "Text", "text", { when: ["language", "python"] }),
        field("confirmBeforeRun", "执行前人工确认（Python）", "Boolean", "select", {
          when: ["language", "python"],
          options: [
            [false, "仅高危操作自动暂停确认（推荐）"],
            [true, "每次执行 Python 前均暂停确认"],
          ],
        }),
        field("trackFileChanges", "工作区变更追踪（Python）", "Boolean", "select", {
          when: ["language", "python"],
          options: [[true, "开启（自动记录工作区变更 Diff）"], [false, "关闭"]],
        }),
        field("timeoutMs", "超时 (ms)", "Number", "text"),
      ],
      diagnose({ config }) {
        const issues = []
        const language = config.language === "python" ? "python" : "javascript"
        const code = String(config.code ?? "")
        const nonEmptyLines = code.split(/\r?\n/).filter((line) => line.trim() && !/^\s*(?:\/\/|#)/.test(line)).length
        const risk = classifyScriptRisk({
          language: config.language,
          code: config.code,
          pythonBin: config.pythonBin,
        })
        if (risk.risky) {
          issues.push({
            severity: "warn",
            code: "script-high-risk",
            message: "检测到高危 Python 脚本操作（" + risk.reasons.join("；") + "），运行时将自动暂停等待人工确认",
          })
        }
        if (language === "python") {
          const boundarySignals = []
          if (/\bopen\s*\([^)]*['"][wa+]|\bwrite_text\s*\(|\bwrite_bytes\s*\(|\bshutil\.(?:copy|move|rmtree)\b/i.test(code)) {
            boundarySignals.push("磁盘写入")
          }
          if (/\b(?:requests|urllib|httpx|aiohttp|http\.client)\b/i.test(code)) {
            boundarySignals.push("网络请求")
          }
          if (/\b(?:subprocess|os\.system|os\.popen)\b/i.test(code)) {
            boundarySignals.push("外部命令")
          }
          if (nonEmptyLines > 60 || boundarySignals.length >= 2) {
            issues.push({
              severity: "warn",
              code: "script-blackbox-granularity",
              message: "Python 脚本过长或混合多项外部副作用（"
                + (boundarySignals.length ? boundarySignals.join(" + ") : nonEmptyLines + " 行")
                + "），建议按「四边界法则」拆分为独立蓝图节点以便白盒审计与局部缓存",
            })
          }
        } else if (nonEmptyLines > 80) {
          issues.push({
            severity: "warn",
            code: "script-long-transform",
            message: "JS 纯变换脚本较长（" + nonEmptyLines + " 行），建议拆分为清晰的阶段节点或子蓝图以提升可读性",
          })
        }
        return issues
      },
      steps: describe(["run"], ["执行脚本变换"]),
      async run(ctx) {
        const res = await ctx.step("run", async () => {
          if (!ctx.services.runScript) throw new Error("宿主尚未提供受控脚本执行服务")
          const language = configs(ctx, "language", "javascript") === "python" ? "python" : "javascript"
          const code = String((await ctx.input("code")) ?? configs(ctx, "code", "")).trim()
          if (!code) throw new Error("请填写脚本代码")
          const input = await ctx.input("input")
          const inputs = {}
          for (const port of ctx.node.custom ?? []) {
            const val = await ctx.input(port.id)
            inputs[port.id] = val
            if (port.label && !(port.label in inputs)) inputs[port.label] = val
          }
          const timeoutMs = Number(configs(ctx, "timeoutMs", language === "python" ? 15000 : 5000)) || 5000
          const pythonBin = String(configs(ctx, "pythonBin", "python") || "python").trim()
          if (language === "python") {
            const confirmBeforeRun = configs(ctx, "confirmBeforeRun", false) === true
            const risk = classifyScriptRisk({ language, code, pythonBin })
            if (confirmBeforeRun || risk.risky) {
              const note = risk.risky
                ? "命中高危 Python 脚本规则：" + risk.reasons.join("；") + "。请核对脚本代码与解释器后再放行。"
                : "节点已开启「执行前人工确认」，请核对以下 Python 脚本后再放行。"
              const decision = await ctx.pause({
                reason: "gate",
                title: (risk.risky ? "安全确认 · " : "执行确认 · ") + (ctx.node.name || "脚本变换"),
                note,
                data: {
                  language,
                  pythonBin,
                  code,
                  risks: risk.reasons,
                },
                dataType: "JSON",
                editable: false,
                hasRejectBranch: ctx.hasOutputEdge("failed"),
              })
              if (decision.action === "reject") {
                throw new Error("已拒绝执行 Python 脚本" + (decision.comment ? "：" + decision.comment : ""))
              }
            }
          }
          const trackFileChanges = language === "python" && configs(ctx, "trackFileChanges", true) !== false
          return withWorkspaceDiff(ctx, trackFileChanges, async () => {
            const out = await ctx.services.runScript({ language, code, input, inputs, timeoutMs, pythonBin }, ctx.signal)
            if (out.stdout) {
              ctx.log("[code.script] " + out.stdout.slice(0, 500))
              ctx.trace?.({
                kind: "info",
                status: "completed",
                title: language === "python" ? "Python 脚本日志" : "JS 脚本日志",
                summary: out.stdout.split(/\r?\n/).length + " 行输出",
                detail: out.stdout,
              })
            }
            return out
          })
        }, (out) => (out.text ? out.text.slice(0, 60) : "执行完成"))
        return action({ result: res.result, json: res.json, text: res.text, stdout: res.stdout })
      },
    },
  ],
}
