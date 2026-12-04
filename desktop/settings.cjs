"use strict"
const fs = require("node:fs/promises")
const path = require("node:path")
const { randomUUID } = require("node:crypto")
const {
  defaultSettings,
  normalizeSettings,
  mergeSettingsPatch,
  sanitizeSettingsForUI,
} = require("../host/providers.cjs")
const { readCodexCachedModelsSync } = require("../host/codex-cli.cjs")
const { readAntigravitySettingsModelsSync } = require("../host/antigravity-cli.cjs")

async function atomicWrite(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const temporary = path.join(path.dirname(file), ".settings-" + randomUUID() + ".tmp")
  try {
    await fs.writeFile(temporary, text, { encoding: "utf8", flag: "wx" })
    await fs.rename(temporary, file)
  } finally {
    await fs.rm(temporary, { force: true })
  }
}

function createSettingsStore({ file, safeStorage } = {}) {
  let state = defaultSettings()
  let writes = Promise.resolve()

  function canEncrypt() {
    return Boolean(safeStorage && typeof safeStorage.isEncryptionAvailable === "function" && safeStorage.isEncryptionAvailable())
  }

  function encodeSecret(value) {
    if (!value) return ""
    if (canEncrypt()) return "enc:" + safeStorage.encryptString(value).toString("base64")
    return "plain:" + Buffer.from(value, "utf8").toString("base64")
  }

  function decodeSecret(stored) {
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

  async function restore() {
    try {
      const saved = JSON.parse(await fs.readFile(file, "utf8"))
      const decodeProvider = (entry) => entry ? { ...entry, apiKey: decodeSecret(entry.apiKey) } : undefined
      const savedProviders = saved?.providers ?? {}
      const codexDecoded = decodeProvider(savedProviders.codex ?? saved?.codex)
      state = normalizeSettings({
        codex: codexDecoded,
        providers: {
          codex: codexDecoded,
          gemini: decodeProvider(savedProviders.gemini),
          deepseek: decodeProvider(savedProviders.deepseek),
          anthropic: decodeProvider(savedProviders.anthropic),
          custom: decodeProvider(savedProviders.custom),
        },
        agents: saved?.agents,
        skills: saved?.skills,
        mcpServers: Array.isArray(saved?.mcpServers)
          ? saved.mcpServers.map((server) => ({ ...server, authToken: decodeSecret(server?.authToken) }))
          : undefined,
        comfy: {
          localUrl: saved?.comfy?.localUrl,
          cloudUrl: saved?.comfy?.cloudUrl,
          cloudApiKey: decodeSecret(saved?.comfy?.cloudApiKey),
        },
        plugins: saved?.plugins,
        security: saved?.security,
      })
    } catch (error) {
      if (error.code !== "ENOENT") console.warn("无法读取服务设置：", error.message)
      state = defaultSettings()
    }
  }

  function persist() {
    const encodeProvider = (entry) => ({
      endpoint: entry.endpoint,
      model: entry.model,
      apiKey: encodeSecret(entry.apiKey),
      ...(entry.authMode !== undefined ? { authMode: entry.authMode } : {}),
      ...(entry.cliPath !== undefined ? { cliPath: entry.cliPath } : {}),
      ...(entry.sandbox !== undefined ? { sandbox: entry.sandbox } : {}),
    })
    const serialized = JSON.stringify({
      version: 2,
      codex: encodeProvider(state.providers.codex),
      providers: {
        codex: encodeProvider(state.providers.codex),
        gemini: encodeProvider(state.providers.gemini),
        deepseek: encodeProvider(state.providers.deepseek),
        anthropic: encodeProvider(state.providers.anthropic),
        custom: encodeProvider(state.providers.custom),
      },
      agents: state.agents,
      skills: state.skills,
      mcpServers: state.mcpServers.map((server) => ({
        ...server,
        authToken: encodeSecret(server.authToken),
      })),
      comfy: {
        localUrl: state.comfy.localUrl,
        cloudUrl: state.comfy.cloudUrl,
        cloudApiKey: encodeSecret(state.comfy.cloudApiKey),
      },
      plugins: state.plugins,
      security: state.security,
    }, null, 2)
    writes = writes.then(() => atomicWrite(file, serialized)).catch((error) => {
      console.warn("无法保存服务设置：", error.message)
    })
    return writes
  }

  function getPublic() {
    return sanitizeSettingsForUI(state, {
      codexApiKey: Boolean(process.env.OPENAI_API_KEY),
      geminiApiKey: Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY),
      deepseekApiKey: Boolean(process.env.DEEPSEEK_API_KEY),
      anthropicApiKey: Boolean(process.env.ANTHROPIC_API_KEY),
      customApiKey: Boolean(process.env.CUSTOM_LLM_API_KEY),
      comfyCloudApiKey: Boolean(process.env.COMFY_CLOUD_API_KEY),
    }, {
      codexCliModels: readCodexCachedModelsSync(),
      antigravityCliModels: readAntigravitySettingsModelsSync(),
    })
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
