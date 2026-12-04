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

module.exports = {
  commandBaseName,
  classifyExecRisk,
  isSensitiveEnvKey,
  filterChildEnv,
}
