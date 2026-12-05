"use strict"
const { asRecord } = require("../sdk/node.cjs")
const { normalizeSkill } = require("./skills.cjs")
const { normalizeMcpServer } = require("./mcp.cjs")
const {
  PROVIDER_PRESETS,
  getProviderPreset,
  getPresetModels,
  defaultAgents,
  normalizeAgentProfile,
  createAgentRuntime,
  sleep,
} = require("./agent-runtime.cjs")

const SECRET_KEY_HINT = /(?:key|secret|token|password|passwd|credential|authorization|bearer)/i
const MCP_SECRET_PLACEHOLDER = "__BP_MASKED_SECRET__"

function buildDefaultProviderEntry(preset) {
  const base = {
    endpoint: preset.endpoint || "",
    model: preset.model || "",
    apiKey: "",
  }
  if (preset.cliAuth) {
    base.authMode = "api-key"
    base.cliPath = preset.cliAuth.defaultCliPath || preset.id
    base.sandbox = preset.cliAuth.defaultSandbox || "read-only"
  }
  return base
}

function defaultSettings() {
  const providers = {}
  for (const [id, preset] of Object.entries(PROVIDER_PRESETS)) {
    providers[id] = buildDefaultProviderEntry(preset)
  }
  return {
    providers,
    agents: defaultAgents(),
    skills: [],
    mcpServers: [],
    plugins: {
      allowExternal: false,
      trustedIds: [],
      disabledIds: [],
    },
    pluginConfigs: {},
    security: {
      allowedExecDirs: [],
      allowedExecEnvVars: [],
    },
  }
}

function normalizePluginConfigs(raw) {
  if (!asRecord(raw)) return {}
  const out = {}
  for (const [pluginId, cfg] of Object.entries(raw)) {
    const cleanId = String(pluginId || "").trim()
    if (!cleanId || !asRecord(cfg)) continue
    const entry = {}
    for (const [key, value] of Object.entries(cfg)) {
      if (value === undefined) continue
      entry[key] = value
    }
    out[cleanId] = entry
  }
  return out
}

function cleanStringList(list) {
  if (!Array.isArray(list)) return []
  return [...new Set(list.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()))]
}

function normalizePluginPolicy(raw) {
  const entry = asRecord(raw) ? raw : {}
  return {
    allowExternal: entry.allowExternal === true,
    trustedIds: cleanStringList(entry.trustedIds),
    disabledIds: cleanStringList(entry.disabledIds),
  }
}

function normalizeSecurityPolicy(raw) {
  const entry = asRecord(raw) ? raw : {}
  return {
    allowedExecDirs: cleanStringList(entry.allowedExecDirs),
    allowedExecEnvVars: cleanStringList(entry.allowedExecEnvVars),
  }
}

function cleanString(value, fallback = "") {
  return typeof value === "string" ? value.trim() : fallback
}

function normalizeProviderEntry(id, raw, fallback = {}) {
  const entry = asRecord(raw) ? raw : {}
  const preset = getProviderPreset(id)
  const cliAuth = preset?.cliAuth ?? null
  const extras = {}
  const reservedKeys = new Set(["endpoint", "model", "apiKey", "protocol", "authMode", "cliPath", "sandbox"])
  for (const [k, v] of Object.entries(entry)) {
    if (!reservedKeys.has(k) && v !== undefined) extras[k] = v
  }
  const base = {
    ...extras,
    endpoint: cleanString(entry.endpoint, fallback.endpoint || "") || fallback.endpoint || "",
    model: cleanString(entry.model, fallback.model || "") || fallback.model || "",
    apiKey: cleanString(entry.apiKey, ""),
  }
  if (typeof entry.protocol === "string" && entry.protocol.trim()) {
    base.protocol = entry.protocol.trim()
  }
  if (cliAuth) {
    base.authMode = entry.authMode === cliAuth.mode ? cliAuth.mode : "api-key"
    base.cliPath = cleanString(entry.cliPath, fallback.cliPath || cliAuth.defaultCliPath || id) || cliAuth.defaultCliPath || id
    base.sandbox = entry.sandbox === "workspace-write" ? "workspace-write" : "read-only"
    if (base.authMode === cliAuth.mode) {
      base.model = typeof entry.model === "string" ? entry.model.trim() : ""
    }
  }
  return base
}

