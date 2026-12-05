"use strict"
const fsSync = require("node:fs")
const path = require("node:path")
const { spawn } = require("node:child_process")
const { filterChildEnv } = require("../sdk/exec-safety.cjs")
const { formatHistoryPrompt } = require("../sdk/agent-context.cjs")

const UNSAFE_CMD_ARG_RE = /[\r\n&|<>^%!"]/
const UNSAFE_SHELL_BIN_RE = /[\r\n;&|`$<>(){}\[\]*?~!#]/

function buildSafeCliEnv(baseEnv = process.env, { stripKeys = [], allowedEnvVars = [], extras = {} } = {}) {
  const stripSet = new Set(stripKeys.map((k) => String(k).toUpperCase()))
  const preFiltered = {}
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (stripSet.has(key.toUpperCase())) continue
    preFiltered[key] = value
  }
  const { env } = filterChildEnv(preFiltered, allowedEnvVars, extras)
  for (const key of Object.keys(env)) {
    if (stripSet.has(key.toUpperCase())) delete env[key]
  }
  return env
}

function resolveWindowsBinary(command, defaultBin = "codex") {
  const trimmed = String(command || defaultBin).trim() || defaultBin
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

function resolveNpmCmdShim(cmdFilePath) {
  if (!/\.(?:cmd|bat)$/i.test(cmdFilePath)) return null
  let content
  try {
    content = fsSync.readFileSync(cmdFilePath, "utf8")
  } catch {
    return null
  }
  // Standard npm / yarn / pnpm .cmd shim invokes "%dp0%\node_modules\...\bin.js" via node
  const match = content.match(/"%dp0%\\([^"\r\n]+\.(?:c|m)?js)"/i)
    || content.match(/"%~dp0\\([^"\r\n]+\.(?:c|m)?js)"/i)
  if (!match) return null
  const scriptPath = path.resolve(path.dirname(cmdFilePath), match[1].replace(/\\/g, path.sep))
  try {
    if (fsSync.statSync(scriptPath).isFile()) return scriptPath
  } catch {}
  return null
}

function spawnSafeCliProcess(cliPath, defaultBin, args, options, spawnImpl) {
  const bin = String(cliPath || defaultBin).trim() || defaultBin
  if (typeof spawnImpl === "function") return spawnImpl(bin, args, options)
  if (process.platform !== "win32") return spawn(bin, args, options)
  const resolved = resolveWindowsBinary(bin, defaultBin)
  if (/\.(?:exe|com)$/i.test(resolved)) return spawn(resolved, args, options)
  const nodeScript = resolveNpmCmdShim(resolved)
  if (nodeScript) {
    return spawn(process.execPath, [nodeScript, ...args], options)
  }
  // 非 npm JS shim 的 .cmd/.bat：严格拒绝所有 cmd.exe 元字符以防止命令注入
  for (const token of [resolved, ...args]) {
    if (UNSAFE_CMD_ARG_RE.test(String(token))) {
      throw new Error("安全拦截：Windows 批处理命令参数包含不安全字符，请改用 .exe 或标准 npm CLI 路径")
    }
  }
  const safeQuote = (tok) => (/^[a-zA-Z0-9_./:\\=-]+$/.test(tok) ? tok : '"' + tok + '"')
  const cmdLine = '"' + [resolved, ...args].map((t) => safeQuote(String(t))).join(" ") + '"'
  return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", cmdLine], {
    ...options,
    windowsVerbatimArguments: true,
  })
}

function validateTerminalBinaryPath(bin) {
  const clean = String(bin || "").trim()
  if (!clean || UNSAFE_SHELL_BIN_RE.test(clean) || /["']/.test(clean)) {
    throw new Error("CLI 路径包含不安全的字符，无法自动打开终端，请检查设置后手动运行")
  }
  return clean
}

function captureStreamLines(stream, limit, onLine) {
  let output = ""
  let pendingLine = ""
  stream?.setEncoding?.("utf8")
  stream?.on("data", (chunk) => {
    const text = String(chunk)
    if (output.length < limit) output += text.slice(0, limit - output.length)
    if (typeof onLine !== "function") return
    const lines = (pendingLine + text).split("\n")
    pendingLine = lines.pop()
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed) onLine(trimmed)
    }
  })
  return () => {
    if (typeof onLine === "function" && pendingLine.trim()) onLine(pendingLine.trim())
    return output
  }
}

function runCliCapture({
  cliPath,
  defaultBin,
  displayName,
  notFoundHint,
  args,
  cwd,
  env,
  stdinText,
  keepStdinOpen = false,
  timeoutMs = 15000,
  signal,
  onStart,
  onStdoutLine,
  onStderrLine,
  spawnImpl,
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error("操作已取消")); return }
    const needsStdin = stdinText !== undefined || keepStdinOpen
    let child
    try {
      child = spawnSafeCliProcess(cliPath, defaultBin, args, {
        cwd,
        env,
        stdio: [needsStdin ? "pipe" : "ignore", "pipe", "pipe"],
        windowsHide: true,
      }, spawnImpl)
    } catch (error) {
      reject(error)
      return
    }
    let settled = false
    let timer = null
    let pauseDepth = 0
    const startTimer = () => {
      if (settled || pauseDepth > 0) return
      clearTimeout(timer)
      timer = setTimeout(() => {
        killChild()
        finish(new Error(displayName + " 执行超时 (" + timeoutMs + " ms)"))
      }, Math.max(1000, timeoutMs))
      timer.unref?.()
    }
    const ctrl = {
      writeStdin(text) {
        if (settled || !child?.stdin || child.stdin.writableEnded || child.stdin.destroyed) return false
        try {
          child.stdin.write(String(text), "utf8")
          return true
        } catch {
          return false
        }
      },
      endStdin() {
        if (!child?.stdin || child.stdin.writableEnded || child.stdin.destroyed) return
        try { child.stdin.end() } catch {}
      },
      pauseTimeout() {
        pauseDepth++
        clearTimeout(timer)
        timer = null
      },
      resumeTimeout() {
        pauseDepth = Math.max(0, pauseDepth - 1)
        if (pauseDepth === 0) startTimer()
      },
    }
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
    startTimer()
    onStart?.(ctrl)

    const finishStdout = captureStreamLines(child.stdout, 500000, onStdoutLine ? (line) => onStdoutLine(line, ctrl) : undefined)
    const finishStderr = captureStreamLines(child.stderr, 200000, onStderrLine ? (line) => onStderrLine(line, ctrl) : undefined)
    child.on("error", (error) => {
      if (error?.code === "ENOENT") {
        finish(new Error("未找到 " + displayName + " 命令（" + (cliPath || defaultBin) + "），" + notFoundHint))
      } else {
        finish(new Error("无法启动 " + displayName + "：" + error.message))
      }
    })
    child.on("close", (code) => {
      finish(null, { code: code ?? -1, stdout: finishStdout(), stderr: finishStderr() })
    })
    if (needsStdin && child.stdin) {
      child.stdin.on("error", () => {})
      if (stdinText !== undefined) {
        if (keepStdinOpen) child.stdin.write(stdinText, "utf8")
        else child.stdin.end(stdinText, "utf8")
      }
    }
  })
}

function cleanCliText(text, ignorePatterns = []) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !ignorePatterns.some((re) => re.test(line)))
    .join(" · ")
}

function buildCombinedPrompt({
  systemPrompt,
  skillsPrompt,
  history,
  maxContextChars,
  prompt,
  context,
  extras,
  images = [],
  includeImageSection = false,
}) {
  const mainPrompt = String(prompt ?? "").trim()
  const parts = []
  if (systemPrompt?.trim()) parts.push("[系统角色]\n" + systemPrompt.trim())
  if (skillsPrompt?.trim()) parts.push(skillsPrompt.trim())
  const historyBlock = formatHistoryPrompt(history, maxContextChars)
  if (historyBlock) parts.push(historyBlock)
  const hasContext = context !== undefined
  const hasExtras = Boolean(extras && Object.keys(extras).length)
  const imagePaths = includeImageSection
    ? (images ?? []).map((img) => (typeof img === "string" ? img : img?.path)).filter(Boolean)
    : []
  if (!parts.length && !hasContext && !hasExtras && !imagePaths.length) {
    return mainPrompt
  }
  parts.push("[任务提示词]\n" + mainPrompt)
  if (hasContext) parts.push("[上下文数据]\n" + JSON.stringify(context, null, 2))
  if (hasExtras) parts.push("[附加输入]\n" + JSON.stringify(extras, null, 2))
  if (imagePaths.length) {
    parts.push("[附加图片文件]\n请读取并结合以下本地图片路径完成分析：\n" + imagePaths.map((p) => "- " + p).join("\n"))
  }
  return parts.join("\n\n")
}

module.exports = {
  buildSafeCliEnv,
  resolveWindowsBinary,
  resolveNpmCmdShim,
  spawnSafeCliProcess,
  validateTerminalBinaryPath,
  runCliCapture,
  cleanCliText,
  buildCombinedPrompt,
}
