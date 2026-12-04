"use strict"
const fs = require("node:fs/promises")
const fsSync = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { spawn } = require("node:child_process")
const { randomUUID } = require("node:crypto")

const SAFE_SANDBOX_MODES = new Set(["read-only", "workspace-write"])

function cleanCodexEnv(baseEnv = process.env) {
  const next = {}
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    const upper = key.toUpperCase()
    if (upper === "OPENAI_API_KEY" || upper === "CODEX_API_KEY") continue
    next[key] = value
  }
  return next
}

function resolveWindowsBinary(command) {
  const trimmed = String(command || "codex").trim() || "codex"
  if (/[\\/]/.test(trimmed)) return trimmed
  const pathDirs = String(process.env.PATH || process.env.Path || "").split(path.delimiter).filter(Boolean)
  const exts = /\.[a-z0-9]+$/i.test(trimmed) ? [""] : [".exe", ".com", ".cmd", ".bat"]
  for (const dir of pathDirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, trimmed + ext)
      try {
        if (fsSync.statSync(candidate).isFile()) return candidate
      } catch {}
    }
  }
  return trimmed
}

function quoteCmdToken(token) {
  const text = String(token)
  if (!text) return '""'
  if (/^[a-zA-Z0-9_./:\\=-]+$/.test(text)) return text
  return '"' + text.replace(/"/g, '\\"') + '"'
}

function spawnCodexProcess(cliPath, args, options, spawnImpl) {
  const bin = String(cliPath || "codex").trim() || "codex"
  if (typeof spawnImpl === "function") return spawnImpl(bin, args, options)
  if (process.platform !== "win32") return spawn(bin, args, options)
  const resolved = resolveWindowsBinary(bin)
  if (/\.(?:exe|com)$/i.test(resolved)) return spawn(resolved, args, options)
  const cmdLine = '"' + [resolved, ...args].map(quoteCmdToken).join(" ") + '"'
  return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", cmdLine], {
    ...options,
    windowsVerbatimArguments: true,
  })
}

function sanitizeTomlKey(raw, index) {
  const cleaned = String(raw || "").replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "")
  return cleaned ? "bp_" + cleaned : "bp_mcp_" + (index + 1)
}

function tomlString(value) {
  return JSON.stringify(String(value ?? ""))
}

function buildCodexExecArgs({ model, sandbox = "read-only", approveForMe = false, cwd, images = [], outputFile, mcpServers = [] } = {}) {
  const policy = SAFE_SANDBOX_MODES.has(sandbox) ? sandbox : "read-only"
  const args = ["exec", "--skip-git-repo-check", "--ephemeral", "--color", "never", "--json"]
  if (approveForMe === true && policy === "workspace-write") args.push("--approve-for-me")
  else args.push("-s", policy)
  if (cwd) args.push("-C", cwd)
  if (model && String(model).trim()) args.push("-m", String(model).trim())
  if (outputFile) args.push("-o", outputFile)
  for (const img of images) {
    const imgPath = typeof img === "string" ? img : img?.path
    if (imgPath) args.push("-i", imgPath)
  }
  for (const [index, server] of (mcpServers ?? []).entries()) {
    const key = sanitizeTomlKey(server.id || server.name, index)
    if (server.transport === "stdio" && server.command) {
      args.push("-c", "mcp_servers." + key + ".command=" + tomlString(server.command))
      if (Array.isArray(server.args) && server.args.length) {
        args.push("-c", "mcp_servers." + key + ".args=[" + server.args.map(tomlString).join(",") + "]")
      }
    } else if (server.transport === "http" && server.url) {
      args.push("-c", "mcp_servers." + key + ".url=" + tomlString(server.url))
      if (server.authToken) {
        args.push("-c", "mcp_servers." + key + '.http_headers={Authorization=' + tomlString("Bearer " + server.authToken) + "}")
      }
    }
  }
  args.push("-")
  return args
}

