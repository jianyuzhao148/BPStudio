"use strict"
const { asRecord } = require("../sdk/node.cjs")
const { buildSkillsPrompt } = require("./skills.cjs")
const { createHttpMcpClient } = require("./mcp.cjs")

const PROVIDER_PRESETS = {
  codex: {
    id: "codex",
    label: "OpenAI / Codex",
    protocol: "openai-responses",
    endpoint: "https://api.openai.com/v1/responses",
    model: "gpt-4.1-mini",
    models: [
      { id: "gpt-4.1-mini", label: "GPT-4.1 Mini (gpt-4.1-mini)" },
      { id: "gpt-4.1", label: "GPT-4.1 (gpt-4.1)" },
      { id: "gpt-5.4", label: "GPT-5.4 (gpt-5.4)" },
      { id: "gpt-5.3-codex", label: "GPT-5.3 Codex (gpt-5.3-codex)" },
      { id: "o4-mini", label: "o4-mini" },
      { id: "o3", label: "o3" },
    ],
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
    models: [
      { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash (gemini-2.5-flash)" },
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro (gemini-2.5-pro)" },
      { id: "gemini-2.5-flash-lite", label: "Gemini 2.5 Flash-Lite (gemini-2.5-flash-lite)" },
      { id: "gemini-3.1-pro-preview", label: "Gemini 3.1 Pro Preview (gemini-3.1-pro-preview)" },
      { id: "gemini-3-flash-preview", label: "Gemini 3 Flash Preview (gemini-3-flash-preview)" },
    ],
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
    models: [
      { id: "qwen2.5-coder", label: "Qwen 2.5 Coder (qwen2.5-coder)" },
      { id: "qwen2.5:14b", label: "Qwen 2.5 14B (qwen2.5:14b)" },
      { id: "llama3.3", label: "Llama 3.3 (llama3.3)" },
      { id: "deepseek-r1:14b", label: "DeepSeek R1 14B (deepseek-r1:14b)" },
    ],
  },
}

function getPresetModels(providerId, authMode = "api-key") {
  const preset = PROVIDER_PRESETS[providerId] ?? PROVIDER_PRESETS.custom
  if ((providerId === "codex" && authMode === "codex-cli") || (providerId === "gemini" && authMode === "antigravity-cli")) {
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
      systemPrompt: "你是严谨的代码与视觉自动化分析 Agent，优先遵守已挂载的 Skills 规范并在需要时调用 MCP 工具。",
      skills: [],
      mcpServers: [],
      maxSteps: 8,
    },
    {
      id: "agent-gemini",
      name: "Gemini / Antigravity 助手",
      provider: "gemini",
      model: "",
      systemPrompt: "你是擅长多模态理解、代码分析与自动化编排的 Gemini Agent，优先遵守已挂载的 Skills 规范并在需要时调用 MCP 工具。",
      skills: [],
      mcpServers: [],
      maxSteps: 8,
    },
    {
      id: "agent-deepseek",
      name: "DeepSeek 推理助手",
      provider: "deepseek",
      model: "",
      systemPrompt: "你是高效的推理与自动化处理 Agent，优先遵守已挂载的 Skills 规范并在需要时调用 MCP 工具。",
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
  const provider = Object.hasOwn(PROVIDER_PRESETS, raw.provider) ? raw.provider : "codex"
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

function safeJsonParse(value) {
  if (asRecord(value)) return value
  if (typeof value !== "string" || !value.trim()) return {}
  try { return JSON.parse(value) } catch { return { raw: value } }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error("执行已取消")); return }
    const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? new Error("执行已取消")) }
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve() }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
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
        throw new Error(diagnostic.label + " 请求失败 (" + response.status + ")：" + (detail.slice(0, 180) || response.statusText))
      }
      let payload
      try {
        payload = await response.json()
      } catch (error) {
        throw chatTransportError(error, { ...received, phase: error?.name === "SyntaxError" ? "解析响应 JSON" : "读取响应体" })
      }
      const choice = payload?.choices?.[0]?.message ?? {}
      const text = typeof choice.content === "string"
        ? choice.content
        : Array.isArray(choice.content) ? choice.content.map((item) => item?.text ?? "").filter(Boolean).join("\n") : ""
      const toolCalls = (choice.tool_calls ?? []).map((call) => ({
        id: call.id || crypto.randomUUID(),
        name: call.function?.name ?? call.name,
        arguments: safeJsonParse(call.function?.arguments ?? call.arguments),
      })).filter((call) => Boolean(call.name))
      return { text, toolCalls, usage: payload.usage }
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
        ...(config.apiKey ? { Authorization: "Bearer " + config.apiKey } : {}),
      }
      const response = await fetchImpl(config.endpoint, { method: "POST", headers, body: JSON.stringify(body), signal })
      if (!response.ok) {
        const detail = await response.text().catch(() => "")
        throw new Error((config.label || "Codex") + " 请求失败 (" + response.status + ")：" + (detail.slice(0, 180) || response.statusText))
      }
      const payload = await response.json()
      let text = typeof payload.output_text === "string" ? payload.output_text : ""
      const toolCalls = []
      for (const item of payload.output ?? []) {
        if (item?.type === "function_call" && item.name) {
          toolCalls.push({
            id: item.call_id || item.id || crypto.randomUUID(),
            name: item.name,
            arguments: safeJsonParse(item.arguments),
          })
        } else if (!text && Array.isArray(item?.content)) {
          const joined = item.content.map((part) => part?.text ?? "").filter(Boolean).join("\n")
          if (joined) text = joined
        }
      }
      return { text, toolCalls, usage: payload.usage }
    },
  }
}

