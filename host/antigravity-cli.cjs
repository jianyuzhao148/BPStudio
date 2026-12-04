"use strict"
const fs = require("node:fs/promises")
const fsSync = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { spawn } = require("node:child_process")

const SAFE_SANDBOX_MODES = new Set(["read-only", "workspace-write"])

function cleanAntigravityEnv(baseEnv = process.env) {
  const next = {}
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    const upper = key.toUpperCase()
    if (upper === "GEMINI_API_KEY" || upper === "GOOGLE_API_KEY") continue
    next[key] = value
  }
  return next
}

function resolveWindowsBinary(command) {
  const trimmed = String(command || "agy").trim() || "agy"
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

function spawnAntigravityProcess(cliPath, args, options, spawnImpl) {
  const bin = String(cliPath || "agy").trim() || "agy"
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

function resolveExecutionMode(sandbox = "read-only", approveForMe = false) {
  const policy = SAFE_SANDBOX_MODES.has(sandbox) ? sandbox : "read-only"
  if (policy === "workspace-write") {
    return approveForMe === true ? "auto" : "accept-edits"
  }
  return "plan"
}

function buildAntigravityExecArgs({ model, sandbox = "read-only", approveForMe = false } = {}) {
  const mode = resolveExecutionMode(sandbox, approveForMe)
  const args = ["--sandbox", "--mode=" + mode]
  if (model && String(model).trim()) args.push("--model", String(model).trim())
  args.push("--input-format", "stream-json", "--output-format", "stream-json")
  return args
}

function captureOutput(stream, limit, onLine) {
  let output = ""
  let pendingLine = ""
  stream?.setEncoding?.("utf8")
  stream?.on("data", (chunk) => {
    const text = String(chunk)
    if (output.length < limit) output += text.slice(0, limit - output.length)
    if (!onLine) return
    const lines = (pendingLine + text).split("\n")
    pendingLine = lines.pop()
    for (const line of lines) {
      if (line.trim()) onLine(line.trim())
    }
  })
  return () => {
    if (pendingLine.trim()) onLine(pendingLine.trim())
    return output
  }
}

function runCommandCapture(cliPath, args, { cwd, stdinText, timeoutMs = 15000, signal, onStdoutLine, onStderrLine, spawnImpl } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error("操作已取消")); return }
    let child
    try {
      child = spawnAntigravityProcess(cliPath, args, {
        cwd,
        env: cleanAntigravityEnv(process.env),
        stdio: [stdinText !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
        windowsHide: true,
      }, spawnImpl)
    } catch (error) {
      reject(error)
      return
    }
    let settled = false
    const finish = (err, result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      if (err) reject(err)
      else resolve(result)
    }
    const killChild = () => {
      if (process.platform === "win32" && child?.pid) {
        try { spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true }).unref() } catch {}
      }
      try { child.kill() } catch {}
    }
    const onAbort = () => {
      killChild()
      finish(signal?.reason ?? new Error("操作已取消"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    const timer = setTimeout(() => {
      killChild()
      finish(new Error("Antigravity CLI 执行超时 (" + timeoutMs + " ms)"))
    }, Math.max(1000, timeoutMs))

    const finishStdout = captureOutput(child.stdout, 500000, onStdoutLine)
    const finishStderr = captureOutput(child.stderr, 200000, onStderrLine)
    child.on("error", (error) => {
      if (error?.code === "ENOENT") {
        finish(new Error("未找到 Antigravity CLI 命令（" + (cliPath || "agy") + "），请先安装 Antigravity CLI（agy）或在设置中填写正确路径"))
      } else {
        finish(new Error("无法启动 Antigravity CLI：" + error.message))
      }
    })
    child.on("close", (code) => {
      finish(null, { code: code ?? -1, stdout: finishStdout(), stderr: finishStderr() })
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
    .filter(Boolean)
    .join(" · ")
}

function defaultAntigravityConfigDir(configDir) {
  return configDir || process.env.ANTIGRAVITY_CLI_HOME || path.join(os.homedir(), ".gemini", "antigravity-cli")
}

function readAntigravitySettingsSync({ configDir } = {}) {
  const file = path.join(defaultAntigravityConfigDir(configDir), "settings.json")
  try {
    return JSON.parse(fsSync.readFileSync(file, "utf8"))
  } catch {
    return null
  }
}

async function readAntigravitySettings({ configDir } = {}) {
  const file = path.join(defaultAntigravityConfigDir(configDir), "settings.json")
  try {
    return JSON.parse(await fs.readFile(file, "utf8"))
  } catch {
    return null
  }
}

function extractModelsFromSettings(settings) {
  if (!settings || typeof settings !== "object") return []
  const candidates = []
  for (const key of ["model", "defaultModel"]) {
    if (typeof settings[key] === "string" && settings[key].trim()) {
      candidates.push(settings[key].trim())
    }
  }
  if (Array.isArray(settings.models)) {
    for (const item of settings.models) {
      if (typeof item === "string" && item.trim()) candidates.push(item.trim())
      else if (item && typeof item.id === "string" && item.id.trim()) candidates.push(item.id.trim())
      else if (item && typeof item.slug === "string" && item.slug.trim()) candidates.push(item.slug.trim())
    }
  }
  const seen = new Set()
  const models = []
  for (const id of candidates) {
    if (seen.has(id)) continue
    seen.add(id)
    models.push({ id, label: id })
  }
  return models
}

async function readAntigravitySettingsModels({ configDir } = {}) {
  const dir = defaultAntigravityConfigDir(configDir)
  const settings = await readAntigravitySettings({ configDir: dir })
  const models = extractModelsFromSettings(settings)
  return { ok: models.length > 0, source: models.length ? "antigravity-settings" : "preset", file: path.join(dir, "settings.json"), models }
}

function readAntigravitySettingsModelsSync({ configDir } = {}) {
  return extractModelsFromSettings(readAntigravitySettingsSync({ configDir }))
}

async function checkAntigravityCliStatus({ cliPath = "agy", configDir, signal, spawnImpl } = {}) {
  const started = performance.now()
  try {
    const ver = await runCommandCapture(cliPath, ["--version"], { timeoutMs: 8000, signal, spawnImpl })
    if (ver.code !== 0 && !ver.stdout.trim() && !ver.stderr.trim()) {
      return {
        ok: false,
        installed: false,
        loggedIn: false,
        latencyMs: Math.round(performance.now() - started),
        message: "无法检测 Antigravity CLI 版本（退出码 " + ver.code + "）",
      }
    }
    const version = cleanCliText(ver.stdout || ver.stderr)
    const settings = await readAntigravitySettings({ configDir })
    if (String(settings?.modelProvider || "").toLowerCase() === "gemini") {
      return {
        ok: false,
        installed: true,
        loggedIn: false,
        usingApiKey: true,
        version,
        latencyMs: Math.round(performance.now() - started),
        message: "检测到 ~/.gemini/antigravity-cli/settings.json 中 modelProvider 为 gemini（API Key 模式）。如需走 Antigravity 用户额度，请在 agy 中运行 /config 切回默认账号模式。",
      }
    }
    const probe = await runCommandCapture(
      cliPath,
      ["--sandbox", "--mode=plan", "-p", "Reply OK"],
      { timeoutMs: 15000, signal, spawnImpl },
    )
    const combined = cleanCliText(probe.stderr + "\n" + probe.stdout)
    const latencyMs = Math.round(performance.now() - started)
    if (probe.code !== 0) {
      if (/authentication required|not logged in|not authenticated|unauthorized|login|sign in|validation_required|permission_denied/i.test(combined)) {
        return {
          ok: false,
          installed: true,
          loggedIn: false,
          version,
          latencyMs,
          message: "Antigravity CLI 已安装（" + (version || "agy") + "），但尚未登录。请点击「登录 Antigravity 账号」（或在终端运行 agy）完成 Google 账号授权。",
        }
      }
      return {
        ok: false,
        installed: true,
        loggedIn: false,
        version,
        latencyMs,
        message: "Antigravity CLI 探测失败：" + (combined || ("退出码 " + probe.code)),
      }
    }
    return {
      ok: true,
      installed: true,
      loggedIn: true,
      version,
      latencyMs,
      message: "Antigravity 账号认证就绪（" + (version || "agy") + " · " + latencyMs + " ms）",
    }
  } catch (error) {
    return {
      ok: false,
      installed: false,
      loggedIn: false,
      latencyMs: Math.round(performance.now() - started),
      message: error.message || "无法检测 Antigravity CLI 状态",
    }
  }
}

async function loginAntigravityCli({ cliPath = "agy", signal, spawnImpl } = {}) {
  const effectiveCli = String(cliPath || "agy").trim() || "agy"
  try {
    await runCommandCapture(effectiveCli, ["--version"], { timeoutMs: 8000, signal, spawnImpl })
  } catch (error) {
    return {
      ok: false,
      launched: false,
      message: error.message || "未找到 Antigravity CLI 命令（" + effectiveCli + "）",
    }
  }

  if (typeof spawnImpl === "function") {
    const res = await runCommandCapture(effectiveCli, [], { timeoutMs: 15000, signal, spawnImpl })
    const output = cleanCliText(res.stdout + "\n" + res.stderr)
    return {
      ok: res.code === 0,
      launched: true,
      message: res.code === 0
        ? "已启动 Antigravity CLI 登录流程，请在浏览器完成 Google 账号授权后点击「检测登录状态」。"
        : (output || "Antigravity CLI 登录未完成"),
      output,
    }
  }

  try {
    if (process.platform === "win32") {
      const resolved = resolveWindowsBinary(effectiveCli)
      const cmdLine = 'start "Antigravity CLI Login" cmd /k ' + quoteCmdToken(resolved)
      const child = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", cmdLine], {
        env: cleanAntigravityEnv(process.env),
        detached: true,
        stdio: "ignore",
        windowsVerbatimArguments: true,
      })
      child.unref()
    } else if (process.platform === "darwin") {
      const escaped = effectiveCli.replace(/["\\]/g, "\\$&")
      const child = spawn("osascript", ["-e", 'tell application "Terminal" to do script "' + escaped + '"'], {
        env: cleanAntigravityEnv(process.env),
        detached: true,
        stdio: "ignore",
      })
      child.unref()
    } else {
      const child = spawn(effectiveCli, [], {
        env: cleanAntigravityEnv(process.env),
        detached: true,
        stdio: "ignore",
      })
      child.unref()
    }
    return {
      ok: true,
      launched: true,
      message: "已打开 Antigravity CLI 终端窗口，请在弹出的浏览器中完成 Google / Antigravity 账号授权；完成后退出终端并点击「检测登录状态」。",
    }
  } catch (error) {
    return {
      ok: false,
      launched: false,
      message: "无法自动打开登录终端（" + error.message + "），请在系统终端手动运行 `" + effectiveCli + "` 完成 Google 账号登录后再点击「检测登录状态」。",
    }
  }
}

function buildCombinedPrompt({ systemPrompt, skillsPrompt, prompt, context, extras, images = [], mcpServers = [] }) {
  const parts = []
  if (systemPrompt?.trim()) parts.push("[系统角色]\n" + systemPrompt.trim())
  if (skillsPrompt?.trim()) parts.push(skillsPrompt.trim())
  parts.push("[任务提示词]\n" + String(prompt ?? "").trim())
  if (context !== undefined) parts.push("[上下文数据]\n" + JSON.stringify(context, null, 2))
  if (extras && Object.keys(extras).length) parts.push("[附加输入]\n" + JSON.stringify(extras, null, 2))
  const imagePaths = (images ?? []).map((img) => (typeof img === "string" ? img : img?.path)).filter(Boolean)
  if (imagePaths.length) {
    parts.push("[附加图片文件]\n请读取并结合以下本地图片路径完成分析：\n" + imagePaths.map((p) => "- " + p).join("\n"))
  }
  if (Array.isArray(mcpServers) && mcpServers.length) {
    parts.push("[关联 MCP 服务提示]\n" + mcpServers.map((s) => "- " + (s.name || s.id)).join("\n"))
  }
  return parts.join("\n\n")
}

function createAntigravityCliRunner({ root, cliPath = "agy", sandbox = "read-only", spawnImpl } = {}) {
  return {
    async run(job, signal, hooks = {}) {
      const effectiveCli = job.cliPath || cliPath || "agy"
      const effectiveSandbox = SAFE_SANDBOX_MODES.has(job.sandbox || sandbox) ? (job.sandbox || sandbox) : "read-only"
      const mode = resolveExecutionMode(effectiveSandbox, job.approveForMe === true)
      const input = { event: "user", message: { content: buildCombinedPrompt(job) } }
      const args = buildAntigravityExecArgs({
        model: job.model,
        sandbox: effectiveSandbox,
        approveForMe: job.approveForMe === true,
      })

      hooks.report?.(mode === "auto"
        ? "通过 Antigravity CLI 账号额度启动执行 · 自动审批已开启"
        : "通过 Antigravity CLI 账号额度启动执行…")

      let result
      let turns = 0
      const toolCalls = []
      const fileChanges = []
      const stringifyPayload = (val) => {
        if (val === undefined || val === null) return ""
        if (typeof val === "string") return val
        try { return JSON.stringify(val, null, 2) } catch { return String(val) }
      }
      const res = await runCommandCapture(effectiveCli, args, {
        cwd: root || undefined,
        stdinText: JSON.stringify(input) + "\n",
        timeoutMs: 300000,
        signal,
        spawnImpl,
        onStdoutLine(line) {
          let event
          try { event = JSON.parse(line) } catch { return }
          if (!event || typeof event !== "object") return
          const kind = String(event.event || event.type || "").toLowerCase()
          if (kind === "result") {
            result = event.result
            const resp = String(result?.response ?? "").trim()
            if (resp) {
              hooks.onTrace?.({
                kind: "message",
                turn: Math.max(1, turns),
                status: result?.status === "SUCCESS" ? "completed" : "failed",
                title: "Antigravity 最终输出",
                summary: resp.length + " 字符",
                detail: resp,
              })
            }
            return
          }
          if (kind === "turn.started" || kind === "turn_start" || kind === "step_start") {
            turns++
            hooks.report?.("Antigravity 第 " + turns + " 轮推理中")
            hooks.onTrace?.({
              kind: "turn",
              turn: turns,
              status: "running",
              title: "Antigravity 第 " + turns + " 轮推理",
              summary: job.model || "默认模型",
            })
          } else if (kind === "thought" || kind === "thinking" || kind === "reasoning") {
            const text = String(event.text || event.content || event.delta || "").trim()
            if (text) {
              hooks.onTrace?.({
                kind: "reasoning",
                turn: Math.max(1, turns),
                status: "completed",
                title: "Antigravity 思考",
                summary: text.length + " 字符",
                detail: text,
              })
            }
          } else if (kind === "tool_call" || kind === "tool_use" || kind === "tool.started") {
            if (turns === 0) turns = 1
            const name = String(event.tool || event.name || event.toolName || "tool")
            const toolArgs = event.arguments ?? event.args ?? event.input
            hooks.report?.("Antigravity 调用工具 · " + name.slice(0, 48))
            hooks.onTrace?.({
              kind: "tool",
              turn: turns,
              status: "running",
              title: "工具 · " + name.slice(0, 96),
              summary: "调用中…",
              data: { tool: name, ...(toolArgs !== undefined ? { arguments: toolArgs } : {}) },
            })
          } else if (kind === "tool_result" || kind === "tool.completed") {
            if (turns === 0) turns = 1
            const name = String(event.tool || event.name || event.toolName || "tool")
            const outputText = stringifyPayload(event.output ?? event.result ?? event.content)
            const failed = Boolean(event.error || event.isError || event.status === "failed")
            toolCalls.push({
              turn: turns,
              tool: name,
              status: failed ? "failed" : "completed",
              ...(event.arguments !== undefined ? { arguments: event.arguments } : {}),
              ...(outputText ? { outputPreview: outputText.slice(0, 240) } : {}),
              ...(event.error ? { error: stringifyPayload(event.error) } : {}),
            })
            hooks.onTrace?.({
              kind: "tool",
              turn: turns,
              status: failed ? "failed" : "completed",
              title: "工具 · " + name.slice(0, 96),
              summary: (failed ? "失败" : "完成") + (outputText ? " · " + outputText.length + " 字符" : ""),
              detail: outputText || stringifyPayload(event.error),
              data: {
                tool: name,
                ...(event.arguments !== undefined ? { arguments: event.arguments } : {}),
                ...(outputText ? { output: outputText } : {}),
                ...(event.error ? { error: event.error } : {}),
              },
            })
          } else if (kind === "assistant" || kind === "message") {
            if (turns === 0) turns = 1
            const text = String(event.text || event.message?.content || event.content || "").trim()
            if (text) {
              hooks.onTrace?.({
                kind: "message",
                turn: turns,
                status: "completed",
                title: "Antigravity 消息",
                summary: text.length + " 字符",
                detail: text,
              })
            }
          } else if (kind === "file_change") {
            const changes = Array.isArray(event.changes) ? event.changes : (event.path ? [{ path: event.path, kind: event.action || "update" }] : [])
            for (const c of changes) fileChanges.push(c)
            hooks.onTrace?.({
              kind: "file",
              turn: Math.max(1, turns),
              status: "completed",
              title: "文件变更（" + changes.length + " 项）",
              summary: changes.slice(0, 3).map((c) => (c.kind ? c.kind + " " : "") + (c.path || "")).join(", "),
              data: { changes },
            })
          } else if (kind === "error") {
            const msg = stringifyPayload(event.error || event.message)
            if (msg) {
              hooks.onTrace?.({
                kind: "error",
                turn: Math.max(1, turns),
                status: "failed",
                title: "Antigravity 错误",
                detail: msg,
              })
            }
          }
        },
        onStderrLine(line) {
          if (line && !/^WARNING:/i.test(line)) {
            hooks.report?.("Antigravity · " + line.slice(0, 64))
          }
        },
      })

      if (res.code === 0 && !result) {
        throw new Error("Antigravity CLI 已退出，但未返回任务结果")
      }
      if (res.code !== 0 || result.status !== "SUCCESS") {
        const errMsg = cleanCliText(result?.error) || cleanCliText(res.stderr)
          || (result?.status ? "任务状态 " + result.status : cleanCliText(res.stdout))
          || ("Antigravity CLI 退出码 " + res.code)
        if (/authentication required|not logged in|not authenticated|unauthorized|login|sign in|validation_required|permission_denied/i.test(errMsg)) {
          throw new Error("Antigravity 账号认证失效或尚未登录，请在「Agent / 服务」中点击「登录 Antigravity 账号」（或在终端运行 agy）：" + errMsg)
        }
        if (/quota|rate.?limit|resource.?exhausted|\b429\b/i.test(errMsg)) {
          throw new Error("Antigravity 用户额度已达上限或触发限流（可在 agy 中运行 /usage 查看余额）：" + errMsg)
        }
        if (/model.*not found|unsupported model|invalid model/i.test(errMsg)) {
          throw new Error("Antigravity 模型不可用：" + errMsg + "（请留空以使用账号默认模型，或切换受支持模型）")
        }
        throw new Error("Antigravity CLI 执行失败：" + errMsg)
      }

      const finalText = String(result.response ?? "").trim()
      return {
        response: finalText || "(Antigravity CLI 未返回文本内容)",
        trace: {
          authMode: "antigravity-cli",
          sandbox: effectiveSandbox,
          mode,
          approveForMe: mode === "auto",
          turns: Math.max(1, turns),
          toolCalls,
          ...(fileChanges.length ? { fileChanges } : {}),
        },
      }
    },
  }
}

module.exports = {
  cleanAntigravityEnv,
  resolveExecutionMode,
  buildAntigravityExecArgs,
  buildCombinedPrompt,
  extractModelsFromSettings,
  readAntigravitySettingsModels,
  readAntigravitySettingsModelsSync,
  checkAntigravityCliStatus,
  loginAntigravityCli,
  createAntigravityCliRunner,
}