function runCommandCapture(cliPath, args, { cwd, stdinText, timeoutMs = 15000, signal, onLine, spawnImpl } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error("操作已取消")); return }
    let child
    try {
      child = spawnCodexProcess(cliPath, args, {
        cwd,
        env: cleanCodexEnv(process.env),
        stdio: [stdinText !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
        windowsHide: true,
      }, spawnImpl)
    } catch (error) {
      reject(error)
      return
    }
    let stdout = ""
    let stderr = ""
    let lineBuffer = ""
    let settled = false
    const finish = (err, result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      if (err) reject(err)
      else resolve(result)
    }
    const onAbort = () => {
      try { child.kill() } catch {}
      finish(signal?.reason ?? new Error("操作已取消"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      finish(new Error("Codex CLI 执行超时 (" + timeoutMs + " ms)"))
    }, Math.max(1000, timeoutMs))

    child.stdout?.setEncoding?.("utf8")
    child.stderr?.setEncoding?.("utf8")
    child.stdout?.on("data", (chunk) => {
      const text = String(chunk)
      if (stdout.length < 500000) stdout += text
      if (typeof onLine === "function") {
        lineBuffer += text
        let idx
        while ((idx = lineBuffer.indexOf("\n")) >= 0) {
          const line = lineBuffer.slice(0, idx).trim()
          lineBuffer = lineBuffer.slice(idx + 1)
          if (line) onLine(line)
        }
      }
    })
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 200000) stderr += String(chunk)
    })
    child.on("error", (error) => {
      if (error?.code === "ENOENT") {
        finish(new Error("未找到 Codex CLI 命令（" + (cliPath || "codex") + "），请先安装 @openai/codex 或在设置中填写正确路径"))
      } else {
        finish(new Error("无法启动 Codex CLI：" + error.message))
      }
    })
    child.on("close", (code) => {
      if (typeof onLine === "function" && lineBuffer.trim()) onLine(lineBuffer.trim())
      finish(null, { code: code ?? -1, stdout, stderr })
    })
    if (stdinText !== undefined && child.stdin) {
      child.stdin.on("error", () => {})
      child.stdin.end(stdinText, "utf8")
    }
  })
}

function cleanCliText(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^WARNING:\s*proceeding, even though we could not create PATH aliases/i.test(line))
    .join(" · ")
}

async function checkCodexCliStatus({ cliPath = "codex", signal, spawnImpl } = {}) {
  const started = performance.now()
  try {
    const ver = await runCommandCapture(cliPath, ["--version"], { timeoutMs: 8000, signal, spawnImpl })
    const version = cleanCliText(ver.stdout || ver.stderr)
    const status = await runCommandCapture(cliPath, ["login", "status"], { timeoutMs: 10000, signal, spawnImpl })
    const combined = cleanCliText(status.stdout + "\n" + status.stderr)
    const latencyMs = Math.round(performance.now() - started)
    if (status.code !== 0 || /not logged in|logged out/i.test(combined)) {
      return {
        ok: false,
        installed: true,
        loggedIn: false,
        version,
        latencyMs,
        message: "Codex CLI 已安装（" + (version || "codex") + "），但尚未登录。请点击「登录 Codex 账号」使用 ChatGPT 订阅认证。",
      }
    }
    const usingApiKey = /api\s*key/i.test(combined) && !/chatgpt/i.test(combined)
    if (usingApiKey) {
      return {
        ok: false,
        installed: true,
        loggedIn: true,
        usingChatGPT: false,
        usingApiKey: true,
        version,
        latencyMs,
        message: "检测到 Codex CLI 当前是 API Key 登录状态（" + combined + "）。如需走 Codex 订阅额度，请先点击「登录 Codex 账号」切换为 ChatGPT 账号登录。",
      }
    }
    return {
      ok: true,
      installed: true,
      loggedIn: true,
      usingChatGPT: true,
      version,
      latencyMs,
      message: "Codex 订阅认证就绪（" + (version || "codex") + " · " + (combined || "已登录") + "）",
    }
  } catch (error) {
    return {
      ok: false,
      installed: false,
      loggedIn: false,
      latencyMs: Math.round(performance.now() - started),
      message: error.message || "无法检测 Codex CLI 状态",
    }
  }
}

async function loginCodexCli({ cliPath = "codex", deviceAuth = false, signal, spawnImpl } = {}) {
  const args = deviceAuth ? ["login", "--device-auth"] : ["login"]
  const res = await runCommandCapture(cliPath, args, { timeoutMs: 180000, signal, spawnImpl })
  const output = cleanCliText(res.stdout + "\n" + res.stderr)
  const status = await checkCodexCliStatus({ cliPath, signal, spawnImpl })
  if (status.ok) return { ok: true, message: status.message, output, status }
  return {
    ok: false,
    message: res.code === 0 ? status.message : (output || "Codex 登录未完成，请在弹出的浏览器窗口中完成 ChatGPT 授权"),
    output,
    status,
  }
}

