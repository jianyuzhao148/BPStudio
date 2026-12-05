"use strict"

const DESTRUCTIVE_COMMANDS = new Set([
  "rm", "del", "erase", "rmdir", "rd",
  "format", "diskpart", "mkfs", "dd", "shred", "cipher",
  "shutdown", "reboot", "poweroff", "halt",
  "reg", "regedit", "sc", "net", "bcdedit", "takeown", "icacls", "chown",
])

const SHELL_INTERPRETERS = new Set([
  "cmd", "powershell", "pwsh", "bash", "sh", "zsh", "fish", "wsl", "mshta", "wscript", "cscript",
])

const SENSITIVE_KEY_PATTERN = /(?:^|_)(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_?KEY|ACCESS_?KEY|CLIENT_SECRET|AUTH_TOKEN|BEARER|CREDENTIAL|COOKIE|SESSION_KEY)(?:$|_)/i
const SENSITIVE_PREFIX_PATTERN = /^(?:OPENAI|ANTHROPIC|DEEPSEEK|GEMINI|GOOGLE_API|COMFY_CLOUD_API|COMFY_API|AWS_SECRET|AWS_SESSION|AWS_ACCESS|GITHUB_TOKEN|GH_TOKEN|GITLAB_TOKEN|NPM_TOKEN|HF_TOKEN|HUGGINGFACE_TOKEN|AZURE_.*KEY|STRIPE_.*KEY|SLACK_.*TOKEN)/i

