"use strict"
const { asRecord } = require("../sdk/node.cjs")
const { parseSchemaText, verifyStructuredOutput } = require("../sdk/json-contract.cjs")
const {
  ASK_USER_TOOL_NAME,
  ASK_USER_TOOL_DESCRIPTION,
  ASK_USER_TOOL_SCHEMA,
  INTERACTIVE_SYSTEM_HINT,
} = require("../sdk/agent-question.cjs")
const {
  LIST_BLUEPRINTS_TOOL_NAME,
  RUN_BLUEPRINT_TOOL_NAME,
  LIST_BLUEPRINTS_TOOL_DESCRIPTION,
  LIST_BLUEPRINTS_TOOL_SCHEMA,
  RUN_BLUEPRINT_TOOL_DESCRIPTION,
  RUN_BLUEPRINT_TOOL_SCHEMA,
  BLUEPRINT_TOOLS_SYSTEM_HINT,
  normalizeBlueprintToolMode,
} = require("../sdk/blueprint-tool.cjs")
const {
  DEFAULT_MAX_TOOL_RESULT_CHARS,
  DEFAULT_MAX_CONTEXT_CHARS,
  compactHeadTail,
  compactConversationHistory,
  parseAgentContext,
  buildProviderMessages,
  buildUpdatedAgentContext,
} = require("../sdk/agent-context.cjs")
const { buildSkillsPrompt } = require("./skills.cjs")
const { createHttpMcpClient } = require("./mcp.cjs")
const {
  PROVIDER_PRESETS,
  registerProviderPreset,
  getProviderPreset,
  listProviderPresets,
  getPresetModels,
  defaultAgents,
  normalizeAgentProfile,
  createOpenAIChatProvider,
  createOpenAIResponsesProvider,
  createAnthropicProvider,
  createGeminiProvider,
  resolveGeminiGenerateEndpoint,
  createProviderRegistry,
  createCliRunnerRegistry,
} = require("./agent-providers.cjs")

function buildOutputContractInstruction(outputFormat, schemaObj) {
  if (outputFormat === "json") {
    return "[输出格式契约]\n最终回复必须是合法的 JSON（对象或数组），请直接输出纯 JSON 或使用 ```json 代码块包裹，不要省略闭合括号或添加破坏解析的注释。"
  }
  if (outputFormat === "json-schema" && schemaObj) {
    return "[输出格式契约]\n最终回复必须是严格符合以下 JSON Schema 的合法 JSON，不要输出违背字段类型或缺少必填项的内容：\n```json\n"
      + JSON.stringify(schemaObj, null, 2) + "\n```"
  }
  return ""
}

function buildContractRepairPrompt(errors, outputFormat, schemaObj, previousOutput = "") {
  const lines = [
    "你的上一次回复未通过结构化输出契约校验，请只修正格式与字段问题并直接返回合法的 JSON：",
    "",
    "校验失败原因：",
    ...errors.map((err, idx) => (idx + 1) + ". " + err),
  ]
  if (outputFormat === "json-schema" && schemaObj) {
    lines.push("", "目标 JSON Schema：", "```json", JSON.stringify(schemaObj, null, 2), "```")
  }
  if (previousOutput) {
    lines.push("", "上一次待修复输出：", compactHeadTail(previousOutput, 8192).text)
  }
  return lines.join("\n")
}

async function runOutputVerificationLoop({ initialResponse, outputFormat, parsedSchema, maxRepairAttempts, repairFn, hooks }) {
  if (outputFormat !== "json" && outputFormat !== "json-schema") {
    const passive = verifyStructuredOutput(initialResponse, "text")
    return { response: initialResponse, json: passive.value, repairs: [] }
  }
  let currentResponse = String(initialResponse ?? "")
  const repairs = []
  const limit = Math.min(3, Math.max(0, Number.isInteger(Number(maxRepairAttempts)) ? Number(maxRepairAttempts) : 2))

  for (let attempt = 0; attempt <= limit; attempt++) {
    const check = verifyStructuredOutput(currentResponse, outputFormat, parsedSchema)
    hooks.onTrace?.({
      id: "contract-verify-" + attempt,
      kind: check.ok ? "info" : "error",
      status: check.ok ? "completed" : "failed",
      title: attempt === 0 ? "输出契约校验" : ("契约校验 · 第 " + attempt + " 次修复后"),
      summary: check.ok
        ? (outputFormat === "json-schema" ? "通过 JSON Schema 校验" : "合法 JSON 校验通过")
        : check.errors[0],
      detail: check.ok ? (check.rawJson || JSON.stringify(check.value, null, 2)) : check.errors.join("\n"),
    })
    if (check.ok) {
      return { response: currentResponse, json: check.value, repairs }
    }
    if (attempt >= limit || typeof repairFn !== "function") {
      throw new Error(
        "AI 输出未满足结构化契约"
        + (attempt > 0 ? "（已尝试 " + attempt + " 次修复）" : "")
        + "：" + check.errors.join("；")
      )
    }
    const nextAttempt = attempt + 1
    hooks.report?.("输出契约校验失败，第 " + nextAttempt + " / " + limit + " 次自动修复…")
    hooks.onTrace?.({
      id: "contract-repair-" + nextAttempt,
      kind: "turn",
      status: "running",
      title: "契约修复 · 第 " + nextAttempt + " 次",
      summary: check.errors[0],
      detail: check.errors.join("\n"),
    })
    const repaired = await repairFn({
      attempt: nextAttempt,
      errors: check.errors,
      previousResponse: currentResponse,
    })
    currentResponse = String(repaired ?? "")
    repairs.push({ attempt: nextAttempt, errors: check.errors })
    hooks.onTrace?.({
      id: "contract-repair-" + nextAttempt,
      kind: "turn",
      status: "completed",
      title: "契约修复 · 第 " + nextAttempt + " 次",
      summary: "已返回修复输出（" + currentResponse.length + " 字符）",
      detail: currentResponse,
    })
  }
  return { response: currentResponse, json: null, repairs }
}

