"use strict"
const fs = require("node:fs/promises")
const fsSync = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { spawn } = require("node:child_process")
const {
  buildSafeCliEnv,
  resolveWindowsBinary,
  validateTerminalBinaryPath,
  runCliCapture,
  cleanCliText,
  buildCombinedPrompt: baseBuildCombinedPrompt,
} = require("./cli-runner-base.cjs")

const SAFE_SANDBOX_MODES = new Set(["read-only", "workspace-write"])
const ANTIGRAVITY_STRIP_KEYS = ["GEMINI_API_KEY", "GOOGLE_API_KEY"]
const TRANSIENT_STARTUP_ERROR_RE = /failed to start conversation|empty conversation id|start.?cascade.*(?:failed|empty|cancel|timeout|unavailable)/i

function sleepWithSignal(ms, signal) {
  if (ms <= 0) {
    return signal?.aborted ? Promise.reject(signal.reason ?? new Error("操作已取消")) : Promise.resolve()
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error("操作已取消")); return }
    const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? new Error("操作已取消")) }
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve() }, ms)
    timer.unref?.()
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function cleanAntigravityEnv(baseEnv = process.env, { allowedEnvVars = [] } = {}) {
  return buildSafeCliEnv(baseEnv, { stripKeys: ANTIGRAVITY_STRIP_KEYS, allowedEnvVars })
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

function runCommandCapture(cliPath, args, { cwd, stdinText, keepStdinOpen = false, timeoutMs = 15000, signal, onStart, onStdoutLine, onStderrLine, spawnImpl, allowedEnvVars = [] } = {}) {
  return runCliCapture({
    cliPath,
    defaultBin: "agy",
    displayName: "Antigravity CLI",
    notFoundHint: "请先安装 Antigravity CLI（agy）或在设置中填写正确路径",
    args,
    cwd,
    env: cleanAntigravityEnv(process.env, { allowedEnvVars }),
    stdinText,
    keepStdinOpen,
    timeoutMs,
    signal,
    onStart,
    onStdoutLine,
    onStderrLine,
    spawnImpl,
  })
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
    const safeCli = validateTerminalBinaryPath(effectiveCli)
    if (process.platform === "win32") {
      const resolved = validateTerminalBinaryPath(resolveWindowsBinary(safeCli, "agy"))
      const cmdLine = 'start "Antigravity CLI Login" cmd /k "' + resolved + '"'
      const child = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", cmdLine], {
        env: cleanAntigravityEnv(process.env),
        detached: true,
        stdio: "ignore",
        windowsVerbatimArguments: true,
      })
      child.unref()
    } else if (process.platform === "darwin") {
      const child = spawn("osascript", [
        "-e", "on run argv",
        "-e", 'tell application "Terminal" to do script (quoted form of (item 1 of argv))',
        "-e", "end run",
        "--",
        safeCli,
      ], {
        env: cleanAntigravityEnv(process.env),
        detached: true,
        stdio: "ignore",
      })
      child.unref()
    } else {
      const child = spawn(safeCli, [], {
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

function buildCombinedPrompt(options) {
  return baseBuildCombinedPrompt({ ...options, includeImageSection: true })
}

function createAntigravityCliRunner({ root, cliPath = "agy", sandbox = "read-only", allowedEnvVars = [], spawnImpl, startupRetries = 2, startupRetryDelayMs = 1500 } = {}) {
  return {
    async run(job, signal, hooks = {}) {
      const effectiveCli = job.cliPath || cliPath || "agy"
      const effectiveSandbox = SAFE_SANDBOX_MODES.has(job.sandbox || sandbox) ? (job.sandbox || sandbox) : "read-only"
      const mode = resolveExecutionMode(effectiveSandbox, job.approveForMe === true)
      const basePrompt = buildCombinedPrompt(job)
      const args = buildAntigravityExecArgs({
        model: job.model,
        sandbox: effectiveSandbox,
        approveForMe: job.approveForMe === true,
      })

      hooks.report?.(mode === "auto"
        ? "通过 Antigravity CLI 账号额度启动执行 · 自动审批已开启"
        : "通过 Antigravity CLI 账号额度启动执行…")
      if (job.approveForMe === true && effectiveSandbox !== "workspace-write") {
        const note = "当前节点开启了「自动审批」，但 Antigravity 服务的全局沙箱仍为「只读（read-only）」，因此仍以 --mode=plan 只读模式运行且会拦截终端/写入操作。如需放行自动审批，请在「Agent / 服务」中将 Antigravity 沙箱改为「允许写入工作目录」。"
        hooks.log?.("[Antigravity CLI] " + note, "warn")
        hooks.onTrace?.({
          kind: "info",
          status: "completed",
          title: "Antigravity CLI 沙箱边界提示",
          summary: "全局沙箱为 read-only，节点自动审批未生效",
          detail: note,
        })
      }
      if (Array.isArray(job.mcpServers) && job.mcpServers.length) {
        const names = job.mcpServers.map((s) => s.name || s.id).join("、")
        const note = "Antigravity CLI 复用本机 agy 全局 MCP 配置，不会按节点动态注入：" + names + "。如需按节点独立挂载 MCP，请切回 Gemini API Key 或 Codex CLI 模式。"
        hooks.log?.("[Antigravity CLI] " + note, "warn")
        hooks.onTrace?.({
          kind: "info",
          status: "completed",
          title: "Antigravity CLI MCP 边界提示",
          summary: "节点勾选的 " + job.mcpServers.length + " 个 MCP 不会动态注入 agy",
          detail: note,
        })
      }
      if (job.blueprintTools && job.blueprintTools !== "off") {
        const note = "Antigravity CLI 当前不支持动态注入节点级蓝图调度 MCP。如需在 Agent 内动态发现与调用子蓝图/外部蓝图，请切回 Gemini API Key、OpenAI API Key 或 Codex CLI 模式。"
        hooks.log?.("[Antigravity CLI] " + note, "warn")
        hooks.onTrace?.({
          kind: "info",
          status: "completed",
          title: "Antigravity CLI 蓝图工具边界提示",
          summary: "agy 暂不支持动态注入本地蓝图调度 MCP",
          detail: note,
        })
      }

      const interactive = job.interactionMode === "ask-when-needed" && typeof hooks.onAskUser === "function"
      const stringifyPayload = (val) => {
        if (val === undefined || val === null) return ""
        if (typeof val === "string") return val
        try { return JSON.stringify(val, null, 2) } catch { return String(val) }
      }
      const executeAttempt = async (promptContent) => {
        const input = { event: "user", message: { content: promptContent } }
        let result
        let turns = 0
        let streamedResponse = ""
        let promptChain = Promise.resolve()
        let questionError = null
        const toolCalls = []
        const fileChanges = []
        const enqueueInteractiveQuestion = (qInfo, ctrl) => {
          promptChain = promptChain.then(async () => {
            if (signal?.aborted) return
            ctrl.pauseTimeout()
            hooks.report?.("等待用户回复 Antigravity 提问…")
            try {
              const reply = await hooks.onAskUser(qInfo.payload)
              const frame = {
                event: "user",
                ...(qInfo.requestId ? { requestId: qInfo.requestId } : {}),
                ...(qInfo.callId ? { callId: qInfo.callId } : {}),
                message: { content: String(reply?.answer ?? "") },
                ...(qInfo.isConfirmation ? { approved: reply?.action !== "reject" } : {}),
              }
              ctrl.writeStdin(JSON.stringify(frame) + "\n")
            } catch (error) {
              questionError = error
              ctrl.endStdin()
            } finally {
              ctrl.resumeTimeout()
            }
          })
        }
        const res = await runCommandCapture(effectiveCli, args, {
          cwd: root || undefined,
          stdinText: JSON.stringify(input) + "\n",
          keepStdinOpen: interactive,
          timeoutMs: 600000,
          signal,
          spawnImpl,
          allowedEnvVars,
          onStdoutLine(line, ctrl) {
          let event
          try { event = JSON.parse(line) } catch { return }
          if (!event || typeof event !== "object") return
          const kind = String(event.event || event.type || "").toLowerCase()
          if (interactive && (kind === "ask_question" || kind === "question" || kind === "input_required" || kind === "user_input_required" || kind === "confirmation_required")) {
            enqueueInteractiveQuestion({
              payload: event.questions ? { questions: event.questions, context: event.context || event.message } : event,
              requestId: event.requestId || event.request_id || event.id || "",
              callId: event.callId || event.call_id || "",
              isConfirmation: kind === "confirmation_required",
            }, ctrl)
            return
          }
          if (kind === "result") {
            const needsInput = Boolean(event.result?.needsInput)
              || /^(?:INPUT_REQUIRED|NEEDS_INPUT|WAITING_FOR_USER)$/i.test(String(event.result?.status || ""))
            if (interactive && needsInput) {
              enqueueInteractiveQuestion({
                payload: event.result?.questions
                  ? { questions: event.result.questions, context: event.result.response }
                  : { question: event.result?.question || event.result?.response || "Antigravity 需要你的进一步输入", options: event.result?.options },
                requestId: event.result?.requestId || event.id || "",
                callId: "",
                isConfirmation: false,
              }, ctrl)
              return
            }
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
            if (interactive) ctrl.endStdin()
            return
          }
          if (kind === "step_update" && event.step_update && typeof event.step_update === "object") {
            const su = event.step_update
            const stype = String(su.step_type || "").toLowerCase()
            const state = String(su.state || "").toUpperCase()
            if (stype === "agent_response") {
              if (turns === 0) turns = 1
              if (typeof su.text_delta === "string" && su.text_delta) {
                streamedResponse += su.text_delta
              }
              if (state === "DONE" && su.usage) {
                hooks.report?.("Antigravity 推理步完成 · 第 " + Math.max(1, turns) + " 轮")
              }
            } else if (stype === "tool") {
              if (turns === 0) turns = 1
              const name = String(su.tool_name || su.tool_info?.name || "tool")
              const toolArgs = su.tool_info?.parameters
              if (state === "ACTIVE") {
                hooks.report?.("Antigravity 调用工具 · " + name.slice(0, 48))
                hooks.onTrace?.({
                  kind: "tool",
                  turn: turns,
                  status: "running",
                  title: "工具 · " + name.slice(0, 96),
                  summary: "调用中…",
                  data: { tool: name, ...(toolArgs !== undefined ? { arguments: toolArgs } : {}) },
                })
              } else if (state === "DONE" || state === "ERROR") {
                const failed = state === "ERROR" || Boolean(su.tool_info?.error)
                const outputText = stringifyPayload(su.tool_info?.output)
                const errText = stringifyPayload(su.tool_info?.error?.message || su.tool_info?.error)
                toolCalls.push({
                  turn: turns,
                  tool: name,
                  status: failed ? "failed" : "completed",
                  ...(toolArgs !== undefined ? { arguments: toolArgs } : {}),
                  ...(outputText ? { outputPreview: outputText.slice(0, 240) } : {}),
                  ...(errText ? { error: errText } : {}),
                })
                hooks.onTrace?.({
                  kind: "tool",
                  turn: turns,
                  status: failed ? "failed" : "completed",
                  title: "工具 · " + name.slice(0, 96),
                  summary: (failed ? "失败" : "完成") + (outputText ? " · " + outputText.length + " 字符" : ""),
                  detail: errText || outputText,
                  data: {
                    tool: name,
                    ...(toolArgs !== undefined ? { arguments: toolArgs } : {}),
                    ...(outputText ? { output: outputText } : {}),
                    ...(errText ? { error: errText } : {}),
                  },
                })
              }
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
            if (interactive && (name === "ask_question" || name === "ask_user")) {
              enqueueInteractiveQuestion({
                payload: toolArgs && typeof toolArgs === "object" ? toolArgs : { question: stringifyPayload(toolArgs) },
                requestId: event.requestId || event.request_id || "",
                callId: event.callId || event.call_id || event.id || "",
                isConfirmation: false,
              }, ctrl)
              return
            }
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

        await promptChain
        if (questionError) throw questionError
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
          const failErr = new Error("Antigravity CLI 执行失败：" + errMsg)
          if (turns === 0 && toolCalls.length === 0 && fileChanges.length === 0 && !streamedResponse.trim() && TRANSIENT_STARTUP_ERROR_RE.test(errMsg)) {
            failErr.retryableStartup = true
            failErr.rawCliError = errMsg
          }
          throw failErr
        }

        const finalText = String(result.response ?? "").trim() || streamedResponse.trim()
        return { result, finalText, turns, toolCalls, fileChanges }
      }

      const maxStartupRetries = Math.min(5, Math.max(0, Number.isInteger(Number(job.startupRetries)) ? Number(job.startupRetries) : startupRetries))
      const baseRetryDelayMs = Math.max(0, Number.isFinite(Number(job.startupRetryDelayMs)) ? Number(job.startupRetryDelayMs) : startupRetryDelayMs)
      let startupRetryCount = 0
      const runWithStartupRetry = async (promptContent) => {
        for (let attemptIdx = 0; ; attemptIdx++) {
          try {
            return await executeAttempt(promptContent)
          } catch (error) {
            if (!error?.retryableStartup || signal?.aborted || attemptIdx >= maxStartupRetries) {
              if (error?.retryableStartup && attemptIdx > 0) {
                throw new Error(
                  "Antigravity CLI 执行失败：" + error.rawCliError
                  + "（已自动重试 " + attemptIdx + " 次仍无法建立会话；可检查 agy 登录状态或清理 ~/.gemini/antigravity-cli 旧会话缓存后重试）"
                )
              }
              throw error
            }
            const nextNum = attemptIdx + 1
            startupRetryCount++
            const delayMs = baseRetryDelayMs * nextNum
            const retryNote = "Antigravity CLI 启动会话失败（" + error.rawCliError + "），"
              + (delayMs > 0 ? (Math.round(delayMs / 100) / 10) + "s 后" : "立即")
              + "自动第 " + nextNum + "/" + maxStartupRetries + " 次重试…"
            hooks.report?.("Antigravity 会话初始化失败，自动重试（" + nextNum + "/" + maxStartupRetries + "）…")
            hooks.log?.("[Antigravity CLI] " + retryNote, "warn")
            hooks.onTrace?.({
              kind: "info",
              status: "completed",
              title: "Antigravity CLI 启动会话重试",
              summary: "第 " + nextNum + "/" + maxStartupRetries + " 次重试（" + error.rawCliError.slice(0, 80) + "）",
              detail: retryNote,
            })
            await sleepWithSignal(delayMs, signal)
          }
        }
      }

      const formatDenied = (resObj) => (resObj?.denied_actions || [])
        .map((d) => String(d?.display_name || d?.action || "tool"))
        .filter(Boolean)
        .join("、") || "未授权工具"

      let attempt = await runWithStartupRetry(basePrompt)
      let retriedAfterDenied = ""
      if (!attempt.finalText && Array.isArray(attempt.result.denied_actions) && attempt.result.denied_actions.length > 0) {
        const deniedList = formatDenied(attempt.result)
        if (mode === "plan" && job.allowDeniedRetry !== false) {
          retriedAfterDenied = deniedList
          const retryNote = "Antigravity CLI 在只读模式下尝试调用被禁工具（" + deniedList + "），已自动改用纯文本无工具模式重试一次。"
          hooks.report?.("已拦截未授权操作（" + deniedList + "），自动以纯文本模式重试…")
          hooks.log?.("[Antigravity CLI] " + retryNote, "warn")
          hooks.onTrace?.({
            kind: "info",
            status: "completed",
            title: "Antigravity CLI 无工具自动重试",
            summary: "拦截 " + deniedList + " 后自动重试",
            detail: retryNote,
          })
          const retryPrompt = "[执行边界提醒]\n你上一次在无头只读模式下尝试调用的外部工具（" + deniedList
            + "）已被安全策略拦截。严格禁止调用 Bash、终端命令、文件读写或任何需要审批的工具；请直接基于下方已有信息完成推理并输出最终正文。\n\n"
            + basePrompt
          attempt = await runWithStartupRetry(retryPrompt)
        }
      }

      if (!attempt.finalText && Array.isArray(attempt.result.denied_actions) && attempt.result.denied_actions.length > 0) {
        const deniedList = formatDenied(attempt.result)
        if (job.approveForMe === true && effectiveSandbox !== "workspace-write") {
          throw new Error(
            "Antigravity CLI 在无头模式下尝试执行未授权操作（" + deniedList
            + "）而被自动拦截，未产出正文。当前 Antigravity 服务处于「只读（read-only）」沙箱，即使节点开启了自动审批也不会放行终端/写入工具；请在提示词中禁止调用终端/写入工具，或在「Agent / 服务」中将 Antigravity 沙箱切换为「允许写入工作目录」。"
          )
        }
        throw new Error(
          "Antigravity CLI 在无头模式下尝试执行未授权操作（" + deniedList
          + "）而被自动拦截，未产出正文。请在只读分析节点禁止调用终端/写入工具，或将 Antigravity 沙箱设为「允许写入工作目录」后开启自动审批。"
        )
      }
      return {
        response: attempt.finalText || "(Antigravity CLI 未返回文本内容)",
        trace: {
          authMode: "antigravity-cli",
          sandbox: effectiveSandbox,
          mode,
          approveForMe: mode === "auto",
          turns: Math.max(1, attempt.turns),
          toolCalls: attempt.toolCalls,
          ...(attempt.fileChanges.length ? { fileChanges: attempt.fileChanges } : {}),
          ...(retriedAfterDenied ? { retriedAfterDenied } : {}),
          ...(startupRetryCount ? { startupRetries: startupRetryCount } : {}),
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
