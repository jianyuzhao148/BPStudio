"use strict"
const { createProviderRegistry, getProviderPreset, getPresetModels } = require("./agent-runtime.cjs")
const { createHttpMcpClient } = require("./mcp.cjs")
const { normalizeSettings, mergeModelOptions } = require("./providers.cjs")

async function withTimeout(ms, work) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error("连接探测超时 (" + ms + " ms)")), ms)
  try {
    return await work(controller.signal)
  } finally {
    clearTimeout(timer)
  }
}

async function probeService({ kind, id, settings, mcpClientFactory, cliProbes = {}, codexCliProbe, antigravityCliProbe, providerRegistry = null, fetchImpl = globalThis.fetch }) {
  const normalized = normalizeSettings(settings)
  const started = performance.now()
  try {
    if (kind === "provider") {
      const config = normalized.providers[id]
      if (!config) throw new Error("未知模型服务：" + id)
      const preset = getProviderPreset(id)
      const cliAuth = preset?.cliAuth
      if (cliAuth && config.authMode === cliAuth.mode) {
        const probeMap = {
          "codex-cli": codexCliProbe,
          "antigravity-cli": antigravityCliProbe,
          ...cliProbes,
        }
        const cliProbe = probeMap[cliAuth.mode]
        if (typeof cliProbe !== "function") {
          return {
            ok: false,
            latencyMs: Math.round(performance.now() - started),
            message: cliAuth.webUnsupportedMsg || ("CLI 认证模式（" + cliAuth.mode + "）仅支持在桌面版或 CLI 中检测和运行"),
          }
        }
        const timeoutMs = Number(cliAuth.probeTimeoutMs) || 15000
        return await withTimeout(timeoutMs, (signal) => cliProbe({ cliPath: config.cliPath, signal }))
      }
      const registry = providerRegistry ?? createProviderRegistry()
      const provider = registry.create(id, config, fetchImpl)
      const reply = await withTimeout(12000, (signal) => provider.complete({
        model: config.model,
        systemPrompt: "Respond with OK.",
        messages: [{ role: "user", text: "ping" }],
        tools: [],
      }, signal))
      const latencyMs = Math.round(performance.now() - started)
      return {
        ok: true,
        latencyMs,
        message: "连接正常 (" + latencyMs + " ms) · 模型 " + config.model,
        detail: String(reply.text || "").slice(0, 80),
      }
    }
    if (kind === "mcp") {
      const server = normalized.mcpServers.find((item) => item.id === id)
      if (!server) throw new Error("找不到 MCP 服务：" + id)
      const makeClient = mcpClientFactory ?? ((srv) => {
        if (srv.transport === "stdio") throw new Error("Stdio MCP 服务仅支持在桌面版中测试连接")
        return createHttpMcpClient(srv, fetchImpl)
      })
      const client = makeClient(server)
      try {
        const tools = await withTimeout(12000, async (signal) => {
          await client.connect(signal)
          return client.listTools(signal)
        })
        const latencyMs = Math.round(performance.now() - started)
        return {
          ok: true,
          latencyMs,
          message: "MCP 连接成功 (" + latencyMs + " ms) · 发现 " + tools.length + " 个工具",
          tools: tools.map((t) => ({ name: t.name, description: t.description ?? "" })),
        }
      } finally {
        await client.close().catch(() => {})
      }
    }
    if (kind === "plugin") {
      return {
        ok: false,
        latencyMs: Math.round(performance.now() - started),
        message: "当前运行端暂不支持探测此扩展服务，请使用桌面版。",
      }
    }
    throw new Error("不支持的探测类型：" + kind)
  } catch (error) {
    return {
      ok: false,
      latencyMs: Math.round(performance.now() - started),
      message: error.message || "连接测试失败",
    }
  }
}

function resolveProtocol(config, preset) {
  let protocol = config?.protocol || preset?.protocol || "openai-chat"
  if ((protocol === "openai-responses" || protocol === "gemini") && /\/chat\/completions\/?$/i.test(config?.endpoint ?? "")) {
    protocol = "openai-chat"
  }
  return protocol
}