function buildCombinedPrompt({ systemPrompt, skillsPrompt, prompt, context, extras }) {
  const parts = []
  if (systemPrompt?.trim()) parts.push("[系统角色]\n" + systemPrompt.trim())
  if (skillsPrompt?.trim()) parts.push(skillsPrompt.trim())
  parts.push("[任务提示词]\n" + String(prompt ?? "").trim())
  if (context !== undefined) parts.push("[上下文数据]\n" + JSON.stringify(context, null, 2))
  if (extras && Object.keys(extras).length) parts.push("[附加输入]\n" + JSON.stringify(extras, null, 2))
  return parts.join("\n\n")
}

function createCodexCliRunner({ root, cliPath = "codex", sandbox = "read-only", spawnImpl } = {}) {
  return {
    async run(job, signal, hooks = {}) {
      const effectiveCli = job.cliPath || cliPath || "codex"
      const effectiveSandbox = job.sandbox || sandbox || "read-only"
      const outputFile = path.join(os.tmpdir(), "bpstudio-codex-" + randomUUID() + ".txt")
      const fullPrompt = buildCombinedPrompt(job)
      const args = buildCodexExecArgs({
        model: job.model,
        sandbox: effectiveSandbox,
        approveForMe: job.approveForMe,
        cwd: root || undefined,
        images: job.images ?? [],
        outputFile,
        mcpServers: job.mcpServers ?? [],
      })

      let turns = 0
      const toolCalls = []
      const fileChanges = []
      let lastMessageFromEvents = ""
      let lastJsonError = ""
      let lastUsage = null

      const usesAutoReview = args.includes("--approve-for-me")
      hooks.report?.(usesAutoReview ? "通过 Codex 订阅认证启动执行 · 自动审批已开启" : "通过 Codex 订阅认证启动执行…")
      try {
        const res = await runCommandCapture(effectiveCli, args, {
          cwd: root || undefined,
          stdinText: fullPrompt,
          timeoutMs: 300000,
          signal,
          spawnImpl,
          onLine(line) {
            if (!line.startsWith("{")) return
            let evt
            try { evt = JSON.parse(line) } catch { return }
            if (evt.type === "turn.started") {
              turns++
              hooks.report?.("Codex 第 " + turns + " 轮推理中")
              hooks.onTrace?.({
                id: "codex-turn-" + turns,
                kind: "turn",
                turn: turns,
                status: "running",
                title: "Codex 第 " + turns + " 轮推理",
                summary: job.model || "默认模型",
              })
            } else if (evt.type === "turn.completed") {
              if (evt.usage) lastUsage = evt.usage
              const usageParts = []
              if (Number.isFinite(evt.usage?.input_tokens)) usageParts.push("in " + evt.usage.input_tokens)
              if (Number.isFinite(evt.usage?.output_tokens)) usageParts.push("out " + evt.usage.output_tokens)
              hooks.onTrace?.({
                id: "codex-turn-" + Math.max(1, turns),
                kind: "turn",
                turn: Math.max(1, turns),
                status: "completed",
                title: "Codex 第 " + Math.max(1, turns) + " 轮推理",
                summary: usageParts.join(" / ") || "完成",
                ...(evt.usage ? { data: { usage: evt.usage } } : {}),
              })
            } else if (evt.type === "turn.failed" && evt.error?.message) {
              lastJsonError = String(evt.error.message)
              hooks.onTrace?.({
                kind: "error",
                turn: Math.max(1, turns),
                status: "failed",
                title: "Codex 轮次失败",
                detail: lastJsonError,
              })
            } else if (evt.type === "error" && evt.message) {
              lastJsonError = String(evt.message)
              hooks.onTrace?.({
                kind: "error",
                turn: Math.max(1, turns),
                status: "failed",
                title: "Codex 错误",
                detail: lastJsonError,
              })
            } else if (evt.type === "item.started" && evt.item) {
              const item = evt.item
              if (item.type === "command_execution" || item.type === "mcp_tool_call" || item.type === "tool_call") {
                const name = item.tool || item.name || item.command || item.type
                hooks.report?.("Codex 执行 · " + String(name).slice(0, 48))
                hooks.onTrace?.({
                  ...(item.id ? { id: "codex-item-" + item.id } : {}),
                  kind: "tool",
                  turn: Math.max(1, turns),
                  status: "running",
                  title: (item.type === "command_execution" ? "命令 · " : "工具 · ") + String(name).slice(0, 96),
                  summary: "执行中…",
                  data: {
                    type: item.type,
                    ...(item.server ? { server: item.server } : {}),
                    ...(item.command ? { command: item.command } : {}),
                    ...(item.arguments !== undefined ? { arguments: item.arguments } : {}),
                  },
                })
              }
            } else if (evt.type === "item.completed" && evt.item) {
              const item = evt.item
              const curTurn = Math.max(1, turns)
              if (item.type === "reasoning") {
                const text = typeof item.text === "string" ? item.text.trim()
                  : Array.isArray(item.summary) ? item.summary.map((s) => s?.text || s).filter(Boolean).join("\n").trim() : ""
                if (text) {
                  hooks.onTrace?.({
                    kind: "reasoning",
                    turn: curTurn,
                    status: "completed",
                    title: "Codex 思考 · 第 " + curTurn + " 轮",
                    summary: text.length + " 字符",
                    detail: text,
                  })
                }
              } else if (item.type === "agent_message" && typeof item.text === "string" && item.text.trim()) {
                lastMessageFromEvents = item.text.trim()
                hooks.onTrace?.({
                  kind: "message",
                  turn: curTurn,
                  status: "completed",
                  title: "Codex 输出 · 第 " + curTurn + " 轮",
                  summary: lastMessageFromEvents.length + " 字符",
                  detail: lastMessageFromEvents,
                })
              } else if (item.type === "file_change") {
                const changes = Array.isArray(item.changes) ? item.changes : (item.path ? [{ path: item.path, kind: item.kind || "update" }] : [])
                for (const c of changes) fileChanges.push(c)
                hooks.onTrace?.({
                  kind: "file",
                  turn: curTurn,
                  status: item.status === "failed" ? "failed" : "completed",
                  title: "文件变更（" + changes.length + " 项）",
                  summary: changes.slice(0, 3).map((c) => (c.kind ? c.kind + " " : "") + (c.path || "")).join(", "),
                  data: { changes },
                })
              } else if (item.type === "mcp_tool_call" || item.type === "command_execution" || item.type === "tool_call") {
                const name = item.tool || item.name || item.command || item.type
                const rawOutput = item.aggregated_output ?? item.output ?? (typeof item.result === "string" ? item.result : (item.result !== undefined ? JSON.stringify(item.result, null, 2) : ""))
                const outputText = String(rawOutput ?? "")
                const failed = item.status === "failed" || (Number.isInteger(item.exit_code) && item.exit_code !== 0) || Boolean(item.error)
                toolCalls.push({
                  turn: curTurn,
                  tool: String(name),
                  status: failed ? "failed" : (item.status || "completed"),
                  ...(item.server ? { server: item.server } : {}),
                  ...(item.arguments !== undefined ? { arguments: item.arguments } : {}),
                  ...(Number.isInteger(item.exit_code) ? { exitCode: item.exit_code } : {}),
                  ...(outputText ? { outputPreview: outputText.slice(0, 240) } : {}),
                  ...(item.error ? { error: typeof item.error === "string" ? item.error : (item.error?.message || JSON.stringify(item.error)) } : {}),
                })
                hooks.report?.("Codex 工具执行 · " + String(name).slice(0, 48))
                hooks.onTrace?.({
                  ...(item.id ? { id: "codex-item-" + item.id } : {}),
                  kind: "tool",
                  turn: curTurn,
                  status: failed ? "failed" : "completed",
                  title: (item.type === "command_execution" ? "命令 · " : "工具 · ") + String(name).slice(0, 96),
                  summary: [
                    Number.isInteger(item.exit_code) ? "退出码 " + item.exit_code : (failed ? "失败" : "完成"),
                    outputText ? outputText.length + " 字符" : "",
                  ].filter(Boolean).join(" · "),
                  detail: outputText || (item.error ? String(item.error?.message || item.error) : ""),
                  data: {
                    type: item.type,
                    ...(item.server ? { server: item.server } : {}),
                    ...(item.command ? { command: item.command } : {}),
                    ...(item.arguments !== undefined ? { arguments: item.arguments } : {}),
                    ...(Number.isInteger(item.exit_code) ? { exitCode: item.exit_code } : {}),
                    ...(outputText ? { output: outputText } : {}),
                    ...(item.error ? { error: item.error } : {}),
                  },
                })
              }
            }
          },
        })

        let finalText = ""
        try {
          finalText = (await fs.readFile(outputFile, "utf8")).trim()
        } catch {}
        if (!finalText) finalText = lastMessageFromEvents
        if (!finalText && res.code === 0) {
          const nonJsonLines = res.stdout.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("{"))
          finalText = nonJsonLines.join("\n").trim()
        }

        if (res.code !== 0) {
          const errMsg = lastJsonError || cleanCliText(res.stderr) || cleanCliText(res.stdout) || ("Codex CLI 退出码 " + res.code)
          if (/not logged in|unauthorized|login/i.test(errMsg)) {
            throw new Error("Codex 订阅认证失效或尚未登录，请在「Agent / 服务」中点击「登录 Codex 账号」：" + errMsg)
          }
          if (/not supported when using Codex with a ChatGPT account|Model metadata for .* not found/i.test(errMsg)) {
            throw new Error("Codex 模型不受当前订阅账号支持：" + errMsg + "（请确认模型 ID 为小写连字符格式，如 gpt-6.2-sol，或留空使用默认模型）")
          }
          throw new Error("Codex CLI 执行失败：" + errMsg)
        }
        return {
          response: finalText || "(Codex 未返回文本内容)",
          trace: {
            authMode: "codex-cli",
            sandbox: effectiveSandbox,
            approveForMe: usesAutoReview,
            turns: Math.max(1, turns),
            toolCalls,
            ...(fileChanges.length ? { fileChanges } : {}),
            ...(lastUsage ? { usage: lastUsage } : {}),
          },
        }
      } finally {
        await fs.rm(outputFile, { force: true }).catch(() => {})
      }
    },
  }
}