function normalizeSettings(raw) {
  const base = defaultSettings()
  const input = asRecord(raw) ? raw : {}
  const rawProviders = asRecord(input.providers) ? input.providers : {}
  const providers = {}
  const providerIds = new Set([...Object.keys(base.providers), ...Object.keys(rawProviders)])
  for (const id of providerIds) {
    providers[id] = normalizeProviderEntry(id, rawProviders[id], base.providers[id] ?? { endpoint: "", model: "" })
  }
  const agents = Array.isArray(input.agents)
    ? input.agents.map(normalizeAgentProfile).filter(Boolean)
    : base.agents
  const skills = Array.isArray(input.skills)
    ? input.skills.map(normalizeSkill).filter(Boolean)
    : []
  const mcpServers = Array.isArray(input.mcpServers)
    ? input.mcpServers.map(normalizeMcpServer).filter(Boolean)
    : []
  return {
    providers,
    agents,
    skills,
    mcpServers,
    plugins: normalizePluginPolicy(input.plugins),
    pluginConfigs: normalizePluginConfigs(input.pluginConfigs),
    security: normalizeSecurityPolicy(input.security),
  }
}

function mergeProviderPatch(current, patch) {
  if (!asRecord(patch)) return current
  const merged = { ...current }
  if (patch.authMode !== undefined && patch.authMode !== current.authMode && patch.model === undefined) {
    merged.model = ""
  }
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined) merged[k] = v
  }
  return merged
}

function restoreMaskedMap(nextMap, oldMap) {
  if (!asRecord(nextMap)) return nextMap
  if (!asRecord(oldMap)) return nextMap
  const out = { ...nextMap }
  for (const [k, v] of Object.entries(out)) {
    if (v === MCP_SECRET_PLACEHOLDER && Object.hasOwn(oldMap, k)) {
      out[k] = oldMap[k]
    }
  }
  return out
}

function redactSecretMap(map) {
  if (!asRecord(map)) return map
  const out = {}
  for (const [k, v] of Object.entries(map)) {
    out[k] = (SECRET_KEY_HINT.test(k) && typeof v === "string" && v.trim()) ? MCP_SECRET_PLACEHOLDER : v
  }
  return out
}

function mergeMcpServers(currentList, nextList) {
  const previous = new Map((currentList ?? []).map((item) => [item.id, item]))
  return nextList.map((raw, index) => {
    const normalized = normalizeMcpServer(raw, index)
    if (!normalized) return null
    const old = previous.get(normalized.id)
    if (raw.authToken === undefined && old?.authToken) normalized.authToken = old.authToken
    if (old?.env) normalized.env = restoreMaskedMap(normalized.env, old.env)
    if (old?.headers) normalized.headers = restoreMaskedMap(normalized.headers, old.headers)
    return normalized
  }).filter(Boolean)
}

function mergePluginConfigsPatch(currentConfigs, patchConfigs) {
  const merged = normalizePluginConfigs(currentConfigs)
  if (!asRecord(patchConfigs)) return merged
  for (const [pluginId, patch] of Object.entries(patchConfigs)) {
    const cleanId = String(pluginId || "").trim()
    if (!cleanId || !asRecord(patch)) continue
    const prev = asRecord(merged[cleanId]) ? { ...merged[cleanId] } : {}
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue
      prev[key] = value
    }
    merged[cleanId] = prev
  }
  return merged
}