function deriveModelsEndpoint(endpoint, protocol) {
  if (!endpoint) return ""
  const clean = endpoint.trim().replace(/\/+$/, "")
  if (protocol === "anthropic") return clean.replace(/\/messages$/i, "/models")
  if (protocol === "gemini") {
    if (/\/chat\/completions$/i.test(clean)) return clean.replace(/\/chat\/completions$/i, "/models")
    if (/\/models$/i.test(clean)) return clean
    if (/\/models\/[^/]+:generateContent$/i.test(clean)) return clean.replace(/\/models\/[^/]+:generateContent$/i, "/models")
    if (/\/v\d+(?:alpha|beta\d*)?$/i.test(clean)) return clean + "/models"
    return clean
  }
  return clean.replace(/\/(?:responses|chat\/completions|completions)$/i, "/models")
}

async function listProviderModels({ providerId, authMode, settings, cliModelReaders = {}, codexCliModels, antigravityCliModels, fetchImpl = globalThis.fetch } = {}) {
  const normalized = normalizeSettings(settings)
  const config = normalized.providers[providerId]
  if (!config) return { ok: false, source: "none", models: [], message: "未知模型服务：" + providerId }
  const preset = getProviderPreset(providerId)
  const cliAuth = preset?.cliAuth ?? null
  const mode = cliAuth ? (authMode || config.authMode || "api-key") : "api-key"
  const presets = getPresetModels(providerId, mode)

  if (cliAuth && mode === cliAuth.mode) {
    const readers = {
      "codex-cli": codexCliModels,
      "antigravity-cli": antigravityCliModels,
      ...cliModelReaders,
    }
    const reader = readers[cliAuth.mode]
    if (typeof reader === "function") {
      try {
        const res = await reader()
        if (res?.models?.length) {
          const models = cliAuth.replacePresetModels === true ? res.models : mergeModelOptions(res.models, presets)
          const source = res.source || cliAuth.mode
          return {
            ok: true,
            source,
            models,
            message: "已同步本机 " + (cliAuth.badge || cliAuth.mode) + " 模型列表（共 " + models.length + " 个）",
          }
        }
      } catch {}
    }
    return {
      ok: true,
      source: "preset",
      models: presets,
      message: "已加载 " + presets.length + " 个 " + (cliAuth.badge || cliAuth.mode) + " 推荐模型（留空时自动使用账号默认模型）",
    }
  }

  const protocol = resolveProtocol(config, preset)
  const url = deriveModelsEndpoint(config.endpoint, protocol)
  const isLocal = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/i.test(url)
  if (!url || (!config.apiKey && !isLocal)) {
    return { ok: true, source: "preset", models: presets, message: "已加载 " + presets.length + " 个预设模型（填入 API Key 后可在线拉取最新列表）" }
  }
  try {
    const isGeminiNative = protocol === "gemini"
    const headers = protocol === "anthropic"
      ? { "x-api-key": config.apiKey, "anthropic-version": config.apiVersion || "2023-06-01" }
      : isGeminiNative
        ? (config.apiKey ? { "x-goog-api-key": config.apiKey } : {})
        : (config.apiKey ? { Authorization: "Bearer " + config.apiKey } : {})
    const data = await withTimeout(8000, async (signal) => {
      const res = await fetchImpl(url, { headers, signal })
      if (!res.ok) throw new Error("HTTP " + res.status)
      return res.json()
    })
    const remoteRaw = Array.isArray(data?.data)
      ? data.data.map((m) => ({ id: m.id, label: m.display_name ? m.display_name + " (" + m.id + ")" : m.id }))
      : Array.isArray(data?.models)
        ? data.models
          .filter((m) => !isGeminiNative || !Array.isArray(m.supportedGenerationMethods) || m.supportedGenerationMethods.includes("generateContent"))
          .map((m) => {
            const rawId = String(m.name || m.id || "").trim()
            const id = isGeminiNative ? rawId.replace(/^models\//i, "") : rawId
            const display = m.displayName || m.display_name || ""
            return { id, label: display && display.toLowerCase() !== id.toLowerCase() ? display + " (" + id + ")" : id }
          })
          .filter((m) => Boolean(m.id))
        : []
    const models = remoteRaw.length ? mergeModelOptions(remoteRaw, presets) : presets
    return {
      ok: true,
      source: remoteRaw.length ? "remote" : "preset",
      models,
      message: remoteRaw.length ? "已拉取 " + remoteRaw.length + " 个在线模型" : "已加载 " + presets.length + " 个预设模型",
    }
  } catch (error) {
    return {
      ok: true,
      source: "preset",
      models: presets,
      message: "在线拉取失败（" + error.message + "），已回退到预设列表",
    }
  }
}

module.exports = { probeService, listProviderModels }
