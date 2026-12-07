"use strict"
const fs = require("node:fs/promises")
const fsSync = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { randomUUID } = require("node:crypto")
const {
  buildSafeCliEnv,
  runCliCapture,
  cleanCliText: baseCleanCliText,
  buildCombinedPrompt: baseBuildCombinedPrompt,
} = require("./cli-runner-base.cjs")
const { createAskUserMcpServer } = require("./ask-user-mcp.cjs")
const { createBlueprintToolMcpServer } = require("./blueprint-tool-mcp.cjs")

const SAFE_SANDBOX_MODES = new Set(["read-only", "workspace-write"])
const SAFE_MCP_APPROVAL_MODES = new Set(["auto", "prompt", "writes", "approve"])
const CODEX_STRIP_KEYS = ["OPENAI_API_KEY", "CODEX_API_KEY"]
const CODEX_IGNORE_LINES = [/^WARNING:\s*proceeding, even though we could not create PATH aliases/i]

function cleanCodexEnv(baseEnv = process.env, { allowedEnvVars = [], extras = {} } = {}) {
  return buildSafeCliEnv(baseEnv, { stripKeys: CODEX_STRIP_KEYS, allowedEnvVars, extras })
}

function sanitizeTomlKey(raw, index) {
  const cleaned = String(raw || "").replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "")
  return cleaned ? "bp_" + cleaned : "bp_mcp_" + (index + 1)
}

function tomlString(value) {
  return JSON.stringify(String(value ?? ""))
}

function buildCodexExecArgs({ model, sandbox = "read-only", approveForMe = false, cwd, images = [], outputFile, mcpServers = [], mcpEnvOut = null } = {}) {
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
      if (SAFE_MCP_APPROVAL_MODES.has(server.defaultToolsApprovalMode)) {
        args.push("-c", "mcp_servers." + key + ".default_tools_approval_mode=" + tomlString(server.defaultToolsApprovalMode))
      }
    } else if (server.transport === "http" && server.url) {
      args.push("-c", "mcp_servers." + key + ".url=" + tomlString(server.url))
      if (server.authToken) {
        const envVar = "BP_MCP_BEARER_" + key.replace(/[^a-zA-Z0-9_]/g, "_").toUpperCase()
        args.push("-c", "mcp_servers." + key + ".bearer_token_env_var=" + tomlString(envVar))
        if (mcpEnvOut && typeof mcpEnvOut === "object") mcpEnvOut[envVar] = String(server.authToken)
      }
      if (SAFE_MCP_APPROVAL_MODES.has(server.defaultToolsApprovalMode)) {
        args.push("-c", "mcp_servers." + key + ".default_tools_approval_mode=" + tomlString(server.defaultToolsApprovalMode))
      }
    }
  }
  args.push("-")
  return args
}

function runCommandCapture(cliPath, args, { cwd, stdinText, keepStdinOpen = false, timeoutMs = 15000, signal, onStart, onLine, spawnImpl, allowedEnvVars = [], extraEnv = {} } = {}) {
  return runCliCapture({
    cliPath,
    defaultBin: "codex",
    displayName: "Codex CLI",
    notFoundHint: "请先安装 @openai/codex 或在设置中填写正确路径",
    args,
    cwd,
    env: cleanCodexEnv(process.env, { allowedEnvVars, extras: extraEnv }),
    stdinText,
    keepStdinOpen,
    timeoutMs,
    signal,
    onStart,
    onStdoutLine: onLine,
    spawnImpl,
  })
}

function cleanCliText(text) {
  return baseCleanCliText(text, CODEX_IGNORE_LINES)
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

function buildCombinedPrompt(options) {
  return baseBuildCombinedPrompt({ ...options, includeImageSection: false })
}

function createCodexCliRunner({ root, cliPath = "codex", sandbox = "read-only", allowedEnvVars = [], spawnImpl } = {}) {
  return {
    async run(job, signal, hooks = {}) {
      const effectiveCli = job.cliPath || cliPath || "codex"
      const effectiveSandbox = job.sandbox || sandbox || "read-only"
      const outputFile = path.join(os.tmpdir(), "bpstudio-codex-" + randomUUID() + ".txt")
      const fullPrompt = buildCombinedPrompt(job)
      const mcpEnv = {}
      const effectiveMcpServers = [...(job.mcpServers ?? [])]
      let askUserBridge = null
      let blueprintToolBridge = null
      let cliCtrl = null
      if (job.interactionMode === "ask-when-needed" && typeof hooks.onAskUser === "function") {
        askUserBridge = await createAskUserMcpServer({
          onAskUser: hooks.onAskUser,
          onPauseStart: () => cliCtrl?.pauseTimeout?.(),
          onPauseEnd: () => cliCtrl?.resumeTimeout?.(),
          signal,
        })
        effectiveMcpServers.push(askUserBridge.server)
      }
      if (job.blueprintTools && job.blueprintTools !== "off"
          && typeof hooks.onListBlueprints === "function"
          && typeof hooks.onRunBlueprint === "function") {
        blueprintToolBridge = await createBlueprintToolMcpServer({
          onListBlueprints: hooks.onListBlueprints,
          onRunBlueprint: (args) => hooks.onRunBlueprint(args, { turn: Math.max(1, turns) }),
          onPauseStart: () => cliCtrl?.pauseTimeout?.(),
          onPauseEnd: () => cliCtrl?.resumeTimeout?.(),
          signal,
        })
        effectiveMcpServers.push(blueprintToolBridge.server)
      }
      const args = buildCodexExecArgs({
        model: job.model,
        sandbox: effectiveSandbox,
        approveForMe: job.approveForMe,
        cwd: root || undefined,
        images: job.images ?? [],
        outputFile,
        mcpServers: effectiveMcpServers,
        mcpEnvOut: mcpEnv,
      })

      let turns = 0
      let threadId = ""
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
          allowedEnvVars,
          extraEnv: mcpEnv,
          onStart(ctrl) { cliCtrl = ctrl },
          onLine(line) {
            if (!line.startsWith("{")) return
            let evt
            try { evt = JSON.parse(line) } catch { return }
            if (evt.type === "thread.started" && typeof evt.thread_id === "string" && evt.thread_id.trim()) {
              threadId = evt.thread_id.trim()
            } else if (evt.type === "turn.started") {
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
            ...(threadId ? { threadId } : {}),
            turns: Math.max(1, turns),
            toolCalls,
            ...(fileChanges.length ? { fileChanges } : {}),
            ...(lastUsage ? { usage: lastUsage } : {}),
          },
        }
      } finally {
        await askUserBridge?.close?.().catch(() => {})
        await blueprintToolBridge?.close?.().catch(() => {})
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