function mergeSettingsPatch(current, patch) {
  const base = normalizeSettings(current)
  if (!asRecord(patch)) return base
  const patchProviders = asRecord(patch.providers) ? patch.providers : {}
  const providers = {}
  const providerIds = new Set([...Object.keys(base.providers), ...Object.keys(patchProviders)])
  for (const id of providerIds) {
    const currentEntry = base.providers[id] ?? { endpoint: "", model: "", apiKey: "" }
    providers[id] = mergeProviderPatch(currentEntry, patchProviders[id])
  }
  const patchPlugins = asRecord(patch.plugins) ? patch.plugins : {}
  const patchSecurity = asRecord(patch.security) ? patch.security : {}
  return normalizeSettings({
    providers,
    agents: Array.isArray(patch.agents) ? patch.agents : base.agents,
    skills: Array.isArray(patch.skills) ? patch.skills : base.skills,
    mcpServers: Array.isArray(patch.mcpServers) ? mergeMcpServers(base.mcpServers, patch.mcpServers) : base.mcpServers,
    plugins: {
      allowExternal: patchPlugins.allowExternal !== undefined ? patchPlugins.allowExternal : base.plugins.allowExternal,
      trustedIds: patchPlugins.trustedIds !== undefined ? patchPlugins.trustedIds : base.plugins.trustedIds,
      disabledIds: patchPlugins.disabledIds !== undefined ? patchPlugins.disabledIds : base.plugins.disabledIds,
    },
    pluginConfigs: mergePluginConfigsPatch(base.pluginConfigs, patch.pluginConfigs),
    security: {
      allowedExecDirs: patchSecurity.allowedExecDirs !== undefined ? patchSecurity.allowedExecDirs : base.security.allowedExecDirs,
      allowedExecEnvVars: patchSecurity.allowedExecEnvVars !== undefined ? patchSecurity.allowedExecEnvVars : base.security.allowedExecEnvVars,
    },
  })
}

function mergeModelOptions(primary, fallback) {
  const seen = new Set()
  const out = []
  for (const item of [...(primary ?? []), ...(fallback ?? [])]) {
    const id = typeof item === "string" ? item.trim() : String(item?.id ?? "").trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({ id, label: typeof item === "object" && item?.label ? item.label : id })
  }
  return out
}

function sanitizePluginConfigsForUI(pluginConfigs, schemas = {}) {
  const safe = {}
  const secrets = {}
  const schemaMap = asRecord(schemas) ? schemas : {}
  const allPluginIds = new Set([...Object.keys(pluginConfigs ?? {}), ...Object.keys(schemaMap)])
  for (const pluginId of allPluginIds) {
    const raw = asRecord(pluginConfigs?.[pluginId]) ? pluginConfigs[pluginId] : {}
    const fields = Array.isArray(schemaMap[pluginId]) ? schemaMap[pluginId] : []
    const secretIds = new Set(fields.filter((f) => f?.secret === true).map((f) => f.id))
    const entry = {}
    const entrySecrets = {}
    for (const [key, value] of Object.entries(raw)) {
      const looksSecret = secretIds.has(key) || SECRET_KEY_HINT.test(key)
      if (looksSecret) {
        entrySecrets[key] = Boolean(typeof value === "string" ? value.trim() : value)
      } else {
        entry[key] = value
      }
    }
    for (const field of fields) {
      if (field?.secret === true && !(field.id in entrySecrets)) {
        entrySecrets[field.id] = false
      }
    }
    if (Object.keys(entry).length) safe[pluginId] = entry
    if (Object.keys(entrySecrets).length) secrets[pluginId] = entrySecrets
  }
  return { pluginConfigs: safe, pluginConfigSecrets: secrets }
}