function createAnthropicProvider(config, fetchImpl = globalThis.fetch) {
  return {
    id: config.id ?? "anthropic",
    label: config.label ?? "Anthropic Claude",
    async complete(turn, signal) {
      if (!config.endpoint) throw new Error("尚未配置 Anthropic API 地址")
      if (!config.apiKey) throw new Error("尚未配置 Anthropic API Key，请在「Agent / 服务」中配置")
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
      const body = {
        model: turn.model || config.model,
        max_tokens: 4096,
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
      const response = await fetchImpl(config.endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": config.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(body),
        signal,
      })
      if (!response.ok) {
        const detail = await response.text().catch(() => "")
        throw new Error("Anthropic 请求失败 (" + response.status + ")：" + (detail.slice(0, 180) || response.statusText))
      }
      const payload = await response.json()
      const texts = []
      const toolCalls = []
      for (const block of payload.content ?? []) {
        if (block?.type === "text" && typeof block.text === "string") texts.push(block.text)
        else if (block?.type === "tool_use" && block.name) {
          toolCalls.push({ id: block.id || crypto.randomUUID(), name: block.name, arguments: asRecord(block.input) ? block.input : {} })
        }
      }
      return { text: texts.join("\n"), toolCalls, usage: payload.usage }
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
        throw new Error(diagnostic.label + " 请求失败 (" + response.status + ")：" + (detail.slice(0, 180) || response.statusText))
      }
      let payload
      try {
        payload = await response.json()
      } catch (error) {
        throw chatTransportError(error, { ...received, phase: error?.name === "SyntaxError" ? "解析响应 JSON" : "读取响应体" })
      }
      const parts = payload?.candidates?.[0]?.content?.parts ?? []
      const visibleTexts = []
      const allTexts = []
      const toolCalls = []
      for (const part of parts) {
        if (typeof part?.text === "string" && part.text) {
          allTexts.push(part.text)
          if (!part.thought) visibleTexts.push(part.text)
        } else if (part?.functionCall?.name) {
          toolCalls.push({
            id: part.functionCall.id || crypto.randomUUID(),
            name: part.functionCall.name,
            arguments: asRecord(part.functionCall.args) ? part.functionCall.args : {},
          })
        }
      }
      const text = (visibleTexts.length ? visibleTexts : allTexts).join("\n")
      return { text, toolCalls, usage: payload.usageMetadata }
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
        id: providerId,
        label: preset.label,
        endpoint: providerConfig?.endpoint || preset.endpoint,
        model: providerConfig?.model || preset.model,
        apiKey: providerConfig?.apiKey || "",
      }, fetchImpl)
    },
  }
}

