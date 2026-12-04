"use strict"
const fs = require("node:fs/promises")
const path = require("node:path")
const { createHash, randomUUID } = require("node:crypto")

const DEFAULT_MAX_BLUEPRINTS = 20
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024

function keyHash(cacheKey) {
  return createHash("sha256").update(String(cacheKey ?? "")).digest("hex").slice(0, 24)
}

async function atomicWrite(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const temporary = path.join(path.dirname(file), ".runcache-" + randomUUID() + ".tmp")
  let renamed = false
  try {
    await fs.writeFile(temporary, text, { encoding: "utf8", flag: "wx" })
    await fs.rename(temporary, file)
    renamed = true
  } finally {
    if (!renamed) await fs.rm(temporary, { force: true }).catch(() => {})
  }
}

function createRunCacheStore({ dir, maxEntries = DEFAULT_MAX_BLUEPRINTS, maxBytes = DEFAULT_MAX_BYTES }) {
  const indexFile = path.join(dir, "index.json")
  let queue = Promise.resolve()

  async function readIndex() {
    try {
      const parsed = JSON.parse(await fs.readFile(indexFile, "utf8"))
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }

  async function load(cacheKey) {
    if (typeof cacheKey !== "string" || !cacheKey.trim()) return null
    const file = path.join(dir, keyHash(cacheKey) + ".json")
    try {
      const parsed = JSON.parse(await fs.readFile(file, "utf8"))
      return parsed && typeof parsed === "object" ? parsed : null
    } catch {
      return null
    }
  }

  function save(cacheKey, payload) {
    if (typeof cacheKey !== "string" || !cacheKey.trim() || !payload || typeof payload !== "object") {
      return Promise.resolve(false)
    }
    const task = queue.then(async () => {
      const hash = keyHash(cacheKey)
      const record = {
        version: 1,
        key: cacheKey,
        updatedAt: Date.now(),
        pins: payload.pins && typeof payload.pins === "object" ? payload.pins : {},
        nodeRuns: Array.isArray(payload.nodeRuns) ? payload.nodeRuns : [],
        replayHistory: Array.isArray(payload.replayHistory) ? payload.replayHistory.slice(-40) : [],
      }
      let serialized = JSON.stringify(record)
      if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
        record.replayHistory = record.replayHistory.slice(-10)
        serialized = JSON.stringify(record)
      }
      if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
        record.replayHistory = []
        serialized = JSON.stringify(record)
      }
      if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
        return false
      }
      const target = path.join(dir, hash + ".json")
      await atomicWrite(target, serialized)
      const current = await readIndex()
      const next = [{ hash, key: cacheKey, updatedAt: record.updatedAt }, ...current.filter((item) => item?.hash !== hash)]
      const kept = next.slice(0, maxEntries)
      const evicted = next.slice(maxEntries)
      await atomicWrite(indexFile, JSON.stringify(kept, null, 2))
      for (const item of evicted) {
        if (item?.hash) await fs.rm(path.join(dir, item.hash + ".json"), { force: true }).catch(() => {})
      }
      return true
    }).catch((error) => {
      console.warn("无法保存运行缓存：", error.message)
      return false
    })
    queue = task.then(() => undefined, () => undefined)
    return task
  }

  return { load, save }
}

module.exports = { createRunCacheStore, keyHash }
