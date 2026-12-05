"use strict"
const vm = require("node:vm")
const { spawn } = require("node:child_process")
const { isAllowedPythonBin, filterChildEnv } = require("../sdk/exec-safety.cjs")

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
  const payload = JSON.stringify({
    hasInput: input !== undefined,
    input: input === undefined ? null : input,
    inputs: inputs ?? {},
  })
  const safePayloadLiteral = JSON.stringify(payload).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029")
  const context = vm.createContext(Object.create(null), {
    name: "bp-studio-script",
    codeGeneration: { strings: false, wasm: false },
  })
  const wrapped = [
    '"use strict";',
    "(() => {",
    "  const __parsed = JSON.parse(" + safePayloadLiteral + ");",
    "  const __input = __parsed.hasInput ? __parsed.input : undefined;",
    "  const __inputs = __parsed.inputs;",
    "  const __logs = [];",
    "  const __log = (...args) => {",
    "    if (__logs.length >= 200) return;",
    "    __logs.push(args.map((item) => {",
    '      if (typeof item === "string") return item;',
    "      try { return JSON.stringify(item); } catch { return String(item); }",
    '    }).join(" "));',
    "  };",
    "  const __console = Object.freeze({ log: __log, info: __log, warn: __log, error: __log });",
    "  const __fn = function(input, inputs, log, console) {",
    String(code ?? ""),
    "  };",
    "  const __val = __fn.call(undefined, __input, __inputs, __log, __console);",
    '  if (__val && typeof __val.then === "function") {',
    '    throw new Error("__BP_PROMISE_UNSUPPORTED__");',
    "  }",
    '  if (__val === undefined) return JSON.stringify({ kind: "undefined", logs: __logs });',
    "  try {",
    '    return JSON.stringify({ kind: "json", value: __val, logs: __logs });',
    "  } catch {",
    '    return JSON.stringify({ kind: "string", value: String(__val), logs: __logs });',
    "  }",
    "})()",
  ].join("\n")
  const timeout = Math.min(30000, Math.max(100, Number(timeoutMs) || 5000))
  let rawOut
  try {
    rawOut = vm.runInContext(wrapped, context, { timeout, filename: "bp-script.js" })
  } catch (error) {
    if (error?.message === "__BP_PROMISE_UNSUPPORTED__") {
      throw new Error("JS 沙箱脚本仅支持同步数据变换，不支持返回 Promise")
    }
    throw error
  }
  const envelope = JSON.parse(rawOut)
  const value = envelope.kind === "undefined" ? undefined : envelope.value
  return normalizeScriptOutput(value, Array.isArray(envelope.logs) ? envelope.logs : [])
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

function runPythonScript({ code, input, inputs = {}, cwd, env, allowedEnvVars = [], pythonBin = "python", timeoutMs = 15000 }, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error("脚本执行已取消")); return }
    const bin = String(pythonBin || "python").trim() || "python"
    if (!isAllowedPythonBin(bin)) {
      reject(new Error("安全限制：Python 脚本节点仅允许使用标准 Python 可执行文件（python / python3 / py），已拒绝「" + bin + "」"))
      return
    }
    const timeout = Math.min(120000, Math.max(500, Number(timeoutMs) || 15000))
    const safeEnv = env ?? filterChildEnv(process.env, allowedEnvVars, { PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" }).env
    const child = spawn(bin, ["-I", "-c", PYTHON_HARNESS], {
      cwd: cwd || process.cwd(),
      env: safeEnv,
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