function sanitizeSettingsForUI(settings, envFlags = {}, extra = {}) {
  const normalized = normalizeSettings(settings)
  const extraCliModels = asRecord(extra.cliModels) ? extra.cliModels : {}
  const resolveCliModels = (id, cliAuth) => {
    const cliMode = cliAuth.mode
    const presetList = getPresetModels(id, cliMode)
    const replacePresets = cliAuth.replacePresetModels === true
    const extraList = Array.isArray(extraCliModels[cliMode]) && extraCliModels[cliMode].length
      ? extraCliModels[cliMode]
      : (cliMode === "codex-cli" && Array.isArray(extra.codexCliModels) && extra.codexCliModels.length
        ? extra.codexCliModels
        : (cliMode === "antigravity-cli" && Array.isArray(extra.antigravityCliModels) && extra.antigravityCliModels.length
          ? extra.antigravityCliModels
          : null))
    if (extraList) return replacePresets ? extraList : mergeModelOptions(extraList, presetList)
    return presetList
  }

  const providers = {}
  for (const [id, entry] of Object.entries(normalized.providers)) {
    const preset = getProviderPreset(id)
    const cliAuth = preset?.cliAuth ?? null
    const hasEnvApiKey = Boolean(envFlags.providers?.[id] ?? envFlags[id + "ApiKey"])
    providers[id] = {
      id,
      label: preset?.label ?? id,
      endpoint: entry.endpoint,
      model: entry.model,
      defaultModel: preset?.model ?? "",
      models: getPresetModels(id, "api-key"),
      hasApiKey: Boolean(entry.apiKey),
      hasEnvApiKey,
      ...(cliAuth ? {
        authMode: entry.authMode,
        cliPath: entry.cliPath,
        sandbox: entry.sandbox,
        cliAuth: { ...cliAuth },
        cliModels: resolveCliModels(id, cliAuth),
      } : {}),
    }
  }
  const { pluginConfigs, pluginConfigSecrets } = sanitizePluginConfigsForUI(
    normalized.pluginConfigs,
    extra.pluginSettingSchemas,
  )
  return {
    providers,
    agents: normalized.agents,
    skills: normalized.skills,
    mcpServers: normalized.mcpServers.map(({ authToken, env, headers, ...rest }) => ({
      ...rest,
      ...(env ? { env: redactSecretMap(env) } : {}),
      ...(headers ? { headers: redactSecretMap(headers) } : {}),
      hasAuthToken: Boolean(authToken),
    })),
    plugins: normalized.plugins,
    pluginConfigs,
    pluginConfigSecrets,
    security: normalized.security,
  }
}

async function performHttpRequest({ method = "GET", url, headers = {}, body, timeoutMs = 15000 }, signal, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== "function") throw new Error("当前运行环境不支持 HTTP 请求")
  if (!/^https?:\/\//i.test(url)) throw new Error("HTTP 请求地址必须以 http:// 或 https:// 开头")
  const controller = new AbortController()
  const onAbort = () => controller.abort(signal?.reason)
  signal?.addEventListener("abort", onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(new Error("HTTP 请求超时 (" + timeoutMs + " ms)")), Math.max(100, timeoutMs))
  try {
    const reqHeaders = { ...(asRecord(headers) ? headers : {}) }
    let payload
    if (!["GET", "HEAD"].includes(String(method).toUpperCase()) && body !== undefined && body !== "") {
      if (typeof body === "string") payload = body
      else {
        payload = JSON.stringify(body)
        if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === "content-type")) {
          reqHeaders["Content-Type"] = "application/json"
        }
      }
    }
    const response = await fetchImpl(url, {
      method: String(method).toUpperCase(),
      headers: reqHeaders,
      ...(payload !== undefined ? { body: payload } : {}),
      signal: controller.signal,
    })
    const text = await response.text()
    if (!response.ok) {
      throw new Error("HTTP " + response.status + " " + (response.statusText || "") + (text ? " · " + text.slice(0, 140) : ""))
    }
    return { status: response.status, text }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", onAbort)
  }
}

function createConfiguredProviders({
  settings,
  demo = false,
  io,
  agents,
  mcpClientFactory,
  loadWorkspaceSkills,
  cliRunners,
  codexCliRunner,
  antigravityCliRunner,
  providerRegistry,
  fetchImpl,
} = {}) {
  const normalized = normalizeSettings(settings)
  const resolvedAgents = agents ?? createAgentRuntime({
    settings: normalized,
    demo,
    io,
    mcpClientFactory,
    loadWorkspaceSkills,
    cliRunners,
    codexCliRunner,
    antigravityCliRunner,
    ...(providerRegistry ? { providerRegistry } : {}),
    fetchImpl,
  })
  return { agents: resolvedAgents }
}

module.exports = {
  PROVIDER_PRESETS,
  SECRET_KEY_HINT,
  defaultSettings,
  normalizeSettings,
  mergeSettingsPatch,
  mergeModelOptions,
  sanitizeSettingsForUI,
  sleep,
  performHttpRequest,
  createConfiguredProviders,
}
