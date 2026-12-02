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
      state = normalizeSettings({
        codex: {
          endpoint: saved?.codex?.endpoint,
          model: saved?.codex?.model,
          apiKey: decodeSecret(saved?.codex?.apiKey),
        },
        comfy: {
          localUrl: saved?.comfy?.localUrl,
          cloudUrl: saved?.comfy?.cloudUrl,
          cloudApiKey: decodeSecret(saved?.comfy?.cloudApiKey),
        },
      })
    } catch (error) {
      if (error.code !== "ENOENT") console.warn("无法读取服务设置：", error.message)
      state = defaultSettings()
    }
  }

  function persist() {
    const serialized = JSON.stringify({
      version: 1,
      codex: {
        endpoint: state.codex.endpoint,
        model: state.codex.model,
        apiKey: encodeSecret(state.codex.apiKey),
      },
      comfy: {
        localUrl: state.comfy.localUrl,
        cloudUrl: state.comfy.cloudUrl,
        cloudApiKey: encodeSecret(state.comfy.cloudApiKey),
      },
    }, null, 2)
    writes = writes.then(() => atomicWrite(file, serialized)).catch((error) => {
      console.warn("无法保存服务设置：", error.message)
    })
    return writes
  }

  function getPublic() {
    return sanitizeSettingsForUI(state, {
      codexApiKey: Boolean(process.env.OPENAI_API_KEY),
      comfyCloudApiKey: Boolean(process.env.COMFY_CLOUD_API_KEY),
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
