"use strict"
const { createProviderRegistry, getPresetModels } = require("./agent-runtime.cjs")
const { createHttpMcpClient } = require("./mcp.cjs")
const { normalizeSettings, resolveComfyCloudUrl, isOfficialComfyCloudUrl, validateComfyCloudApiKey } = require("./providers.cjs")

async function withTimeout(ms, work) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error("连接探测超时 (" + ms + " ms)")), ms)
  try {
    return await work(controller.signal)
  } finally {
    clearTimeout(timer)
  }
}

async function probeService({ kind, id, settings, mcpClientFactory, codexCliProbe, antigravityCliProbe, fetchImpl = globalThis.fetch }) {
  const normalized = normalizeSettings(settings)
  const started = performance.now()
  try {
    if (kind === "provider") {
      const config = normalized.providers[id]
      if (!config) throw new Error("未知模型服务：" + id)
      if (id === "codex" && config.authMode === "codex-cli") {
        if (typeof codexCliProbe !== "function") {
          return {
            ok: false,
            latencyMs: Math.round(performance.now() - started),
            message: "Codex 订阅认证（Codex CLI）仅支持在桌面版或 CLI 中检测和运行，Web 版请切换为 API Key 模式",
          }
        }
        return await withTimeout(15000, (signal) => codexCliProbe({ cliPath: config.cliPath, signal }))
      }
      if (id === "gemini" && config.authMode === "antigravity-cli") {
        if (typeof antigravityCliProbe !== "function") {
          return {
            ok: false,
            latencyMs: Math.round(performance.now() - started),
            message: "Antigravity 账号认证（Antigravity CLI）仅支持在桌面版或 CLI 中检测和运行，Web 版请切换为 Gemini API Key 模式",
          }
        }
        return await withTimeout(20000, (signal) => antigravityCliProbe({ cliPath: config.cliPath, signal }))
      }
      const provider = createProviderRegistry().create(id, config, fetchImpl)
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
    if (kind === "comfy-local") {
      const url = normalized.comfy.localUrl.replace(/\/+$/, "")
      if (!url) throw new Error("尚未填写本地 ComfyUI 地址")
      const stats = await withTimeout(8000, async (signal) => {
        const res = await fetchImpl(url + "/system_stats", { signal })
        if (!res.ok) throw new Error("HTTP " + res.status)
        return res.json().catch(() => ({}))
      })
      const latencyMs = Math.round(performance.now() - started)
      const gpu = stats?.devices?.[0]?.name || ""
      return {
        ok: true,
        latencyMs,
        message: "本地 ComfyUI 在线 (" + latencyMs + " ms)" + (gpu ? " · " + gpu : ""),
      }
    }
    if (kind === "comfy-cloud") {
      const url = resolveComfyCloudUrl(normalized.comfy)
      const apiKey = normalized.comfy.cloudApiKey
      validateComfyCloudApiKey(apiKey)
      if (isOfficialComfyCloudUrl(url)) {
        if (!apiKey) throw new Error("请填写 Comfy Cloud API Key")
        await withTimeout(8000, async (signal) => {
          const response = await fetchImpl(new URL("/api/v2/jobs?limit=1", url).href, {
            headers: { Authorization: "Bearer " + apiKey },
            redirect: "error",
            signal,
          })
          if (!response.ok) throw new Error("Comfy Cloud API 返回 HTTP " + response.status)
        })
        const latencyMs = Math.round(performance.now() - started)
        return { ok: true, latencyMs, message: "Comfy Cloud API 认证成功 (" + latencyMs + " ms)" }
      }
      const status = await withTimeout(8000, async (signal) => {
        const res = await fetchImpl(url, {
          method: "HEAD",
          headers: apiKey ? { Authorization: "Bearer " + apiKey } : {},
          signal,
        }).catch(() => fetchImpl(url, { method: "OPTIONS", signal }))
        return res.status
      })
      const latencyMs = Math.round(performance.now() - started)
      return {
        ok: status < 500,
        latencyMs,
        message: status < 500 ? "Comfy Cloud 端点可达 (HTTP " + status + ", " + latencyMs + " ms)" : "端点返回 HTTP " + status,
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

function deriveModelsEndpoint(endpoint, providerId) {
  if (!endpoint) return ""
  const clean = endpoint.trim().replace(/\/+$/, "")
  if (providerId === "anthropic") return clean.replace(/\/messages$/i, "/models")
  if (providerId === "gemini") {
    if (/\/chat\/completions$/i.test(clean)) return clean.replace(/\/chat\/completions$/i, "/models")
    if (/\/models$/i.test(clean)) return clean
    if (/\/models\/[^/]+:generateContent$/i.test(clean)) return clean.replace(/\/models\/[^/]+:generateContent$/i, "/models")
    if (/\/v\d+(?:alpha|beta\d*)?$/i.test(clean)) return clean + "/models"
    return clean
  }
  return clean.replace(/\/(?:responses|chat\/completions|completions)$/i, "/models")
}

function mergeModelLists(primary, fallback) {
  const seen = new Set()
  const merged = []
  for (const item of [...primary, ...fallback]) {
    const id = typeof item === "string" ? item.trim() : String(item?.id ?? "").trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const label = typeof item === "object" && item?.label ? item.label : id
    merged.push({ id, label })
  }
  return merged
}

async function listProviderModels({ providerId, authMode, settings, codexCliModels, antigravityCliModels, fetchImpl = globalThis.fetch } = {}) {
  const normalized = normalizeSettings(settings)
  const config = normalized.providers[providerId]
  if (!config) return { ok: false, source: "none", models: [], message: "未知模型服务：" + providerId }
  const mode = providerId === "codex"
    ? (authMode || config.authMode || "api-key")
    : providerId === "gemini"
      ? (authMode || config.authMode || "api-key")
      : "api-key"
  const presets = getPresetModels(providerId, mode)

  if (providerId === "codex" && mode === "codex-cli") {
    if (typeof codexCliModels === "function") {
      try {
        const res = await codexCliModels()
        if (res?.models?.length) {
          return {
            ok: true,
            source: "codex-cache",
            models: res.models,
            message: "已从本机 Codex CLI 缓存读取 " + res.models.length + " 个可用模型",
          }
        }
      } catch {}
    }
    return {
      ok: true,
      source: "preset",
      models: presets,
      message: "已加载 " + presets.length + " 个 Codex 订阅推荐模型（登录运行 Codex CLI 后将自动同步本机最新列表）",
    }
  }

  if (providerId === "gemini" && mode === "antigravity-cli") {
    if (typeof antigravityCliModels === "function") {
      try {
        const res = await antigravityCliModels()
        if (res?.models?.length) {
          const merged = mergeModelLists(res.models, presets)
          return {
            ok: true,
            source: "antigravity-settings",
            models: merged,
            message: "已同步本机 Antigravity CLI 配置并加载 " + merged.length + " 个可用模型",
          }
        }
      } catch {}
    }
    return {
      ok: true,
      source: "preset",
      models: presets,
      message: "已加载 " + presets.length + " 个 Antigravity CLI 推荐模型（留空时自动使用账号默认模型）",
    }
  }

  const url = deriveModelsEndpoint(config.endpoint, providerId)
  const isLocal = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/i.test(url)
  if (!url || (!config.apiKey && !isLocal)) {
    return { ok: true, source: "preset", models: presets, message: "已加载 " + presets.length + " 个预设模型（填入 API Key 后可在线拉取最新列表）" }
  }
  try {
    const isGeminiNative = providerId === "gemini" && !/\/chat\/completions\/?$/i.test(config.endpoint)
    const headers = providerId === "anthropic"
      ? { "x-api-key": config.apiKey, "anthropic-version": "2023-06-01" }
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
    const models = remoteRaw.length ? mergeModelLists(remoteRaw, presets) : presets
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
