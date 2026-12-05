"use strict"

const DB_NAME = "bpstudio-session-db"
const STORE_NAME = "drafts"
const RECORD_KEY = "tabs.v1"
const RECENT_KEY = "recent-files.v1"
const RUN_CACHE_PREFIX = "run-cache.v1:"
const RUN_CACHE_INDEX = "run-cache-index.v1"
const FALLBACK_PREFIX = "bpstudio-fallback:"
const MAX_RUN_CACHES = 20
const MAX_RUN_CACHE_BYTES = 8 * 1024 * 1024

function byteSizeUtf8(text) {
  if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(text).length
  return text.length * 2
}

function readFallback(key) {
  try {
    if (typeof localStorage === "undefined") return null
    const raw = localStorage.getItem(FALLBACK_PREFIX + key)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

function writeFallback(key, value) {
  try {
    if (typeof localStorage === "undefined") return false
    if (value === null || value === undefined) localStorage.removeItem(FALLBACK_PREFIX + key)
    else localStorage.setItem(FALLBACK_PREFIX + key, JSON.stringify(value))
    return true
  } catch {
    return false
  }
}

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"))
      return
    }
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME)
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function readRecord(key) {
  try {
    const db = await openDb()
    const result = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly")
      db.close()
      const request = tx.objectStore(STORE_NAME).get(key)
      request.onsuccess = () => resolve(request.result ?? null)
      request.onerror = () => reject(request.error)
    })
    return result !== null ? result : readFallback(key)
  } catch {
    return readFallback(key)
  }
}

async function saveDrafts(payload) {
  try {
    const db = await openDb()
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite")
      db.close()
      tx.objectStore(STORE_NAME).put(payload, RECORD_KEY)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
    return true
  } catch {
    return writeFallback(RECORD_KEY, payload)
  }
}

function updateRecentArray(recent, entry, promote, keepCached) {
  const list = Array.isArray(recent) ? [...recent] : []
  const index = list.findIndex(({ id }) => id === entry.id)
  if (promote) {
    const next = keepCached && index >= 0 ? { ...list[index], updatedAt: Date.now() } : { ...entry, updatedAt: Date.now() }
    if (index >= 0) list.splice(index, 1)
    list.unshift(next)
  } else {
    if (index < 0) return null
    list[index] = { ...entry, updatedAt: Date.now() }
  }
  return list.slice(0, 10)
}

async function recordRecentFile(entry, { promote = true, keepCached = false } = {}) {
  try {
    const db = await openDb()
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite")
      db.close()
      const store = tx.objectStore(STORE_NAME)
      const request = store.get(RECENT_KEY)
      request.onsuccess = () => {
        const next = updateRecentArray(request.result, entry, promote, keepCached)
        if (next) store.put(next, RECENT_KEY)
      }
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error)
    })
  } catch {
    const next = updateRecentArray(readFallback(RECENT_KEY), entry, promote, keepCached)
    if (next) writeFallback(RECENT_KEY, next)
  }
}

async function loadRunCache(cacheKey) {
  if (typeof cacheKey !== "string" || !cacheKey.trim()) return null
  return readRecord(RUN_CACHE_PREFIX + cacheKey)
}

function trimRunCacheRecord(cacheKey, payload, maxBytes = MAX_RUN_CACHE_BYTES) {
  const record = {
    version: 1,
    key: cacheKey,
    updatedAt: Date.now(),
    pins: payload.pins && typeof payload.pins === "object" ? payload.pins : {},
    nodeRuns: Array.isArray(payload.nodeRuns) ? payload.nodeRuns : [],
    replayHistory: Array.isArray(payload.replayHistory) ? payload.replayHistory.slice(-40) : [],
  }
  let serialized = JSON.stringify(record)
  if (byteSizeUtf8(serialized) > maxBytes) {
    record.replayHistory = record.replayHistory.slice(-10)
    serialized = JSON.stringify(record)
  }
  if (byteSizeUtf8(serialized) > maxBytes) {
    record.replayHistory = []
    serialized = JSON.stringify(record)
  }
  return byteSizeUtf8(serialized) <= maxBytes ? record : null
}

async function saveRunCache(cacheKey, payload) {
  if (typeof cacheKey !== "string" || !cacheKey.trim() || !payload || typeof payload !== "object") return false
  const record = trimRunCacheRecord(cacheKey, payload)
  if (!record) return false
  try {
    const db = await openDb()
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite")
      db.close()
      const store = tx.objectStore(STORE_NAME)
      store.put(record, RUN_CACHE_PREFIX + cacheKey)
      const req = store.get(RUN_CACHE_INDEX)
      req.onsuccess = () => {
        const list = Array.isArray(req.result) ? req.result : []
        const next = [cacheKey, ...list.filter((k) => k !== cacheKey)]
        const kept = next.slice(0, MAX_RUN_CACHES)
        const evicted = next.slice(MAX_RUN_CACHES)
        store.put(kept, RUN_CACHE_INDEX)
        for (const oldKey of evicted) store.delete(RUN_CACHE_PREFIX + oldKey)
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
    return true
  } catch {
    if (!writeFallback(RUN_CACHE_PREFIX + cacheKey, record)) return false
    const list = Array.isArray(readFallback(RUN_CACHE_INDEX)) ? readFallback(RUN_CACHE_INDEX) : []
    const next = [cacheKey, ...list.filter((k) => k !== cacheKey)]
    writeFallback(RUN_CACHE_INDEX, next.slice(0, MAX_RUN_CACHES))
    for (const oldKey of next.slice(MAX_RUN_CACHES)) writeFallback(RUN_CACHE_PREFIX + oldKey, null)
    return true
  }
}

module.exports = {
  loadDrafts: () => readRecord(RECORD_KEY), saveDrafts,
  loadRecentFiles: async () => (await readRecord(RECENT_KEY)) ?? [], recordRecentFile,
  loadRunCache, saveRunCache,
}
