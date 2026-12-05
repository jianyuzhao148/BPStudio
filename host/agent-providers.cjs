"use strict"
const { asRecord } = require("../sdk/node.cjs")

const PROVIDER_PRESETS = {
  codex: {
    id: "codex",
    label: "OpenAI / Codex",
    protocol: "openai-responses",
    endpoint: "https://api.openai.com/v1/responses",
    model: "gpt-4.1-mini",
    envKeys: ["OPENAI_API_KEY"],
    models: [
      { id: "gpt-4.1-mini", label: "GPT-4.1 Mini (gpt-4.1-mini)" },
      { id: "gpt-4.1", label: "GPT-4.1 (gpt-4.1)" },
      { id: "gpt-5.4", label: "GPT-5.4 (gpt-5.4)" },
      { id: "gpt-5.3-codex", label: "GPT-5.3 Codex (gpt-5.3-codex)" },
      { id: "o4-mini", label: "o4-mini" },
      { id: "o3", label: "o3" },
    ],
    cliAuth: {
      mode: "codex-cli",
      probeTimeoutMs: 15000,
      replacePresetModels: true,
      label: "Codex 登录认证（使用 ChatGPT / Codex 订阅额度 · 桌面 / CLI）",
      apiKeyLabel: "API Key（按 Token 计费 · 桌面 + Web）",
      badge: "Codex 订阅认证",
      loginLabel: "登录 Codex 账号",
      loginStartMsg: "正在打开浏览器进行 Codex 账号授权，请在浏览器完成登录…",
      loginSuccessToast: "Codex 订阅认证成功",
      loginFailToast: "Codex 登录未完成",
      probeMsg: "正在检测本机 Codex CLI 登录状态…",
      cliPathLabel: "Codex CLI 命令路径",
      defaultCliPath: "codex",
      sandboxLabel: "Codex 执行沙盒策略",
      defaultSandbox: "read-only",
      sandboxOptions: [
        ["read-only", "只读分析（read-only · 推荐）"],
        ["workspace-write", "允许写入工作目录（workspace-write）"],
      ],
      modelLabel: "Codex 模型",
      emptyModelLabel: "自动（使用 Codex CLI 默认模型）",
      hint: "通过本机官方 Codex CLI（codex login / codex exec）走 ChatGPT 订阅额度，执行时自动忽略环境变量中的 API Key 避免误扣费。",
      webUnsupportedMsg: "Codex 订阅认证模式（Codex CLI）仅支持在桌面版或 CLI 环境中运行，Web 版请切回 API Key 模式",
    },
    cliModels: [
      { id: "gpt-6.2-sol", label: "GPT-6.2 Sol (gpt-6.2-sol)" },
      { id: "gpt-6.2-astra", label: "GPT-6.2 Astra (gpt-6.2-astra)" },
      { id: "gpt-6.1-sol", label: "GPT-6.1 Sol (gpt-6.1-sol)" },
      { id: "gpt-6.1-terra", label: "GPT-6.1 Terra (gpt-6.1-terra)" },
      { id: "gpt-6-luna", label: "GPT-6 Luna (gpt-6-luna)" },
      { id: "gpt-5.4", label: "GPT-5.4 (gpt-5.4)" },
      { id: "gpt-5.3-codex", label: "GPT-5.3 Codex (gpt-5.3-codex)" },
      { id: "gpt-5.2-codex", label: "GPT-5.2 Codex (gpt-5.2-codex)" },
    ],
  },
  gemini: {
    id: "gemini",
    label: "Google Gemini / Antigravity",
    protocol: "gemini",
    endpoint: "https://generativelanguage.googleapis.com/v1beta/models",
    model: "gemini-2.5-flash",
    envKeys: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    models: [
      { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash (gemini-2.5-flash)" },
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro (gemini-2.5-pro)" },
      { id: "gemini-2.5-flash-lite", label: "Gemini 2.5 Flash-Lite (gemini-2.5-flash-lite)" },
      { id: "gemini-3.1-pro-preview", label: "Gemini 3.1 Pro Preview (gemini-3.1-pro-preview)" },
      { id: "gemini-3-flash-preview", label: "Gemini 3 Flash Preview (gemini-3-flash-preview)" },
    ],
    cliAuth: {
      mode: "antigravity-cli",
      probeTimeoutMs: 20000,
      replacePresetModels: false,
      label: "Antigravity 登录认证（使用个人 / AI Pro / Ultra 额度 · 桌面 / CLI）",
      apiKeyLabel: "API Key（Gemini API · 桌面 + Web）",
      badge: "Antigravity 账号认证",
      loginLabel: "登录 Antigravity 账号",
      loginStartMsg: "正在启动 Antigravity CLI（agy）进行 Google 账号授权…",
      loginSuccessToast: "已启动 Antigravity 账号登录",
      loginFailToast: "Antigravity 登录未完成",
      probeMsg: "正在检测本机 Antigravity CLI 登录状态…",
      cliPathLabel: "Antigravity CLI 命令路径",
      defaultCliPath: "agy",
      sandboxLabel: "Antigravity 执行沙盒策略",
      defaultSandbox: "read-only",
      sandboxOptions: [
        ["read-only", "只读规划（--sandbox --mode=plan · 推荐）"],
        ["workspace-write", "允许修改工作目录（--sandbox --mode=accept-edits）"],
      ],
      modelLabel: "Antigravity 模型",
      emptyModelLabel: "自动（使用 Antigravity CLI 默认模型）",
      hint: "通过本机官方 Antigravity CLI（agy）走个人 Google / AI Pro & Ultra 额度（自动忽略 GEMINI_API_KEY）。注意：Antigravity CLI 复用本机全局 MCP，如需按节点独立挂载 MCP 请切回 Gemini API Key 模式。",
      webUnsupportedMsg: "Antigravity 账号认证模式（Antigravity CLI）仅支持在桌面版或 CLI 环境中运行，Web 版请切回 Gemini API Key 模式",
    },
    cliModels: [
      { id: "gemini-3.1-pro-high", label: "Gemini 3.1 Pro High (gemini-3.1-pro-high)" },
      { id: "gemini-3.1-pro-low", label: "Gemini 3.1 Pro Low (gemini-3.1-pro-low)" },
      { id: "gemini-3-flash", label: "Gemini 3 Flash (gemini-3-flash)" },
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro (gemini-2.5-pro)" },
      { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash (gemini-2.5-flash)" },
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6 (claude-sonnet-4-6)" },
    ],
  },
  deepseek: {
    id: "deepseek",
    label: "DeepSeek",
    protocol: "openai-chat",
    endpoint: "https://api.deepseek.com/v1/chat/completions",
    model: "deepseek-chat",
    envKeys: ["DEEPSEEK_API_KEY"],
    models: [
      { id: "deepseek-chat", label: "DeepSeek Chat (deepseek-chat)" },
      { id: "deepseek-reasoner", label: "DeepSeek Reasoner (deepseek-reasoner)" },
    ],
  },
  anthropic: {
    id: "anthropic",
    label: "Anthropic Claude",
    protocol: "anthropic",
    endpoint: "https://api.anthropic.com/v1/messages",
    model: "claude-sonnet-4-5",
    envKeys: ["ANTHROPIC_API_KEY"],
    models: [
      { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5 (claude-sonnet-4-5)" },
      { id: "claude-opus-4-1", label: "Claude Opus 4.1 (claude-opus-4-1)" },
      { id: "claude-3-7-sonnet-latest", label: "Claude 3.7 Sonnet (claude-3-7-sonnet-latest)" },
      { id: "claude-3-5-haiku-latest", label: "Claude 3.5 Haiku (claude-3-5-haiku-latest)" },
    ],
  },
  custom: {
    id: "custom",
    label: "自定义 OpenAI 兼容",
    protocol: "openai-chat",
    endpoint: "http://127.0.0.1:11434/v1/chat/completions",
    model: "qwen2.5-coder",
    envKeys: ["CUSTOM_LLM_API_KEY"],
    models: [
      { id: "qwen2.5-coder", label: "Qwen 2.5 Coder (qwen2.5-coder)" },
      { id: "qwen2.5:14b", label: "Qwen 2.5 14B (qwen2.5:14b)" },
      { id: "llama3.3", label: "Llama 3.3 (llama3.3)" },
      { id: "deepseek-r1:14b", label: "DeepSeek R1 14B (deepseek-r1:14b)" },
    ],
  },
}

function registerProviderPreset(preset) {
  if (!asRecord(preset) || typeof preset.id !== "string" || !preset.id.trim()) {
    throw new Error("registerProviderPreset 需要提供有效的 id")
  }
  const id = preset.id.trim()
  PROVIDER_PRESETS[id] = {
    protocol: "openai-chat",
    endpoint: "",
    model: "",
    models: [],
    envKeys: [],
    ...preset,
    id,
    label: typeof preset.label === "string" && preset.label.trim() ? preset.label.trim() : id,
  }
  return PROVIDER_PRESETS[id]
}

function getProviderPreset(providerId) {
  return Object.hasOwn(PROVIDER_PRESETS, providerId) ? PROVIDER_PRESETS[providerId] : null
}

function listProviderPresets() {
  return Object.values(PROVIDER_PRESETS)
}

function getPresetModels(providerId, authMode = "api-key") {
  const preset = getProviderPreset(providerId) ?? PROVIDER_PRESETS.custom
  if (preset.cliAuth && authMode === preset.cliAuth.mode) {
    return (preset.cliModels ?? []).map((item) => ({ ...item }))
  }
  return (preset.models ?? []).map((item) => ({ ...item }))
}

function defaultAgents() {
  return [
    {
      id: "agent-codex",
      name: "Codex 代码助手",
      provider: "codex",
      model: "",
      systemPrompt: "",
      skills: [],
      mcpServers: [],
      maxSteps: 8,
    },
    {
      id: "agent-gemini",
      name: "Gemini / Antigravity 助手",
      provider: "gemini",
      model: "",
      systemPrompt: "",
      skills: [],
      mcpServers: [],
      maxSteps: 8,
    },
    {
      id: "agent-deepseek",
      name: "DeepSeek 推理助手",
      provider: "deepseek",
      model: "",
      systemPrompt: "",
      skills: [],
      mcpServers: [],
      maxSteps: 8,
    },
  ]
}

function normalizeAgentProfile(raw, index = 0) {
  if (!asRecord(raw)) return null
  const name = typeof raw.name === "string" ? raw.name.trim() : ""
  const id = typeof raw.id === "string" && raw.id.trim()
    ? raw.id.trim()
    : (name.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-").replace(/^-+|-+$/g, "") || "agent-" + (index + 1))
  const provider = typeof raw.provider === "string" && raw.provider.trim() ? raw.provider.trim() : "codex"
  const maxSteps = Number.isInteger(Number(raw.maxSteps)) ? Math.min(20, Math.max(1, Number(raw.maxSteps))) : 8
  return {
    id,
    name: name || id,
    provider,
    model: typeof raw.model === "string" ? raw.model.trim() : "",
    systemPrompt: typeof raw.systemPrompt === "string" ? raw.systemPrompt : "",
    skills: Array.isArray(raw.skills) ? [...new Set(raw.skills.map((s) => String(s).trim()).filter(Boolean))] : [],
    mcpServers: Array.isArray(raw.mcpServers) ? [...new Set(raw.mcpServers.map((s) => String(s).trim()).filter(Boolean))] : [],
    maxSteps,
  }
}

function safeJsonParse(value) {
  if (asRecord(value)) return value
  if (typeof value !== "string" || !value.trim()) return {}
  try { return JSON.parse(value) } catch { return { raw: value } }
}

function chatTransportError(error, { label, model, phase, startedAt, headersAt, response, signal }) {
  if (signal?.aborted) return signal.reason ?? error

  const details = [label + "（" + model + "）" + phase + "失败"]
  if (response) {
    details.push("HTTP " + response.status, "响应头耗时 " + Math.round(headersAt - startedAt) + " ms")
    for (const name of ["content-type", "content-encoding", "content-length", "transfer-encoding", "x-request-id", "x-ds-request-id"]) {
      const value = response.headers?.get(name)?.split(";", 1)[0]?.trim()
      if (value && /^[\w./+,:= -]{1,96}$/.test(value)) details.push(name + "=" + value)
    }
  }
  details.push("总耗时 " + Math.round(performance.now() - startedAt) + " ms")

  const cause = error?.cause
  const errorTypes = [error?.name, cause?.name].filter((value) => /^[\w-]{1,48}$/.test(value ?? ""))
  details.push(...new Set(errorTypes))
  const transportMessages = [error?.message, cause?.message].filter((value) =>
    ["fetch failed", "terminated", "other side closed", "closed"].includes(value))
  details.push(...new Set(transportMessages))
  const codes = [error?.code, cause?.code].filter((value) => /^[A-Z0-9_]{1,64}$/.test(value ?? ""))
  details.push(...new Set(codes))
  if (Number.isSafeInteger(cause?.socket?.bytesRead)) details.push("连接累计接收 " + cause.socket.bytesRead + " 字节")
  return new Error(details.join(" · "), { cause: error })
}

function createOpenAIChatProvider(config, fetchImpl = globalThis.fetch) {
  return {
    id: config.id ?? "openai-chat",
    label: config.label ?? "OpenAI Compatible",
    async complete(turn, signal) {
      if (!config.endpoint) throw new Error("尚未配置 " + (config.label || "模型") + " API 地址")
      if (!config.apiKey && !/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/i.test(config.endpoint)) {
        throw new Error("尚未配置 " + (config.label || "模型") + " API Key，请在「Agent / 服务」中配置")
      }
      if (typeof fetchImpl !== "function") throw new Error("当前运行环境不支持网络请求")
      const messages = []
      if (turn.systemPrompt) messages.push({ role: "system", content: turn.systemPrompt })
      for (const msg of turn.messages) {
        if (msg.role === "user") {
          if (msg.images?.length) {
            messages.push({
              role: "user",
              content: [
                { type: "text", text: msg.text },
                ...msg.images.map((img) => ({ type: "image_url", image_url: { url: "data:" + img.mime + ";base64," + img.base64 } })),
              ],
            })
          } else {
            messages.push({ role: "user", content: msg.text })
          }
        } else if (msg.role === "assistant") {
          const entry = { role: "assistant", content: msg.text || null }
          if (msg.toolCalls?.length) {
            entry.tool_calls = msg.toolCalls.map((call) => ({
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
            }))
          }
          messages.push(entry)
        } else if (msg.role === "tool") {
          messages.push({ role: "tool", tool_call_id: msg.toolCallId, content: String(msg.content ?? "") })
        }
      }
      const body = {
        model: turn.model || config.model,
        messages,
        ...(turn.tools?.length ? {
          tools: turn.tools.map((tool) => ({
            type: "function",
            function: { name: tool.wireName, description: tool.description, parameters: tool.inputSchema },
          })),
        } : {}),
      }
      const headers = {
        "Content-Type": "application/json",
        ...(config.apiKey ? { Authorization: "Bearer " + config.apiKey } : {}),
      }
      const startedAt = performance.now()
      const diagnostic = { label: config.label || "模型", model: body.model, startedAt, signal }
      let response
      try {
        response = await fetchImpl(config.endpoint, { method: "POST", headers, body: JSON.stringify(body), signal })
      } catch (error) {
        throw chatTransportError(error, { ...diagnostic, phase: "等待响应头" })
      }
      const received = { ...diagnostic, response, headersAt: performance.now() }
      if (!response.ok) {
        let detail
        try {
          detail = await response.text()
        } catch (error) {
          throw chatTransportError(error, { ...received, phase: "读取 HTTP 错误响应体" })
        }
        throw new Error(diagnostic.label + " 请求失败 (" + response.status + ")：" + (detail.slice(0, 400) || response.statusText))
      }
      let payload
      try {
        payload = await response.json()
      } catch (error) {
        throw chatTransportError(error, { ...received, phase: error?.name === "SyntaxError" ? "解析响应 JSON" : "读取响应体" })
      }
      const firstChoice = payload?.choices?.[0] ?? {}
      const choice = firstChoice.message ?? {}
      const text = typeof choice.content === "string"
        ? choice.content
        : Array.isArray(choice.content) ? choice.content.map((item) => item?.text ?? "").filter(Boolean).join("\n") : ""
      const reasoning = typeof choice.reasoning_content === "string"
        ? choice.reasoning_content
        : (typeof choice.reasoning === "string" ? choice.reasoning : "")
      const toolCalls = (choice.tool_calls ?? []).map((call) => ({
        id: call.id || crypto.randomUUID(),
        name: call.function?.name ?? call.name,
        arguments: safeJsonParse(call.function?.arguments ?? call.arguments),
      })).filter((call) => Boolean(call.name))
      return { text, reasoning, toolCalls, usage: payload.usage, finishReason: firstChoice.finish_reason ?? null }
    },
  }
}

function createOpenAIResponsesProvider(config, fetchImpl = globalThis.fetch) {
  return {
    id: config.id ?? "openai-responses",
    label: config.label ?? "OpenAI / Codex",
    async complete(turn, signal) {
      if (!config.endpoint) throw new Error("尚未配置 " + (config.label || "Codex") + " API 地址")
      if (!config.apiKey && !/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/i.test(config.endpoint)) {
        throw new Error("尚未配置 " + (config.label || "Codex") + " API Key，请在「Agent / 服务」中配置")
      }
      if (typeof fetchImpl !== "function") throw new Error("当前运行环境不支持网络请求")
      const input = []
      for (const msg of turn.messages) {
        if (msg.role === "user") {
          const content = [{ type: "input_text", text: msg.text }]
          for (const img of msg.images ?? []) {
            content.push({ type: "input_image", image_url: "data:" + img.mime + ";base64," + img.base64 })
          }
          input.push({ role: "user", content })
        } else if (msg.role === "assistant") {
          if (msg.text) input.push({ role: "assistant", content: [{ type: "output_text", text: msg.text }] })
          for (const call of msg.toolCalls ?? []) {
            input.push({
              type: "function_call",
              call_id: call.id,
              name: call.name,
              arguments: JSON.stringify(call.arguments ?? {}),
            })
          }
        } else if (msg.role === "tool") {
          input.push({ type: "function_call_output", call_id: msg.toolCallId, output: String(msg.content ?? "") })
        }
      }
      const body = {
        model: turn.model || config.model,
        ...(turn.systemPrompt ? { instructions: turn.systemPrompt } : {}),
        input,
        ...(turn.tools?.length ? {
          tools: turn.tools.map((tool) => ({
            type: "function",
            name: tool.wireName,
            description: tool.description,
            parameters: tool.inputSchema,
          })),
        } : {}),
      }
      const headers = {
        "Content-Type": "application/json",
        ...(asRecord(config.headers) ? config.headers : {}),
        ...(config.apiKey ? { Authorization: "Bearer " + config.apiKey } : {}),
      }
      const startedAt = performance.now()
      const diagnostic = { label: config.label || "Codex", model: body.model, startedAt, signal }
      let response
      try {
        response = await fetchImpl(config.endpoint, { method: "POST", headers, body: JSON.stringify(body), signal })
      } catch (error) {
        throw chatTransportError(error, { ...diagnostic, phase: "等待响应头" })
      }
      const received = { ...diagnostic, response, headersAt: performance.now() }
      if (!response.ok) {
        let detail
        try {
          detail = await response.text()
        } catch (error) {
          throw chatTransportError(error, { ...received, phase: "读取 HTTP 错误响应体" })
        }
        throw new Error(diagnostic.label + " 请求失败 (" + response.status + ")：" + (detail.slice(0, 400) || response.statusText))
      }
      let payload
      try {
        payload = await response.json()
      } catch (error) {
        throw chatTransportError(error, { ...received, phase: error?.name === "SyntaxError" ? "解析响应 JSON" : "读取响应体" })
      }
      const directText = typeof payload.output_text === "string" ? payload.output_text : ""
      const textParts = []
      const reasoningParts = []
      const toolCalls = []
      for (const item of payload.output ?? []) {
        if (item?.type === "function_call" && item.name) {
          toolCalls.push({
            id: item.call_id || item.id || crypto.randomUUID(),
            name: item.name,
            arguments: safeJsonParse(item.arguments),
          })
        } else if (item?.type === "reasoning") {
          for (const part of item.summary ?? item.content ?? []) {
            if (typeof part?.text === "string" && part.text.trim()) reasoningParts.push(part.text.trim())
          }
        } else if (Array.isArray(item?.content)) {
          const joined = item.content.map((part) => part?.text ?? "").filter(Boolean).join("\n")
          if (joined) textParts.push(joined)
        }
      }
      const text = directText || textParts.join("\n")
      return { text, reasoning: reasoningParts.join("\n"), toolCalls, usage: payload.usage, finishReason: payload.status ?? null }
    },
  }
}

function createAnthropicProvider(config, fetchImpl = globalThis.fetch) {
  return {
    id: config.id ?? "anthropic",
    label: config.label ?? "Anthropic Claude",
    async complete(turn, signal) {
      if (!config.endpoint) throw new Error("尚未配置 Anthropic API 地址")
      const isLocal = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/i.test(config.endpoint)
      if (!config.apiKey && !isLocal) throw new Error("尚未配置 Anthropic API Key，请在「Agent / 服务」中配置")
      if (typeof fetchImpl !== "function") throw new Error("当前运行环境不支持网络请求")
      const messages = []
      for (const msg of turn.messages) {
        if (msg.role === "user") {
          const content = []
          for (const img of msg.images ?? []) {
            content.push({ type: "image", source: { type: "base64", media_type: img.mime, data: img.base64 } })
          }
          content.push({ type: "text", text: msg.text })
          messages.push({ role: "user", content })
        } else if (msg.role === "assistant") {
          const content = []
          if (msg.text) content.push({ type: "text", text: msg.text })
          for (const call of msg.toolCalls ?? []) {
            content.push({ type: "tool_use", id: call.id, name: call.name, input: call.arguments ?? {} })
          }
          messages.push({ role: "assistant", content })
        } else if (msg.role === "tool") {
          const block = { type: "tool_result", tool_use_id: msg.toolCallId, content: String(msg.content ?? "") }
          const last = messages[messages.length - 1]
          if (last?.role === "user" && Array.isArray(last.content) && last.content[0]?.type === "tool_result") {
            last.content.push(block)
          } else {
            messages.push({ role: "user", content: [block] })
          }
        }
      }
      const maxTokens = Number.isInteger(Number(turn.maxTokens ?? config.maxTokens)) && Number(turn.maxTokens ?? config.maxTokens) > 0
        ? Number(turn.maxTokens ?? config.maxTokens)
        : 8192
      const body = {
        model: turn.model || config.model,
        max_tokens: maxTokens,
        ...(turn.systemPrompt ? { system: turn.systemPrompt } : {}),
        messages,
        ...(turn.tools?.length ? {
          tools: turn.tools.map((tool) => ({
            name: tool.wireName,
            description: tool.description,
            input_schema: tool.inputSchema,
          })),
        } : {}),
      }
      const startedAt = performance.now()
      const diagnostic = { label: config.label || "Anthropic", model: body.model, startedAt, signal }
      let response
      try {
        response = await fetchImpl(config.endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(asRecord(config.headers) ? config.headers : {}),
            ...(config.apiKey ? { "x-api-key": config.apiKey } : {}),
            "anthropic-version": config.apiVersion || "2023-06-01",
          },
          body: JSON.stringify(body),
          signal,
        })
      } catch (error) {
        throw chatTransportError(error, { ...diagnostic, phase: "等待响应头" })
      }
      const received = { ...diagnostic, response, headersAt: performance.now() }
      if (!response.ok) {
        let detail
        try {
          detail = await response.text()
        } catch (error) {
          throw chatTransportError(error, { ...received, phase: "读取 HTTP 错误响应体" })
        }
        throw new Error("Anthropic 请求失败 (" + response.status + ")：" + (detail.slice(0, 400) || response.statusText))
      }
      let payload
      try {
        payload = await response.json()
      } catch (error) {
        throw chatTransportError(error, { ...received, phase: error?.name === "SyntaxError" ? "解析响应 JSON" : "读取响应体" })
      }
      const texts = []
      const reasoningParts = []
      const toolCalls = []
      for (const block of payload.content ?? []) {
        if (block?.type === "text" && typeof block.text === "string") texts.push(block.text)
        else if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) reasoningParts.push(block.thinking.trim())
        else if (block?.type === "tool_use" && block.name) {
          toolCalls.push({ id: block.id || crypto.randomUUID(), name: block.name, arguments: asRecord(block.input) ? block.input : {} })
        }
      }
      return { text: texts.join("\n"), reasoning: reasoningParts.join("\n"), toolCalls, usage: payload.usage, finishReason: payload.stop_reason ?? null }
    },
  }
}

function resolveGeminiGenerateEndpoint(endpoint, model) {
  const clean = String(endpoint || "").trim().replace(/\/+$/, "")
  if (!clean) return ""
  if (/:generateContent$/i.test(clean)) return clean
  const encoded = encodeURIComponent(String(model || "").trim())
  if (/\/models$/i.test(clean)) return clean + "/" + encoded + ":generateContent"
  if (/\/v\d+(?:alpha|beta\d*)?$/i.test(clean)) return clean + "/models/" + encoded + ":generateContent"
  return clean + "/" + encoded + ":generateContent"
}

function sanitizeGeminiSchema(schema) {
  if (!asRecord(schema)) return { type: "object", properties: {} }
  const out = {}
  for (const [k, v] of Object.entries(schema)) {
    if (k === "$schema" || k === "$id" || k === "additionalProperties") continue
    if (k === "properties" && asRecord(v)) {
      const props = {}
      for (const [pk, pv] of Object.entries(v)) props[pk] = sanitizeGeminiSchema(pv)
      out[k] = props
    } else if (k === "items" && asRecord(v)) {
      out[k] = sanitizeGeminiSchema(v)
    } else if (Array.isArray(v) && (k === "anyOf" || k === "oneOf" || k === "allOf")) {
      out[k] = v.map((item) => (asRecord(item) ? sanitizeGeminiSchema(item) : item))
    } else {
      out[k] = v
    }
  }
  return out
}

function createGeminiProvider(config, fetchImpl = globalThis.fetch) {
  return {
    id: config.id ?? "gemini",
    label: config.label ?? "Google Gemini / Antigravity",
    async complete(turn, signal) {
      if (!config.endpoint) throw new Error("尚未配置 " + (config.label || "Gemini") + " API 地址")
      const isLocal = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/i.test(config.endpoint)
      if (!config.apiKey && !isLocal) {
        throw new Error("尚未配置 " + (config.label || "Gemini") + " API Key，请在「Agent / 服务」中配置或切换为 Antigravity 账号登录模式")
      }
      if (typeof fetchImpl !== "function") throw new Error("当前运行环境不支持网络请求")
      const model = turn.model || config.model
      const url = resolveGeminiGenerateEndpoint(config.endpoint, model)
      const contents = []
      const callNameById = new Map()
      for (const msg of turn.messages) {
        if (msg.role === "user") {
          const parts = []
          if (msg.text) parts.push({ text: msg.text })
          for (const img of msg.images ?? []) {
            parts.push({ inline_data: { mime_type: img.mime, data: img.base64 } })
          }
          if (!parts.length) parts.push({ text: "" })
          contents.push({ role: "user", parts })
        } else if (msg.role === "assistant") {
          const parts = []
          if (msg.text) parts.push({ text: msg.text })
          for (const call of msg.toolCalls ?? []) {
            callNameById.set(call.id, call.name)
            parts.push({ functionCall: { name: call.name, args: asRecord(call.arguments) ? call.arguments : {} } })
          }
          if (parts.length) contents.push({ role: "model", parts })
        } else if (msg.role === "tool") {
          const fnName = callNameById.get(msg.toolCallId) || msg.toolName || msg.toolCallId
          const block = { functionResponse: { name: fnName, response: { result: String(msg.content ?? "") } } }
          const last = contents[contents.length - 1]
          if (last?.role === "user" && Array.isArray(last.parts) && last.parts[0]?.functionResponse) {
            last.parts.push(block)
          } else {
            contents.push({ role: "user", parts: [block] })
          }
        }
      }
      const body = {
        contents,
        ...(turn.systemPrompt ? { system_instruction: { parts: [{ text: turn.systemPrompt }] } } : {}),
        ...(turn.tools?.length ? {
          tools: [{
            functionDeclarations: turn.tools.map((tool) => ({
              name: tool.wireName,
              description: tool.description,
              parameters: sanitizeGeminiSchema(tool.inputSchema),
            })),
          }],
        } : {}),
      }
      const headers = {
        "Content-Type": "application/json",
        ...(config.apiKey ? { "x-goog-api-key": config.apiKey } : {}),
      }
      const startedAt = performance.now()
      const diagnostic = { label: config.label || "Gemini", model, startedAt, signal }
      let response
      try {
        response = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify(body), signal })
      } catch (error) {
        throw chatTransportError(error, { ...diagnostic, phase: "等待响应头" })
      }
      const received = { ...diagnostic, response, headersAt: performance.now() }
      if (!response.ok) {
        let detail
        try {
          detail = await response.text()
        } catch (error) {
          throw chatTransportError(error, { ...received, phase: "读取 HTTP 错误响应体" })
        }
        throw new Error(diagnostic.label + " 请求失败 (" + response.status + ")：" + (detail.slice(0, 400) || response.statusText))
      }
      let payload
      try {
        payload = await response.json()
      } catch (error) {
        throw chatTransportError(error, { ...received, phase: error?.name === "SyntaxError" ? "解析响应 JSON" : "读取响应体" })
      }
      const candidate = payload?.candidates?.[0]
      const parts = candidate?.content?.parts ?? []
      const visibleTexts = []
      const thoughtTexts = []
      const allTexts = []
      const toolCalls = []
      for (const part of parts) {
        if (typeof part?.text === "string" && part.text) {
          allTexts.push(part.text)
          if (part.thought) thoughtTexts.push(part.text)
          else visibleTexts.push(part.text)
        } else if (part?.functionCall?.name) {
          toolCalls.push({
            id: part.functionCall.id || crypto.randomUUID(),
            name: part.functionCall.name,
            arguments: asRecord(part.functionCall.args) ? part.functionCall.args : {},
          })
        }
      }
      const text = (visibleTexts.length ? visibleTexts : allTexts).join("\n")
      return { text, reasoning: thoughtTexts.join("\n"), toolCalls, usage: payload.usageMetadata, finishReason: candidate?.finishReason ?? null }
    },
  }
}

