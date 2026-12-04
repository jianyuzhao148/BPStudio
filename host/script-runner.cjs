"use strict"
const vm = require("node:vm")
const { spawn } = require("node:child_process")

const RESULT_MARKER = "__BP_STUDIO_PY_RESULT__:"

function normalizeScriptOutput(value, stdoutLines) {
  const stdout = stdoutLines.join("\n")
  let json = null
  let text = ""
  if (value === undefined || value === null) {
    json = null
    text = ""
  } else if (typeof value === "string") {
    text = value
    try { json = JSON.parse(value) } catch { json = value }
  } else if (typeof value === "number" || typeof value === "boolean") {
    text = String(value)
    json = value
  } else {
    try {
      json = JSON.parse(JSON.stringify(value))
      text = JSON.stringify(json, null, 2)
    } catch {
      text = String(value)
      json = text
    }
  }
  return { result: value === undefined ? null : (json !== null && typeof value === "object" ? json : value), json, text, stdout }
}

function runJsInSandbox({ code, input, inputs = {}, timeoutMs = 5000 }) {
  const logs = []
  const log = (...args) => {
    const line = args.map((item) => (typeof item === "string" ? item : (() => { try { return JSON.stringify(item) } catch { return String(item) } })())).join(" ")
    if (logs.length < 200) logs.push(line)
  }
  const safeInput = input === undefined ? undefined : structuredClone(input)
  const safeInputs = structuredClone(inputs ?? {})
  const sandbox = Object.create(null)
  sandbox.input = safeInput
  sandbox.inputs = safeInputs
  sandbox.log = log
  sandbox.console = Object.freeze({ log, info: log, warn: log, error: log })

  const context = vm.createContext(sandbox, {
    name: "bp-studio-script",
    codeGeneration: { strings: false, wasm: false },
  })
  const wrapped = '"use strict";\n(function(input, inputs, log) {\n' + String(code ?? "") + "\n})(input, inputs, log)"
  const timeout = Math.min(30000, Math.max(100, Number(timeoutMs) || 5000))
  const value = vm.runInContext(wrapped, context, { timeout, filename: "bp-script.js" })
  if (value && typeof value.then === "function") {
    throw new Error("JS 沙箱脚本仅支持同步数据变换，不支持返回 Promise")
  }
  return normalizeScriptOutput(value, logs)
}

const PYTHON_HARNESS = [
  "import json, sys, io, contextlib",
  "payload = json.loads(sys.stdin.read() or '{}')",
  "INPUT = payload.get('input')",
  "INPUTS = payload.get('inputs') or {}",
  "RESULT = None",
  "_logs = []",
  "def log(*args):",
  "    _logs.append(' '.join(str(a) for a in args))",
  "_buf = io.StringIO()",
  "_code = payload.get('code') or ''",
  "_env = {'INPUT': INPUT, 'INPUTS': INPUTS, 'RESULT': RESULT, 'log': log, 'json': json}",
  "with contextlib.redirect_stdout(_buf):",
  "    exec(compile(_code, 'bp-script.py', 'exec'), _env)",
  "_printed = _buf.getvalue()",
  "if _printed:",
  "    _logs.extend(_printed.splitlines())",
  "sys.stdout.write('" + RESULT_MARKER + "' + json.dumps({'result': _env.get('RESULT'), 'logs': _logs}, ensure_ascii=False, default=str))",
].join("\n")

function runPythonScript({ code, input, inputs = {}, cwd, env, pythonBin = "python", timeoutMs = 15000 }, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error("脚本执行已取消")); return }
    const bin = String(pythonBin || "python").trim() || "python"
    const timeout = Math.min(120000, Math.max(500, Number(timeoutMs) || 15000))
    const child = spawn(bin, ["-I", "-c", PYTHON_HARNESS], {
      cwd: cwd || process.cwd(),
      env: env ?? { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    })
    let stdout = ""
    let stderr = ""
    let settled = false
    const killChild = () => {
      if (process.platform === "win32" && child.pid) {
        try { spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true }).unref() } catch {}
      }
      try { child.kill() } catch {}
    }
    const finish = (err, out) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      if (err) reject(err)
      else resolve(out)
    }
    const onAbort = () => {
      killChild()
      finish(signal?.reason ?? new Error("脚本执行已取消"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    const timer = setTimeout(() => {
      killChild()
      finish(new Error("Python 脚本执行超时 (" + timeout + " ms)"))
    }, timeout)
    timer.unref?.()

    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk) => { if (stdout.length < 512 * 1024) stdout += chunk })
    child.stderr.on("data", (chunk) => { if (stderr.length < 256 * 1024) stderr += chunk })
    child.on("error", (err) => {
      if (err?.code === "ENOENT") finish(new Error("找不到 Python 可执行文件「" + bin + "」，请在节点中配置正确路径"))
      else finish(new Error("无法启动 Python 脚本：" + err.message))
    })
    child.on("close", (exitCode) => {
      if (exitCode !== 0) {
        finish(new Error("Python 脚本执行失败 (退出码 " + exitCode + ")：" + (stderr.trim() || stdout.trim() || "未知错误")))
        return
      }
      const idx = stdout.lastIndexOf(RESULT_MARKER)
      if (idx < 0) {
        finish(new Error("Python 脚本未返回有效结果标记"))
        return
      }
      try {
        const parsed = JSON.parse(stdout.slice(idx + RESULT_MARKER.length))
        const logs = Array.isArray(parsed.logs) ? parsed.logs.slice(0, 200) : []
        finish(null, normalizeScriptOutput(parsed.result, logs))
      } catch (err) {
        finish(new Error("无法解析 Python 脚本返回值：" + err.message))
      }
    })
    child.stdin.on("error", () => {})
    child.stdin.end(JSON.stringify({ code: String(code ?? ""), input: input === undefined ? null : input, inputs: inputs ?? {} }), "utf8")
  })
}

async function runControlledScript(request, { cwd, env } = {}, signal) {
  const language = request.language === "python" ? "python" : "javascript"
  if (language === "python") {
    return runPythonScript({ ...request, cwd, env }, signal)
  }
  return runJsInSandbox(request)
}

module.exports = {
  runJsInSandbox,
  runPythonScript,
  runControlledScript,
  normalizeScriptOutput,
}