function parseCodexModelsCache(raw) {
  const list = Array.isArray(raw?.models) ? raw.models : Array.isArray(raw) ? raw : []
  const visible = list.filter((entry) => {
    if (!entry || typeof entry.slug !== "string" || !entry.slug.trim()) return false
    const vis = String(entry.visibility ?? "list").toLowerCase()
    return vis !== "none" && vis !== "hide" && vis !== "hidden"
  })
  const source = visible.length ? visible : list.filter((entry) => entry && typeof entry.slug === "string" && entry.slug.trim())
  const seen = new Set()
  const models = []
  for (const entry of source) {
    const id = entry.slug.trim()
    if (seen.has(id)) continue
    seen.add(id)
    const display = typeof entry.display_name === "string" && entry.display_name.trim() ? entry.display_name.trim() : ""
    models.push({
      id,
      label: display && display.toLowerCase() !== id.toLowerCase() ? display + " (" + id + ")" : id,
      description: typeof entry.description === "string" ? entry.description : "",
    })
  }
  return models
}

async function readCodexCachedModels({ codexHome } = {}) {
  const home = codexHome || process.env.CODEX_HOME || path.join(os.homedir(), ".codex")
  const cacheFile = path.join(home, "models_cache.json")
  try {
    const raw = JSON.parse(await fs.readFile(cacheFile, "utf8"))
    const models = parseCodexModelsCache(raw)
    return { ok: models.length > 0, source: "codex-cache", file: cacheFile, models }
  } catch {
    return { ok: false, source: "preset", file: cacheFile, models: [] }
  }
}

function readCodexCachedModelsSync({ codexHome } = {}) {
  const home = codexHome || process.env.CODEX_HOME || path.join(os.homedir(), ".codex")
  const cacheFile = path.join(home, "models_cache.json")
  try {
    const raw = JSON.parse(fsSync.readFileSync(cacheFile, "utf8"))
    return parseCodexModelsCache(raw)
  } catch {
    return []
  }
}

module.exports = {
  cleanCodexEnv,
  buildCodexExecArgs,
  buildCombinedPrompt,
  parseCodexModelsCache,
  readCodexCachedModels,
  readCodexCachedModelsSync,
  checkCodexCliStatus,
  loginCodexCli,
  createCodexCliRunner,
}