function createProviderRegistry() {
  const factories = new Map()
  factories.set("openai-chat", createOpenAIChatProvider)
  factories.set("openai-responses", createOpenAIResponsesProvider)
  factories.set("anthropic", createAnthropicProvider)
  factories.set("gemini", createGeminiProvider)
  return {
    register(protocol, factory) {
      factories.set(protocol, factory)
    },
    create(providerId, providerConfig, fetchImpl) {
      const preset = PROVIDER_PRESETS[providerId] ?? PROVIDER_PRESETS.custom
      let protocol = providerConfig?.protocol || preset.protocol
      if ((protocol === "openai-responses" || protocol === "gemini") && /\/chat\/completions\/?$/i.test(providerConfig?.endpoint ?? "")) {
        protocol = "openai-chat"
      }
      const factory = factories.get(protocol)
      if (!factory) throw new Error("不支持的模型协议：" + protocol)
      return factory({
        ...(asRecord(providerConfig) ? providerConfig : {}),
        id: providerId,
        label: preset.label,
        endpoint: providerConfig?.endpoint || preset.endpoint,
        model: providerConfig?.model || preset.model,
        apiKey: providerConfig?.apiKey || "",
      }, fetchImpl)
    },
  }
}

function createCliRunnerRegistry(initial = {}) {
  const runners = new Map()
  if (initial instanceof Map) {
    for (const [mode, runner] of initial.entries()) {
      if (mode && runner) runners.set(mode, runner)
    }
  } else if (asRecord(initial)) {
    for (const [mode, runner] of Object.entries(initial)) {
      if (mode && runner) runners.set(mode, runner)
    }
  }
  return {
    register(authMode, runner) {
      if (typeof authMode === "string" && authMode.trim() && runner) {
        runners.set(authMode.trim(), runner)
      }
      return this
    },
    get(authMode) {
      return runners.get(authMode) ?? null
    },
    has(authMode) {
      return runners.has(authMode)
    },
    list() {
      return [...runners.keys()]
    },
  }
}

module.exports = {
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
}