function safeWireName(serverIndex, toolName) {
  const clean = String(toolName ?? "tool").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48)
  return "mcp_" + serverIndex + "_" + clean
}

function createAgentRuntime({
  settings,
  demo = false,
  io,
  mcpClientFactory,
  loadWorkspaceSkills,
  codexCliRunner,
  antigravityCliRunner,
  fetchImpl = globalThis.fetch,
  providerRegistry = createProviderRegistry(),
  codexOverride,
} = {}) {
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
    const providerConfig = settings?.providers?.[providerId] ?? (providerId === "codex" ? settings?.codex : undefined) ?? {}
    const preset = PROVIDER_PRESETS[providerId] ?? PROVIDER_PRESETS.custom
    const isCodexCli = providerId === "codex" && providerConfig.authMode === "codex-cli"
    const isAntigravityCli = providerId === "gemini" && providerConfig.authMode === "antigravity-cli"
    const explicitModel = request.model || profile?.model || ""
    const model = (isCodexCli || isAntigravityCli)
      ? (explicitModel || (providerConfig.model && providerConfig.model !== preset.model ? providerConfig.model : ""))
      : (explicitModel || providerConfig.model || preset.model)
    const systemPrompt = [profile?.systemPrompt, request.systemPrompt].filter((part) => typeof part === "string" && part.trim()).join("\n\n")
    const skillIds = [...new Set([...(profile?.skills ?? []), ...(request.skills ?? [])])]
    const mcpServerIds = [...new Set([...(profile?.mcpServers ?? []), ...(request.mcpServers ?? [])])]
    const maxSteps = Math.min(20, Math.max(1, Number(request.maxSteps ?? profile?.maxSteps ?? 8)))
    return {
      agentName: profile?.name || preset.label,
      providerId,
      providerConfig,
      isCodexCli,
      isAntigravityCli,
      model,
      systemPrompt,
      skillIds,
      mcpServerIds,
      maxSteps,
    }
  }

  async function run(request, signal, hooks = {}) {
    signal?.throwIfAborted()
    const plan = resolvePlan(request)
    const skills = await resolveSkills(plan.skillIds)
    hooks.onSkills?.(skills)

    const serversById = new Map((settings?.mcpServers ?? []).map((item) => [item.id, item]))
    if (plan.isCodexCli) {
      const resolvedServers = plan.mcpServerIds.map((serverId) => {
        const server = serversById.get(serverId)
        if (!server) throw new Error("找不到已绑定的 MCP 服务：" + serverId)
        return server
      })
      if (codexOverride && !resolvedServers.length && !skills.length) {
        const text = await codexOverride.run(request, signal, hooks)
        return {
          response: text,
          trace: {
            agentName: plan.agentName,
            provider: "codex",
            authMode: "codex-cli",
            model: plan.model || "codex-cli-default",
            skills: [],
            mcpServers: [],
            turns: 1,
            toolCalls: [],
          },
        }
      }
      if (demo) {
        hooks.report?.("模拟 " + plan.agentName + "（Codex 订阅认证）推理中")
        await sleep(500, signal)
        const parts = ["模拟 " + plan.agentName + "（Codex 订阅认证" + (plan.model ? " / " + plan.model : "") + "）已接收提示词"]
        if (request.images?.length) parts.push(request.images.length + " 张图片")
        if (skills.length) parts.push(skills.length + " 个 Skill")
        if (resolvedServers.length) parts.push(resolvedServers.length + " 个 MCP 服务")
        return {
          response: parts.join(" · "),
          trace: {
            agentName: plan.agentName,
            provider: "codex",
            authMode: "codex-cli",
            model: plan.model || "codex-cli-default",
            skills: skills.map((s) => s.name),
            mcpServers: resolvedServers.map((s) => s.name),
            turns: 1,
            toolCalls: [],
            demo: true,
          },
        }
      }
      if (!codexCliRunner?.run) {
        throw new Error("Codex 订阅认证模式（Codex CLI）仅支持在桌面版或 CLI 环境中运行，Web 版请切回 API Key 模式")
      }
      const out = await codexCliRunner.run({
        prompt: request.prompt,
        systemPrompt: plan.systemPrompt,
        skillsPrompt: buildSkillsPrompt(skills),
        context: request.context,
        extras: request.extras,
        images: request.images ?? [],
        model: plan.model,
        mcpServers: resolvedServers,
        cliPath: plan.providerConfig.cliPath,
        sandbox: plan.providerConfig.sandbox,
        approveForMe: request.approveForMe === true,
      }, signal, hooks)
      return {
        response: out.response,
        trace: {
          agentName: plan.agentName,
          provider: "codex",
          authMode: "codex-cli",
          sandbox: out.trace?.sandbox ?? plan.providerConfig.sandbox ?? "read-only",
          approveForMe: out.trace?.approveForMe === true,
          model: plan.model || "codex-cli-default",
          skills: skills.map((s) => s.name),
          mcpServers: resolvedServers.map((s) => s.name),
          turns: out.trace?.turns ?? 1,
          toolCalls: out.trace?.toolCalls ?? [],
        },
      }
    }

    if (plan.isAntigravityCli) {
      const resolvedServers = plan.mcpServerIds.map((serverId) => {
        const server = serversById.get(serverId)
        if (!server) throw new Error("找不到已绑定的 MCP 服务：" + serverId)
        return server
      })
      if (demo) {
        hooks.report?.("模拟 " + plan.agentName + "（Antigravity 账号额度）推理中")
        await sleep(500, signal)
        const parts = ["模拟 " + plan.agentName + "（Antigravity 账号额度" + (plan.model ? " / " + plan.model : "") + "）已接收提示词"]
        if (request.images?.length) parts.push(request.images.length + " 张图片")
        if (skills.length) parts.push(skills.length + " 个 Skill")
        if (resolvedServers.length) parts.push(resolvedServers.length + " 个 MCP 服务")
        return {
          response: parts.join(" · "),
          trace: {
            agentName: plan.agentName,
            provider: "gemini",
            authMode: "antigravity-cli",
            model: plan.model || "antigravity-cli-default",
            skills: skills.map((s) => s.name),
            mcpServers: resolvedServers.map((s) => s.name),
            turns: 1,
            toolCalls: [],
            demo: true,
          },
        }
      }
      if (!antigravityCliRunner?.run) {
        throw new Error("Antigravity 账号认证模式（Antigravity CLI）仅支持在桌面版或 CLI 环境中运行，Web 版请切回 Gemini API Key 模式")
      }
      const out = await antigravityCliRunner.run({
        prompt: request.prompt,
        systemPrompt: plan.systemPrompt,
        skillsPrompt: buildSkillsPrompt(skills),
        context: request.context,
        extras: request.extras,
        images: request.images ?? [],
        model: plan.model,
        mcpServers: resolvedServers,
        cliPath: plan.providerConfig.cliPath,
        sandbox: plan.providerConfig.sandbox,
        approveForMe: request.approveForMe === true,
      }, signal, hooks)
      return {
        response: out.response,
        trace: {
          agentName: plan.agentName,
          provider: "gemini",
          authMode: "antigravity-cli",
          sandbox: out.trace?.sandbox ?? plan.providerConfig.sandbox ?? "read-only",
          mode: out.trace?.mode ?? "plan",
          approveForMe: out.trace?.approveForMe === true,
          model: plan.model || "antigravity-cli-default",
          skills: skills.map((s) => s.name),
          mcpServers: resolvedServers.map((s) => s.name),
          turns: out.trace?.turns ?? 1,
          toolCalls: out.trace?.toolCalls ?? [],
        },
      }
    }

    const connectedClients = []
    const toolIndex = new Map()
    const tools = []
    try {
      for (const [index, serverId] of plan.mcpServerIds.entries()) {
        signal?.throwIfAborted()
        const server = serversById.get(serverId)
        if (!server) throw new Error("找不到已绑定的 MCP 服务：" + serverId)
        const client = makeMcpClient(server)
        await client.connect(signal)
        connectedClients.push(client)
        const discovered = await client.listTools(signal)
        for (const tool of discovered) {
          const wireName = safeWireName(index, tool.name)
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

      if (codexOverride && plan.providerId === "codex" && !tools.length && !skills.length) {
        const text = await codexOverride.run(request, signal, hooks)
        return {
          response: text,
          trace: {
            agentName: plan.agentName,
            provider: plan.providerId,
            model: plan.model,
            skills: [],
            mcpServers: [],
            turns: 1,
            toolCalls: [],
          },
        }
      }

      const hasKey = Boolean(plan.providerConfig?.apiKey)
        || /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/i.test(plan.providerConfig?.endpoint ?? "")
      if (demo && !hasKey) {
        hooks.report?.("模拟 " + plan.agentName + " 推理中")
        await sleep(500, signal)
        const parts = ["模拟 " + plan.agentName + "（" + plan.providerId + " / " + plan.model + "）已接收提示词"]
        if (request.images?.length) parts.push(request.images.length + " 张图片")
        if (skills.length) parts.push(skills.length + " 个 Skill")
        if (tools.length) parts.push(tools.length + " 个 MCP 工具")
        return {
          response: parts.join(" · "),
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
      const fullSystemPrompt = [plan.systemPrompt, buildSkillsPrompt(skills)].filter(Boolean).join("\n\n")
      const extrasBlock = request.extras && Object.keys(request.extras).length
        ? "\n\n附加输入:\n" + JSON.stringify(request.extras, null, 2)
        : ""
      const contextBlock = request.context !== undefined
        ? "\n\n上下文数据:\n" + JSON.stringify(request.context, null, 2)
        : ""
      const encodedImages = []
      for (const image of request.images ?? []) {
        const bytes = await io.readBinary(image.path)
        encodedImages.push({ mime: mimeForImage(image.path), base64: bytesToBase64(bytes) })
      }
      const messages = [{ role: "user", text: request.prompt + contextBlock + extrasBlock, images: encodedImages }]
      const toolTrace = []

      for (let turn = 1; turn <= plan.maxSteps; turn++) {
        signal?.throwIfAborted()
        hooks.report?.("第 " + turn + " 轮推理 · " + plan.model)
        const reply = await provider.complete({
          model: plan.model,
          systemPrompt: fullSystemPrompt,
          messages,
          tools,
        }, signal)
        if (!reply.toolCalls?.length) {
          return {
            response: reply.text,
            trace: {
              agentName: plan.agentName,
              provider: plan.providerId,
              model: plan.model,
              skills: skills.map((s) => s.name),
              mcpServers: connectedClients.map((c) => c.name),
              turns: turn,
              toolCalls: toolTrace,
            },
          }
        }
        messages.push({ role: "assistant", text: reply.text || "", toolCalls: reply.toolCalls })
        for (const call of reply.toolCalls) {
          signal?.throwIfAborted()
          const target = toolIndex.get(call.name)
          if (!target) {
            const missing = "错误：未找到工具 " + call.name
            toolTrace.push({ turn, tool: call.name, error: missing })
            messages.push({ role: "tool", toolCallId: call.id, content: missing })
            continue
          }
          hooks.report?.("调用 MCP · " + target.server.name + "." + target.toolName)
          hooks.log?.("MCP 调用 · " + target.server.name + "." + target.toolName)
          let output
          try {
            output = await target.client.callTool(target.toolName, call.arguments, signal)
            toolTrace.push({ turn, server: target.server.name, tool: target.toolName, arguments: call.arguments, outputPreview: String(output).slice(0, 120) })
          } catch (error) {
            output = "工具调用失败：" + error.message
            toolTrace.push({ turn, server: target.server.name, tool: target.toolName, arguments: call.arguments, error: error.message })
          }
          messages.push({ role: "tool", toolCallId: call.id, content: output })
        }
      }
      throw new Error("Agent 达到最大工具调用轮次上限 (" + plan.maxSteps + ")")
    } finally {
      await Promise.allSettled(connectedClients.map((client) => client.close()))
    }
  }

  return { run, resolvePlan, providerRegistry }
}

module.exports = {
  PROVIDER_PRESETS,
  getPresetModels,
  defaultAgents,
  normalizeAgentProfile,
  createOpenAIChatProvider,
  createOpenAIResponsesProvider,
  createAnthropicProvider,
  createGeminiProvider,
  resolveGeminiGenerateEndpoint,
  createProviderRegistry,
  createAgentRuntime,
}