function bytesToBase64(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let binary = ""
  const chunk = 0x8000
  for (let offset = 0; offset < view.length; offset += chunk) {
    binary += String.fromCharCode(...view.subarray(offset, offset + chunk))
  }
  return btoa(binary)
}

function mimeForImage(filename) {
  const ext = String(filename ?? "").toLowerCase().split(".").pop()
  const map = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", bmp: "image/bmp" }
  return map[ext] ?? "image/png"
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error("执行已取消")); return }
    const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? new Error("执行已取消")) }
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve() }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function safeWireName(serverIndex, toolName, usedNames = null) {
  const clean = String(toolName ?? "tool").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 44)
  const base = "mcp_" + serverIndex + "_" + clean
  if (!usedNames || !usedNames.has(base)) return base
  let suffix = 2
  while (usedNames.has(base + "_" + suffix)) suffix++
  return base + "_" + suffix
}

function createAgentRuntime({
  settings,
  demo = false,
  io,
  mcpClientFactory,
  loadWorkspaceSkills,
  cliRunners,
  codexCliRunner,
  antigravityCliRunner,
  fetchImpl = globalThis.fetch,
  providerRegistry = createProviderRegistry(),
} = {}) {
  const runnerRegistry = cliRunners && typeof cliRunners.get === "function"
    ? cliRunners
    : createCliRunnerRegistry(cliRunners)
  if (codexCliRunner && !runnerRegistry.has("codex-cli")) runnerRegistry.register("codex-cli", codexCliRunner)
  if (antigravityCliRunner && !runnerRegistry.has("antigravity-cli")) runnerRegistry.register("antigravity-cli", antigravityCliRunner)

  const defaultMcpFactory = (server) => {
    if (server.transport === "stdio") {
      throw new Error("Stdio MCP 服务「" + server.name + "」仅支持在桌面版或 CLI 环境中运行，Web 版请使用 HTTP MCP 服务")
    }
    return createHttpMcpClient(server, fetchImpl)
  }
  const makeMcpClient = mcpClientFactory ?? defaultMcpFactory

  async function resolveSkills(skillIds) {
    if (!skillIds.length) return []
    const catalog = new Map()
    for (const skill of settings?.skills ?? []) catalog.set(skill.id, skill)
    if (typeof loadWorkspaceSkills === "function") {
      for (const skill of (await loadWorkspaceSkills()) ?? []) {
        if (!catalog.has(skill.id)) catalog.set(skill.id, skill)
      }
    }
    const resolved = []
    for (const id of skillIds) {
      const found = catalog.get(id)
      if (!found) throw new Error("找不到已绑定的 Skill：" + id)
      resolved.push(found)
    }
    return resolved
  }

  function resolvePlan(request) {
    const profile = request.agentId ? (settings?.agents ?? []).find((item) => item.id === request.agentId) : null
    if (request.agentId && request.agentId !== "inline" && !profile) {
      throw new Error("找不到 Agent 配置：" + request.agentId)
    }
    const providerId = request.provider || profile?.provider || "codex"
    const providerConfig = settings?.providers?.[providerId] ?? {}
    const preset = getProviderPreset(providerId) ?? PROVIDER_PRESETS.custom
    const cliAuth = preset.cliAuth ?? null
    const cliAuthMode = cliAuth && providerConfig.authMode === cliAuth.mode ? cliAuth.mode : ""
    const explicitModel = request.model || profile?.model || ""
    const isCliPresetModel = Boolean(providerConfig.model && (preset.cliModels ?? []).some((m) => m.id === providerConfig.model))
    const model = cliAuthMode
      ? (explicitModel || (providerConfig.model && (isCliPresetModel || providerConfig.model !== preset.model) ? providerConfig.model : ""))
      : (explicitModel || providerConfig.model || preset.model)
    const systemPrompt = [profile?.systemPrompt, request.systemPrompt].filter((part) => typeof part === "string" && part.trim()).join("\n\n")
    const skillIds = [...new Set([...(profile?.skills ?? []), ...(request.skills ?? [])])]
    const mcpServerIds = [...new Set([...(profile?.mcpServers ?? []), ...(request.mcpServers ?? [])])]
    const maxSteps = Math.min(20, Math.max(1, Number(request.maxSteps ?? profile?.maxSteps ?? 8)))
    const outputFormat = ["json", "json-schema"].includes(request.outputFormat) ? request.outputFormat : "text"
    const outputSchema = outputFormat === "json-schema" ? request.outputSchema : undefined
    const interactionMode = request.interactionMode === "ask-when-needed" ? "ask-when-needed" : "autonomous"
    const blueprintTools = normalizeBlueprintToolMode(request.blueprintTools ?? profile?.blueprintTools)
    const blueprintToolsDir = String(request.blueprintToolsDir ?? profile?.blueprintToolsDir ?? "").trim()
    const repairAttempts = Number.isInteger(Number(request.repairAttempts))
      ? Math.min(3, Math.max(0, Number(request.repairAttempts)))
      : 2
    const maxToolResultChars = Number.isFinite(Number(request.maxToolResultChars)) && Number(request.maxToolResultChars) >= 256
      ? Number(request.maxToolResultChars)
      : DEFAULT_MAX_TOOL_RESULT_CHARS
    const maxContextChars = Number.isFinite(Number(request.maxContextChars)) && Number(request.maxContextChars) >= 2048
      ? Number(request.maxContextChars)
      : DEFAULT_MAX_CONTEXT_CHARS
    return {
      agentName: profile?.name || preset.label,
      providerId,
      providerConfig,
      cliAuth,
      cliAuthMode,
      model,
      systemPrompt,
      skillIds,
      mcpServerIds,
      maxSteps,
      interactionMode,
      blueprintTools,
      blueprintToolsDir,
      outputFormat,
      outputSchema,
      repairAttempts,
      maxToolResultChars,
      maxContextChars,
    }
  }

  async function run(request, signal, hooks = {}) {
    signal?.throwIfAborted()
    const plan = resolvePlan(request)
    let parsedSchema = null
    if (plan.outputFormat === "json-schema") {
      const checkedSchema = parseSchemaText(plan.outputSchema)
      if (!checkedSchema.ok) throw new Error(checkedSchema.error)
      parsedSchema = checkedSchema.schema
    }
    const allowAskUser = plan.interactionMode === "ask-when-needed" && typeof hooks.onAskUser === "function"
    const allowBlueprintTools = plan.blueprintTools !== "off"
      && typeof hooks.onListBlueprints === "function"
      && typeof hooks.onRunBlueprint === "function"
    const contractInstruction = buildOutputContractInstruction(plan.outputFormat, parsedSchema)
    const effectiveSystemPrompt = [
      plan.systemPrompt,
      allowAskUser ? INTERACTIVE_SYSTEM_HINT : "",
      allowBlueprintTools ? BLUEPRINT_TOOLS_SYSTEM_HINT : "",
      contractInstruction,
    ].filter(Boolean).join("\n\n")
    const skills = await resolveSkills(plan.skillIds)
    hooks.onSkills?.(skills)

    const serversById = new Map((settings?.mcpServers ?? []).map((item) => [item.id, item]))
    const authMode = plan.cliAuthMode || "api-key"
    const imagePaths = (request.images ?? []).map((img) => (typeof img === "string" ? img : img?.path)).filter(Boolean)
    const parsedContext = parseAgentContext(request.context)
    const emitContext = request.emitContext === true
    const includeStaticContext = parsedContext.staticData !== undefined && (!parsedContext.isMemory || parsedContext.history.length === 0)
    const extrasBlock = request.extras && Object.keys(request.extras).length
      ? "\n\n附加输入:\n" + JSON.stringify(request.extras, null, 2)
      : ""
    const contextBlock = includeStaticContext
      ? "\n\n上下文数据:\n" + JSON.stringify(parsedContext.staticData, null, 2)
      : ""
    const userTurnText = String(request.prompt ?? "") + contextBlock + extrasBlock
    const buildNextContext = (assistantText) => (
      emitContext
        ? buildUpdatedAgentContext({
          parsedContext,
          userText: userTurnText,
          assistantText,
          imagePaths,
          maxContextChars: plan.maxContextChars,
          meta: {
            lastAgent: plan.agentName,
            lastProvider: plan.providerId,
            lastModel: plan.model || (authMode === "api-key" ? "" : authMode + "-default"),
          },
        })
        : undefined
    )
    hooks.onTrace?.({
      kind: "input",
      title: "组装输入快照",
      summary: plan.agentName + " · " + plan.providerId + (plan.model ? " / " + plan.model : "")
        + " · " + String(request.prompt ?? "").length + " 字符"
        + (imagePaths.length ? " · " + imagePaths.length + " 图" : "")
        + (parsedContext.history.length ? " · 记忆 " + parsedContext.history.length + " 条" : "")
        + (skills.length ? " · " + skills.length + " Skills" : "")
        + (plan.mcpServerIds.length ? " · " + plan.mcpServerIds.length + " MCP" : "")
        + (plan.outputFormat !== "text" ? " · 契约:" + plan.outputFormat : ""),
      data: {
        agentName: plan.agentName,
        provider: plan.providerId,
        authMode,
        model: plan.model || (authMode === "api-key" ? "" : authMode + "-default"),
        outputFormat: plan.outputFormat,
        emitContext,
        ...(parsedContext.history.length ? { memoryMessages: parsedContext.history.length } : {}),
        ...(parsedSchema ? { outputSchema: parsedSchema } : {}),
        systemPrompt: effectiveSystemPrompt,
        skills: skills.map((s) => ({ id: s.id, name: s.name, description: s.description || "" })),
        mcpServers: plan.mcpServerIds.map((id) => serversById.get(id)?.name || id),
        prompt: String(request.prompt ?? ""),
        ...(includeStaticContext ? { context: parsedContext.staticData } : {}),
        ...(request.extras && Object.keys(request.extras).length ? { extras: request.extras } : {}),
        ...(imagePaths.length ? { images: imagePaths } : {}),
      },
    })
    if (plan.cliAuthMode) {
      const cliMode = plan.cliAuthMode
      const cliBadge = plan.cliAuth?.badge || cliMode
      const resolvedServers = plan.mcpServerIds.map((serverId) => {
        const server = serversById.get(serverId)
        if (!server) throw new Error("找不到已绑定的 MCP 服务：" + serverId)
        return server
      })
      if (demo) {
        hooks.report?.("模拟 " + plan.agentName + "（" + cliBadge + "）推理中")
        hooks.onTrace?.({ id: "turn-1", kind: "turn", turn: 1, status: "running", title: "模拟第 1 轮推理", summary: cliBadge + "（演示）" })
        await sleep(300, signal)
        let userReplyNote = ""
        if (allowAskUser) {
          const reply = await hooks.onAskUser({
            question: "（演示模式）请确认本次任务偏好的输出方式：",
            options: ["简洁要点", "详细分析"],
            multiSelect: false,
            allowCustom: true,
            context: "你开启了「遇疑问向用户提问」，演示模式会触发一次交互提问。",
          })
          userReplyNote = "用户答复：" + String(reply?.answer || "").trim()
        }
        let demoBlueprintNote = ""
        if (allowBlueprintTools) {
          const listed = await hooks.onListBlueprints({})
          const firstSub = listed?.subgraphs?.[0]
          const firstBp = listed?.blueprints?.find((b) => !b.isCurrentBlueprint && !b.parseError)
          if (firstSub) {
            const ran = await hooks.onRunBlueprint({ targetType: "subgraph", subgraphId: firstSub.id, inputs: {} }, { turn: 1 })
            demoBlueprintNote = "已演示调用子蓝图「" + firstSub.name + "」" + (ran?.outputs && Object.keys(ran.outputs).length ? "（返回 " + Object.keys(ran.outputs).length + " 项输出）" : "")
          } else if (firstBp) {
            const ran = await hooks.onRunBlueprint({ targetType: "blueprint", path: firstBp.path, inputs: {} }, { turn: 1 })
            demoBlueprintNote = "已演示调用外部蓝图「" + firstBp.name + "」" + (ran?.outputs && Object.keys(ran.outputs).length ? "（返回 " + Object.keys(ran.outputs).length + " 项输出）" : "")
          }
        }
        const parts = ["模拟 " + plan.agentName + "（" + cliBadge + (plan.model ? " / " + plan.model : "") + "）已接收提示词"]
        if (userReplyNote) parts.push(userReplyNote)
        if (demoBlueprintNote) parts.push(demoBlueprintNote)
        if (parsedContext.history.length) parts.push("延续 " + parsedContext.history.length + " 条历史消息")
        if (request.images?.length) parts.push(request.images.length + " 张图片")
        if (skills.length) parts.push(skills.length + " 个 Skill")
        if (resolvedServers.length) parts.push(resolvedServers.length + " 个 MCP 服务")
        const rawDemo = parts.join(" · ")
        const response = plan.outputFormat === "json" ? JSON.stringify({ demo: true, summary: rawDemo }, null, 2) : rawDemo
        hooks.onTrace?.({ id: "turn-1", kind: "turn", turn: 1, status: "completed", title: "模拟第 1 轮推理", summary: cliBadge + "（演示完成）" })
        hooks.onTrace?.({ kind: "message", turn: 1, status: "completed", title: "模拟回复", summary: response.length + " 字符", detail: response })
        return {
          response,
          json: plan.outputFormat === "json" ? { demo: true, summary: rawDemo } : null,
          ...(emitContext ? { context: buildNextContext(response) } : {}),
          trace: {
            agentName: plan.agentName,
            provider: plan.providerId,
            authMode: cliMode,
            model: plan.model || (cliMode + "-default"),
            skills: skills.map((s) => s.name),
            mcpServers: resolvedServers.map((s) => s.name),
            turns: 1,
            toolCalls: [],
            demo: true,
          },
        }
      }
      const cliRunner = runnerRegistry.get(cliMode)
      if (!cliRunner?.run) {
        throw new Error(plan.cliAuth?.webUnsupportedMsg || ("CLI 认证模式（" + cliMode + "）仅支持在桌面版或 CLI 环境中运行"))
      }
      const out = await cliRunner.run({
        prompt: request.prompt,
        systemPrompt: effectiveSystemPrompt,
        skillsPrompt: buildSkillsPrompt(skills),
        history: parsedContext.history,
        maxContextChars: plan.maxContextChars,
        context: includeStaticContext ? parsedContext.staticData : undefined,
        extras: request.extras,
        images: request.images ?? [],
        model: plan.model,
        mcpServers: resolvedServers,
        cliPath: plan.providerConfig.cliPath,
        sandbox: plan.providerConfig.sandbox,
        approveForMe: request.approveForMe === true,
        interactionMode: allowAskUser ? "ask-when-needed" : "autonomous",
        blueprintTools: allowBlueprintTools ? plan.blueprintTools : "off",
        blueprintToolsDir: plan.blueprintToolsDir,
      }, signal, hooks)
      const verified = await runOutputVerificationLoop({
        initialResponse: out.response,
        outputFormat: plan.outputFormat,
        parsedSchema,
        maxRepairAttempts: plan.repairAttempts,
        hooks,
        repairFn: async ({ errors, previousResponse }) => {
          const repaired = await cliRunner.run({
            prompt: buildContractRepairPrompt(errors, plan.outputFormat, parsedSchema, previousResponse),
            systemPrompt: effectiveSystemPrompt,
            skillsPrompt: "",
            images: [],
            model: plan.model,
            mcpServers: [],
            cliPath: plan.providerConfig.cliPath,
            sandbox: "read-only",
            approveForMe: false,
          }, signal, hooks)
          return repaired.response
        },
      })
      return {
        response: verified.response,
        json: verified.json,
        ...(emitContext ? { context: buildNextContext(verified.response) } : {}),
        trace: {
          agentName: plan.agentName,
          provider: plan.providerId,
          authMode: cliMode,
          sandbox: out.trace?.sandbox ?? plan.providerConfig.sandbox ?? "read-only",
          ...(out.trace?.mode ? { mode: out.trace.mode } : {}),
          approveForMe: out.trace?.approveForMe === true,
          model: plan.model || (cliMode + "-default"),
          skills: skills.map((s) => s.name),
          mcpServers: resolvedServers.map((s) => s.name),
          turns: (out.trace?.turns ?? 1) + verified.repairs.length,
          toolCalls: out.trace?.toolCalls ?? [],
          ...(verified.repairs.length ? { repairs: verified.repairs } : {}),
          ...(out.trace?.fileChanges ? { fileChanges: out.trace.fileChanges } : {}),
          ...(out.trace?.usage ? { usage: out.trace.usage } : {}),
        },
      }
    }

    const connectedClients = []
    const toolIndex = new Map()
    const tools = []
    try {
      if (allowAskUser) {
        toolIndex.set(ASK_USER_TOOL_NAME, {
          builtinAskUser: true,
          server: { id: "bp-builtin", name: "用户交互" },
          toolName: ASK_USER_TOOL_NAME,
        })
        tools.push({
          wireName: ASK_USER_TOOL_NAME,
          serverId: "bp-builtin",
          toolName: ASK_USER_TOOL_NAME,
          description: ASK_USER_TOOL_DESCRIPTION,
          inputSchema: ASK_USER_TOOL_SCHEMA,
        })
      }
      if (allowBlueprintTools) {
        toolIndex.set(LIST_BLUEPRINTS_TOOL_NAME, {
          builtinBlueprintTool: "list",
          server: { id: "bp-builtin-blueprint", name: "蓝图调度" },
          toolName: LIST_BLUEPRINTS_TOOL_NAME,
        })
        tools.push({
          wireName: LIST_BLUEPRINTS_TOOL_NAME,
          serverId: "bp-builtin-blueprint",
          toolName: LIST_BLUEPRINTS_TOOL_NAME,
          description: LIST_BLUEPRINTS_TOOL_DESCRIPTION,
          inputSchema: LIST_BLUEPRINTS_TOOL_SCHEMA,
        })
        toolIndex.set(RUN_BLUEPRINT_TOOL_NAME, {
          builtinBlueprintTool: "run",
          server: { id: "bp-builtin-blueprint", name: "蓝图调度" },
          toolName: RUN_BLUEPRINT_TOOL_NAME,
        })
        tools.push({
          wireName: RUN_BLUEPRINT_TOOL_NAME,
          serverId: "bp-builtin-blueprint",
          toolName: RUN_BLUEPRINT_TOOL_NAME,
          description: RUN_BLUEPRINT_TOOL_DESCRIPTION,
          inputSchema: RUN_BLUEPRINT_TOOL_SCHEMA,
        })
      }
      for (const [index, serverId] of plan.mcpServerIds.entries()) {
        signal?.throwIfAborted()
        const server = serversById.get(serverId)
        if (!server) throw new Error("找不到已绑定的 MCP 服务：" + serverId)
        const client = makeMcpClient(server)
        await client.connect(signal)
        connectedClients.push(client)
        const discovered = await client.listTools(signal)
        for (const tool of discovered) {
          const wireName = safeWireName(index, tool.name, toolIndex)
          toolIndex.set(wireName, { client, server, toolName: tool.name })
          tools.push({
            wireName,
            serverId: server.id,
            toolName: tool.name,
            description: "[" + server.name + "] " + (tool.description || tool.name),
            inputSchema: tool.inputSchema,
          })
        }
      }
      hooks.onMcpReady?.({ servers: connectedClients.map((c) => c.name), tools })

      const hasKey = Boolean(plan.providerConfig?.apiKey)
        || /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/i.test(plan.providerConfig?.endpoint ?? "")
      if (demo && !hasKey) {
        hooks.report?.("模拟 " + plan.agentName + " 推理中")
        hooks.onTrace?.({ id: "turn-1", kind: "turn", turn: 1, status: "running", title: "模拟第 1 轮推理", summary: plan.providerId + " / " + plan.model })
        await sleep(300, signal)
        let userReplyNote = ""
        if (allowAskUser) {
          const reply = await hooks.onAskUser({
            question: "（演示模式）请确认本次任务偏好的输出方式：",
            options: ["简洁要点", "详细分析"],
            multiSelect: false,
            allowCustom: true,
            context: "你开启了「遇疑问向用户提问」，演示模式会触发一次交互提问。",
          })
          userReplyNote = "用户答复：" + String(reply?.answer || "").trim()
        }
        let demoBlueprintNote = ""
        if (allowBlueprintTools) {
          const listed = await hooks.onListBlueprints({})
          const firstSub = listed?.subgraphs?.[0]
          const firstBp = listed?.blueprints?.find((b) => !b.isCurrentBlueprint && !b.parseError)
          if (firstSub) {
            const ran = await hooks.onRunBlueprint({ targetType: "subgraph", subgraphId: firstSub.id, inputs: {} }, { turn: 1 })
            demoBlueprintNote = "已演示调用子蓝图「" + firstSub.name + "」" + (ran?.outputs && Object.keys(ran.outputs).length ? "（返回 " + Object.keys(ran.outputs).length + " 项输出）" : "")
          } else if (firstBp) {
            const ran = await hooks.onRunBlueprint({ targetType: "blueprint", path: firstBp.path, inputs: {} }, { turn: 1 })
            demoBlueprintNote = "已演示调用外部蓝图「" + firstBp.name + "」" + (ran?.outputs && Object.keys(ran.outputs).length ? "（返回 " + Object.keys(ran.outputs).length + " 项输出）" : "")
          }
        }
        const parts = ["模拟 " + plan.agentName + "（" + plan.providerId + " / " + plan.model + "）已接收提示词"]
        if (userReplyNote) parts.push(userReplyNote)
        if (demoBlueprintNote) parts.push(demoBlueprintNote)
        if (parsedContext.history.length) parts.push("延续 " + parsedContext.history.length + " 条历史消息")
        if (request.images?.length) parts.push(request.images.length + " 张图片")
        if (skills.length) parts.push(skills.length + " 个 Skill")
        if (tools.length) parts.push(tools.length + " 个 MCP 工具")
        const rawDemo = parts.join(" · ")
        const response = plan.outputFormat === "json" ? JSON.stringify({ demo: true, summary: rawDemo }, null, 2) : rawDemo
        hooks.onTrace?.({ id: "turn-1", kind: "turn", turn: 1, status: "completed", title: "模拟第 1 轮推理", summary: plan.providerId + " / " + plan.model + "（演示完成）" })
        hooks.onTrace?.({ kind: "message", turn: 1, status: "completed", title: "模拟回复", summary: response.length + " 字符", detail: response })
        return {
          response,
          json: plan.outputFormat === "json" ? { demo: true, summary: rawDemo } : null,
          ...(emitContext ? { context: buildNextContext(response) } : {}),
          trace: {
            agentName: plan.agentName,
            provider: plan.providerId,
            model: plan.model,
            skills: skills.map((s) => s.name),
            mcpServers: connectedClients.map((c) => c.name),
            turns: 1,
            toolCalls: [],
            demo: true,
          },
        }
      }

      const provider = providerRegistry.create(plan.providerId, plan.providerConfig, fetchImpl)
      const fullSystemPrompt = [effectiveSystemPrompt, buildSkillsPrompt(skills)].filter(Boolean).join("\n\n")
      const encodedImages = []
      for (const image of request.images ?? []) {
        const bytes = await io.readBinary(image.path)
        encodedImages.push({ mime: mimeForImage(image.path), base64: bytesToBase64(bytes) })
      }
      const messages = buildProviderMessages(parsedContext.history, { text: userTurnText, images: encodedImages })
      const toolTrace = []
      const contextGuardEvents = []
      const formatUsageSummary = (usage) => {
        if (!asRecord(usage)) return ""
        const inp = usage.input_tokens ?? usage.prompt_tokens ?? usage.promptTokenCount
        const out = usage.output_tokens ?? usage.completion_tokens ?? usage.candidatesTokenCount
        const total = usage.total_tokens ?? usage.totalTokenCount
        const parts = []
        if (Number.isFinite(inp)) parts.push("in " + inp)
        if (Number.isFinite(out)) parts.push("out " + out)
        if (!parts.length && Number.isFinite(total)) parts.push("total " + total)
        return parts.join(" / ")
      }

      for (let turn = 1; turn <= plan.maxSteps; turn++) {
        signal?.throwIfAborted()
        const compacted = compactConversationHistory(messages, plan.maxContextChars)
        if (compacted.compacted) {
          const note = "原 " + compacted.beforeChars + " → " + compacted.afterChars + " 字符（压缩 " + compacted.touched + " 条，软上限 " + plan.maxContextChars + "）"
          contextGuardEvents.push({ turn, type: "history", beforeChars: compacted.beforeChars, afterChars: compacted.afterChars, touched: compacted.touched })
          hooks.onTrace?.({
            kind: "info",
            turn,
            status: "completed",
            title: "上下文防护 · 历史预算压缩",
            summary: note,
          })
        }
        const turnStarted = performance.now()
        hooks.report?.("第 " + turn + " 轮推理 · " + plan.model)
        hooks.onTrace?.({
          id: "turn-" + turn,
          kind: "turn",
          turn,
          status: "running",
          title: "第 " + turn + " 轮推理",
          summary: plan.model + (tools.length ? " · " + tools.length + " 可用工具" : ""),
        })
        const reply = await provider.complete({
          model: plan.model,
          systemPrompt: fullSystemPrompt,
          messages,
          tools,
        }, signal)
        const turnElapsedMs = Math.round(performance.now() - turnStarted)
        const usageText = formatUsageSummary(reply.usage)
        hooks.onTrace?.({
          id: "turn-" + turn,
          kind: "turn",
          turn,
          status: "completed",
          title: "第 " + turn + " 轮推理",
          summary: [turnElapsedMs + " ms", usageText, reply.toolCalls?.length ? (reply.toolCalls.length + " 个工具调用") : "最终回复"].filter(Boolean).join(" · "),
          ...(reply.usage ? { data: { usage: reply.usage, durationMs: turnElapsedMs } } : {}),
        })
        if (typeof reply.reasoning === "string" && reply.reasoning.trim()) {
          hooks.onTrace?.({
            kind: "reasoning",
            turn,
            status: "completed",
            title: "模型思考 · 第 " + turn + " 轮",
            summary: reply.reasoning.trim().length + " 字符",
            detail: reply.reasoning.trim(),
          })
        }
        if (!reply.toolCalls?.length) {
          if (typeof reply.text === "string" && reply.text.trim()) {
            hooks.onTrace?.({
              kind: "message",
              turn,
              status: "completed",
              title: "最终回复",
              summary: reply.text.trim().length + " 字符",
              detail: reply.text.trim(),
            })
          }
          const verified = await runOutputVerificationLoop({
            initialResponse: reply.text,
            outputFormat: plan.outputFormat,
            parsedSchema,
            maxRepairAttempts: plan.repairAttempts,
            hooks,
            repairFn: async ({ errors, previousResponse }) => {
              messages.push({ role: "assistant", text: previousResponse })
              messages.push({ role: "user", text: buildContractRepairPrompt(errors, plan.outputFormat, parsedSchema) })
              compactConversationHistory(messages, plan.maxContextChars)
              const fixReply = await provider.complete({
                model: plan.model,
                systemPrompt: fullSystemPrompt,
                messages,
                tools: [],
              }, signal)
              return fixReply.text
            },
          })
          return {
            response: verified.response,
            json: verified.json,
            ...(emitContext ? { context: buildNextContext(verified.response) } : {}),
            trace: {
              agentName: plan.agentName,
              provider: plan.providerId,
              model: plan.model,
              skills: skills.map((s) => s.name),
              mcpServers: connectedClients.map((c) => c.name),
              turns: turn + verified.repairs.length,
              toolCalls: toolTrace,
              ...(verified.repairs.length ? { repairs: verified.repairs } : {}),
              ...(contextGuardEvents.length ? { contextGuards: contextGuardEvents } : {}),
              ...(reply.usage ? { usage: reply.usage } : {}),
            },
          }
        }
        if (typeof reply.text === "string" && reply.text.trim()) {
          hooks.onTrace?.({
            kind: "message",
            turn,
            status: "completed",
            title: "阶段说明 · 第 " + turn + " 轮",
            summary: reply.text.trim().length + " 字符",
            detail: reply.text.trim(),
          })
        }
        messages.push({ role: "assistant", text: reply.text || "", toolCalls: reply.toolCalls })
        for (const call of reply.toolCalls) {
          signal?.throwIfAborted()
          const target = toolIndex.get(call.name)
          if (!target) {
            const missing = "错误：未找到工具 " + call.name
            toolTrace.push({ turn, tool: call.name, error: missing })
            hooks.onTrace?.({
              kind: "tool",
              turn,
              status: "failed",
              title: call.name,
              summary: missing,
              detail: missing,
              data: { tool: call.name, arguments: call.arguments, error: missing },
            })
            messages.push({ role: "tool", toolCallId: call.id, content: missing })
            continue
          }
          const isAskUser = target.builtinAskUser === true
          const bpToolKind = target.builtinBlueprintTool || ""
          const toolLabel = isAskUser
            ? ASK_USER_TOOL_NAME
            : (bpToolKind ? target.toolName : (target.server.name + "." + target.toolName))
          const toolTraceId = "tool-" + turn + "-" + call.id
          if (bpToolKind !== "run") {
            hooks.report?.(isAskUser ? "等待用户回复 Agent 提问…" : (bpToolKind === "list" ? "扫描可用蓝图目录…" : ("调用 MCP · " + toolLabel)))
            hooks.log?.(isAskUser ? "Agent 向用户提问" : (bpToolKind === "list" ? "蓝图目录发现 · list_blueprints" : ("MCP 调用 · " + toolLabel)))
            hooks.onTrace?.({
              id: toolTraceId,
              kind: "tool",
              turn,
              status: "running",
              title: isAskUser ? "向用户提问 · ask_user" : (bpToolKind === "list" ? "蓝图目录发现 · list_blueprints" : ("MCP · " + toolLabel)),
              summary: isAskUser ? "等待用户回复…" : "调用中…",
              data: { server: target.server.name, tool: target.toolName, arguments: call.arguments },
            })
          }
          const toolStarted = performance.now()
          let output
          let modelToolContent
          try {
            if (isAskUser) {
              const asked = await hooks.onAskUser(call.arguments)
              output = String(asked?.answer ?? "")
            } else if (bpToolKind === "list") {
              const listed = await hooks.onListBlueprints(call.arguments)
              output = JSON.stringify(listed, null, 2)
            } else if (bpToolKind === "run") {
              const ran = await hooks.onRunBlueprint(call.arguments, { turn, traceId: toolTraceId })
              output = JSON.stringify(ran, null, 2)
            } else {
              output = await target.client.callTool(target.toolName, call.arguments, signal)
            }
            const durationMs = Math.round(performance.now() - toolStarted)
            const outputStr = String(output ?? "")
            const guarded = compactHeadTail(outputStr, plan.maxToolResultChars)
            modelToolContent = guarded.text
            if (guarded.trimmed) {
              contextGuardEvents.push({ turn, type: "tool", tool: toolLabel, beforeChars: outputStr.length, afterChars: guarded.text.length })
              hooks.onTrace?.({
                kind: "info",
                turn,
                status: "completed",
                title: "上下文防护 · 工具输出裁剪",
                summary: toolLabel + " 原 " + outputStr.length + " → " + guarded.text.length + " 字符（已留首尾）",
              })
            }
            toolTrace.push({
              turn,
              server: target.server.name,
              tool: target.toolName,
              arguments: call.arguments,
              durationMs,
              ...(guarded.trimmed ? { contextTrimmed: true, originalLength: outputStr.length } : {}),
              outputPreview: outputStr.slice(0, 240),
              output: outputStr.slice(0, 16384),
            })
            if (bpToolKind !== "run") {
              hooks.onTrace?.({
                id: toolTraceId,
                kind: "tool",
                turn,
                status: "completed",
                title: isAskUser ? "向用户提问 · ask_user" : (bpToolKind === "list" ? "蓝图目录发现 · list_blueprints" : ("MCP · " + toolLabel)),
                summary: durationMs + " ms · " + outputStr.length + " 字符" + (guarded.trimmed ? "（已防护裁剪）" : ""),
                detail: outputStr,
                data: { server: target.server.name, tool: target.toolName, arguments: call.arguments, durationMs, output: outputStr },
              })
            }
          } catch (error) {
            if (signal?.aborted) throw error
            const durationMs = Math.round(performance.now() - toolStarted)
            output = "工具调用失败：" + error.message
            modelToolContent = output
            toolTrace.push({ turn, server: target.server.name, tool: target.toolName, arguments: call.arguments, durationMs, error: error.message })
            if (bpToolKind !== "run") {
              hooks.onTrace?.({
                id: toolTraceId,
                kind: "tool",
                turn,
                status: "failed",
                title: isAskUser ? "向用户提问 · ask_user" : (bpToolKind === "list" ? "蓝图目录发现 · list_blueprints" : ("MCP · " + toolLabel)),
                summary: durationMs + " ms · 失败",
                detail: error.message,
                data: { server: target.server.name, tool: target.toolName, arguments: call.arguments, durationMs, error: error.message },
              })
            }
          }
          messages.push({ role: "tool", toolCallId: call.id, content: modelToolContent })
        }
      }
      throw new Error("Agent 达到最大工具调用轮次上限 (" + plan.maxSteps + ")")
    } finally {
      await Promise.allSettled(connectedClients.map((client) => client.close()))
    }
  }

  return { run, resolvePlan, providerRegistry, cliRunners: runnerRegistry }
}

module.exports = {
  DEFAULT_MAX_TOOL_RESULT_CHARS,
  DEFAULT_MAX_CONTEXT_CHARS,
  compactHeadTail,
  compactConversationHistory,
  runOutputVerificationLoop,
  PROVIDER_PRESETS,
  registerProviderPreset,
  getProviderPreset,
  listProviderPresets,
  getPresetModels,
  defaultAgents,
  normalizeAgentProfile,
  createOpenAIChatProvider,
  createOpenAIResponsesProvider,
  createAnthropicProvider,
  createGeminiProvider,
  resolveGeminiGenerateEndpoint,
  createProviderRegistry,
  createCliRunnerRegistry,
  createAgentRuntime,
  bytesToBase64,
  mimeForImage,
  sleep,
}
