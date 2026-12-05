"use strict"
const fs = require("node:fs/promises")
const {
  PROVIDER_PRESETS,
  SECRET_KEY_HINT,
  defaultSettings,
  normalizeSettings,
  mergeSettingsPatch,
  sanitizeSettingsForUI,
} = require("../host/providers.cjs")
const { readAllCliCachedModelsSync } = require("../host/cli-services.cjs")
const { atomicWriteFile } = require("../host/atomic-write.cjs")

function createSettingsStore({ file, safeStorage, getPluginSettingSchemas } = {}) {
  let state = defaultSettings()
  let writes = Promise.resolve()
  const rememberedSecretPluginKeys = new Map()

  function canEncrypt() {
    return Boolean(safeStorage && typeof safeStorage.isEncryptionAvailable === "function" && safeStorage.isEncryptionAvailable())
  }

  function encodeSecret(value) {
    if (!value) return ""
    if (canEncrypt()) return "enc:" + safeStorage.encryptString(value).toString("base64")
    return "plain:" + Buffer.from(value, "utf8").toString("base64")
  }

  function decodeSecret(stored) {
    if (stored && typeof stored === "object" && typeof stored.__bpSecret === "string") {
      return decodeSecret(stored.__bpSecret)
    }
    if (typeof stored !== "string" || !stored) return ""
    if (stored.startsWith("enc:")) {
      if (!canEncrypt()) return ""
      try { return safeStorage.decryptString(Buffer.from(stored.slice(4), "base64")) } catch { return "" }
    }
    if (stored.startsWith("plain:")) {
      try { return Buffer.from(stored.slice(6), "base64").toString("utf8") } catch { return "" }
    }
    return stored
  }

  function encodeSecretMap(map) {
    if (!map || typeof map !== "object") return undefined
    const out = {}
    for (const [key, value] of Object.entries(map)) {
      if (typeof value === "string" && value && SECRET_KEY_HINT.test(key)) {
        out[key] = { __bpSecret: encodeSecret(value) }
      } else {
        out[key] = value
      }
    }
    return out
  }

  function decodeSecretMap(map) {
    if (!map || typeof map !== "object") return undefined
    const out = {}
    for (const [key, value] of Object.entries(map)) {
      if (value && typeof value === "object" && typeof value.__bpSecret === "string") {
        out[key] = decodeSecret(value.__bpSecret)
      } else {
        out[key] = value
      }
    }
    return out
  }

  function resolvePluginSchemas() {
    if (typeof getPluginSettingSchemas !== "function") return {}
    const raw = getPluginSettingSchemas()
    return raw && typeof raw === "object" ? raw : {}
  }

  function rememberSecretPluginKey(pluginId, fieldId) {
    let set = rememberedSecretPluginKeys.get(pluginId)
    if (!set) {
      set = new Set()
      rememberedSecretPluginKeys.set(pluginId, set)
    }
    set.add(fieldId)
  }

  function isSecretPluginField(pluginId, fieldId) {
    const schemas = resolvePluginSchemas()
    const fields = Array.isArray(schemas[pluginId]) ? schemas[pluginId] : []
    const matched = fields.find((f) => f?.id === fieldId)
    if (matched) return matched.secret === true
    if (rememberedSecretPluginKeys.get(pluginId)?.has(fieldId)) return true
    return SECRET_KEY_HINT.test(fieldId)
  }

  function decodePluginConfigs(rawConfigs) {
    if (!rawConfigs || typeof rawConfigs !== "object") return {}
    const out = {}
    for (const [pluginId, cfg] of Object.entries(rawConfigs)) {
      if (!cfg || typeof cfg !== "object") continue
      const entry = {}
      for (const [key, value] of Object.entries(cfg)) {
        if (value && typeof value === "object" && typeof value.__bpSecret === "string") {
          rememberSecretPluginKey(pluginId, key)
          entry[key] = decodeSecret(value.__bpSecret)
        } else {
          entry[key] = value
        }
      }
      out[pluginId] = entry
    }
    return out
  }

  function encodePluginConfigs(configs) {
    const out = {}
    for (const [pluginId, cfg] of Object.entries(configs ?? {})) {
      if (!cfg || typeof cfg !== "object") continue
      const entry = {}
      for (const [key, value] of Object.entries(cfg)) {
        if (typeof value === "string" && isSecretPluginField(pluginId, key)) {
          rememberSecretPluginKey(pluginId, key)
          entry[key] = value ? { __bpSecret: encodeSecret(value) } : ""
        } else {
          entry[key] = value
        }
      }
      out[pluginId] = entry
    }
    return out
  }

  async function restore() {
    rememberedSecretPluginKeys.clear()
    try {
      const saved = JSON.parse(await fs.readFile(file, "utf8"))
      const decodeProvider = (entry) => entry ? { ...entry, apiKey: decodeSecret(entry.apiKey) } : undefined
      const savedProviders = saved?.providers && typeof saved.providers === "object" ? saved.providers : {}
      const decodedProviders = {}
      for (const [id, entry] of Object.entries(savedProviders)) {
        decodedProviders[id] = decodeProvider(entry)
      }
      state = normalizeSettings({
        providers: decodedProviders,
        agents: saved?.agents,
        skills: saved?.skills,
        mcpServers: Array.isArray(saved?.mcpServers)
          ? saved.mcpServers.map((server) => ({
            ...server,
            authToken: decodeSecret(server?.authToken),
            ...(server?.env ? { env: decodeSecretMap(server.env) } : {}),
            ...(server?.headers ? { headers: decodeSecretMap(server.headers) } : {}),
          }))
          : undefined,
        plugins: saved?.plugins,
        pluginConfigs: decodePluginConfigs(saved?.pluginConfigs),
        security: saved?.security,
      })
    } catch (error) {
      if (error.code !== "ENOENT") console.warn("无法读取服务设置：", error.message)
      state = defaultSettings()
    }
  }

  function persist() {
    const encodeProvider = (entry) => ({
      ...entry,
      apiKey: encodeSecret(entry.apiKey),
    })
    const encodedProviders = {}
    for (const [id, entry] of Object.entries(state.providers ?? {})) {
      encodedProviders[id] = encodeProvider(entry)
    }
    const serialized = JSON.stringify({
      version: 2,
      providers: encodedProviders,
      agents: state.agents,
      skills: state.skills,
      mcpServers: state.mcpServers.map((server) => ({
        ...server,
        authToken: encodeSecret(server.authToken),
        ...(server.env ? { env: encodeSecretMap(server.env) } : {}),
        ...(server.headers ? { headers: encodeSecretMap(server.headers) } : {}),
      })),
      plugins: state.plugins,
      pluginConfigs: encodePluginConfigs(state.pluginConfigs),
      security: state.security,
    }, null, 2)
    writes = writes.then(() => atomicWriteFile(file, serialized, { prefix: ".settings-" })).catch((error) => {
      console.warn("无法保存服务设置：", error.message)
    })
    return writes
  }

  function getPublic() {
    const providerEnvFlags = {}
    for (const [id, preset] of Object.entries(PROVIDER_PRESETS)) {
      providerEnvFlags[id] = (preset.envKeys ?? []).some((key) => Boolean(process.env[key]))
    }
    return {
      ...sanitizeSettingsForUI(state, {
        providers: providerEnvFlags,
      }, {
        cliModels: readAllCliCachedModelsSync(),
        pluginSettingSchemas: resolvePluginSchemas(),
      }),
      encryptionAvailable: canEncrypt(),
    }
  }

  function getRuntime() {
    return structuredClone(state)
  }

  async function update(patch) {
    state = mergeSettingsPatch(state, patch)
    await persist()
    return getPublic()
  }

  return { restore, getPublic, getRuntime, update }
}

module.exports = { createSettingsStore }