function commandBaseName(command) {
  const raw = String(command ?? "").trim().replace(/^["']|["']$/g, "")
  if (!raw) return ""
  const parts = raw.split(/[\\/]/)
  const last = (parts[parts.length - 1] || "").toLowerCase()
  return last.replace(/\.(?:exe|cmd|bat|com|ps1|sh)$/i, "")
}

function classifyExecRisk(command, args = "") {
  const base = commandBaseName(command)
  const argText = Array.isArray(args) ? args.join(" ") : String(args ?? "")
  const reasons = []

  if (!base) return { risky: false, reasons }

  if (DESTRUCTIVE_COMMANDS.has(base)) {
    reasons.push("高危系统/删除命令（" + base + "）")
  }
  if (SHELL_INTERPRETERS.has(base)) {
    reasons.push("Shell 解释器直接执行（" + base + "）")
  }
  if (base === "chmod" && (/(?:^|\s)777(?:\s|$)/.test(argText) || /(?:^|\s)-[a-zA-Z]*R/.test(argText))) {
    reasons.push("大范围权限修改（chmod）")
  }
  if (base === "git") {
    if (/\breset\b[^\n]*--hard\b/i.test(argText)) reasons.push("Git 硬重置（git reset --hard）")
    if (/\bclean\b[^\n]*-[a-zA-Z]*[fd]/i.test(argText)) reasons.push("Git 清理未追踪文件（git clean）")
    if (/\bpush\b[^\n]*(?:--force(?:-with-lease)?|(?:^|\s)-f(?:\s|$))/i.test(argText)) reasons.push("Git 强制推送（git push --force）")
  }
  if ((base === "npm" || base === "pnpm" || base === "yarn") && /\bpublish\b/i.test(argText)) {
    reasons.push("包发布操作（" + base + " publish）")
  }
  if (base === "docker" && /\b(?:rm|rmi|system\s+prune)\b/i.test(argText) && /(?:--force|--all|(?:^|\s)-f(?:\s|$))/i.test(argText)) {
    reasons.push("Docker 强制清理命令")
  }
  if ((base === "curl" || base === "wget") && /\|\s*(?:sh|bash|zsh|pwsh|powershell)\b/i.test(argText)) {
    reasons.push("远程脚本管道执行风险")
  }
  if (/\b(?:rm\s+-[a-zA-Z]*r[a-zA-Z]*f|rm\s+-[a-zA-Z]*f[a-zA-Z]*r|del\s+\/[sqf]|rmdir\s+\/s|remove-item\b[^\n]*-recurse|format\s+[a-z]:)\b/i.test(argText)) {
    reasons.push("参数包含递归删除/格式化指令")
  }

  return {
    risky: reasons.length > 0,
    reasons: [...new Set(reasons)],
  }
}

function isSensitiveEnvKey(name) {
  const key = String(name ?? "").trim()
  if (!key) return false
  return SENSITIVE_KEY_PATTERN.test(key) || SENSITIVE_PREFIX_PATTERN.test(key)
}

function filterChildEnv(baseEnv, allowedNames = [], extras = {}) {
  const allowSet = new Set(
    (Array.isArray(allowedNames) ? allowedNames : [])
      .map((item) => String(item ?? "").trim().toUpperCase())
      .filter(Boolean)
  )
  const env = {}
  const strippedKeys = []
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (value === undefined) continue
    if (isSensitiveEnvKey(key) && !allowSet.has(key.toUpperCase())) {
      strippedKeys.push(key)
      continue
    }
    env[key] = value
  }
  Object.assign(env, extras)
  return { env, strippedKeys }
}

function normalizeComparablePath(raw) {
  const text = String(raw ?? "").trim().replace(/\\/g, "/")
  if (!text) return ""
  let rootPrefix = ""
  let rest = text
  if (/^[a-zA-Z]:/.test(rest)) {
    rootPrefix = rest.slice(0, 2).toLowerCase()
    rest = rest.slice(2)
    if (rest.startsWith("/")) {
      rootPrefix += "/"
      rest = rest.replace(/^\/+/, "")
    }
  } else if (rest.startsWith("/")) {
    rootPrefix = "/"
    rest = rest.replace(/^\/+/, "")
  }
  const parts = []
  for (const seg of rest.split("/")) {
    if (!seg || seg === ".") continue
    if (seg === "..") {
      if (parts.length && parts[parts.length - 1] !== "..") parts.pop()
      else if (!rootPrefix) parts.push("..")
    } else {
      parts.push(rootPrefix && /^[a-z]:/.test(rootPrefix) ? seg.toLowerCase() : seg)
    }
  }
  if (!rootPrefix) return parts.join("/")
  if (rootPrefix === "/" || rootPrefix.endsWith("/")) return rootPrefix + parts.join("/")
  return parts.length ? rootPrefix + "/" + parts.join("/") : rootPrefix
}

function isInsideDir(base, target) {
  const a = normalizeComparablePath(base)
  const b = normalizeComparablePath(target)
  if (!a || !b) return false
  if (a === b) return true
  const prefix = a.endsWith("/") ? a : a + "/"
  return b.startsWith(prefix)
}

function isAllowedPythonBin(pythonBin) {
  const raw = String(pythonBin ?? "").trim()
  if (!raw) return true
  const base = commandBaseName(raw)
  return /^(?:python(?:\d+(?:\.\d+)*)?|py|pypy\d*)$/i.test(base)
}

function classifyScriptRisk({ language = "javascript", code = "", pythonBin = "python" } = {}) {
  if (language !== "python") return { risky: false, reasons: [] }
  const src = String(code ?? "")
  const reasons = []
  if (pythonBin && !isAllowedPythonBin(pythonBin)) {
    reasons.push("非标准 Python 可执行文件（" + String(pythonBin).trim() + "）")
  }
  if (/\b(?:subprocess|pty|os\.system|os\.popen|os\.spawn\w*|os\.exec\w*)\b/.test(src)) {
    reasons.push("调用系统子进程或 Shell 命令（subprocess / os.system）")
  }
  if (/\b(?:shutil\.rmtree|os\.remove|os\.unlink|os\.rmdir|os\.removedirs|os\.chmod|os\.chown)\b/.test(src)
      || /\.(?:unlink|rmdir|write_text|write_bytes)\s*\(/.test(src)
      || /\bopen\s*\([^)]*["'][wax+][^"']*["']/.test(src)) {
    reasons.push("包含文件写入、删除或权限修改操作")
  }
  if (/\.\.[\\/]/.test(src)) {
    reasons.push("脚本路径包含上级目录穿越（..）")
  }
  if (/\b(?:ctypes|cffi|importlib|__import__)\b/.test(src) || /\b(?:eval|exec)\s*\(/.test(src)) {
    reasons.push("包含动态导入、动态代码执行或原生 FFI 调用")
  }
  if (/\b(?:socket|urllib|http\.client|requests|httpx|aiohttp)\b/.test(src)) {
    reasons.push("包含网络访问模块调用")
  }
  return {
    risky: reasons.length > 0,
    reasons: [...new Set(reasons)],
  }
}

module.exports = {
  commandBaseName,
  classifyExecRisk,
  isAllowedPythonBin,
  classifyScriptRisk,
  isSensitiveEnvKey,
  filterChildEnv,
  isInsideDir,
}
