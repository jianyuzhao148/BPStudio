"use strict"

const DB_NAME = "bpstudio-session-db"
const STORE_NAME = "drafts"
const RECORD_KEY = "tabs.v1"
const RECENT_KEY = "recent-files.v1"
const RUN_CACHE_PREFIX = "run-cache.v1:"
const RUN_CACHE_INDEX = "run-cache-index.v1"
const MAX_RUN_CACHES = 20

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
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly")
      db.close()
      const request = tx.objectStore(STORE_NAME).get(key)
      request.onsuccess = () => resolve(request.result ?? null)
      request.onerror = () => reject(request.error)
    })
  } catch {
    return null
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
    return false
  }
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
        const recent = Array.isArray(request.result) ? request.result : []
        const index = recent.findIndex(({ id }) => id === entry.id)
        if (promote) {
          const next = keepCached && index >= 0 ? recent[index] : entry
          if (index >= 0) recent.splice(index, 1)
          recent.unshift(next)
        } else {
          if (index < 0) return
          recent[index] = entry
        }
        store.put(recent.slice(0, 10), RECENT_KEY)
      }
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error)
    })
  } catch {
    // An unavailable browser cache should not prevent the file from opening or downloading.
  }
}

async function loadRunCache(cacheKey) {
  if (typeof cacheKey !== "string" || !cacheKey.trim()) return null
  return readRecord(RUN_CACHE_PREFIX + cacheKey)
}

async function saveRunCache(cacheKey, payload) {
  if (typeof cacheKey !== "string" || !cacheKey.trim() || !payload || typeof payload !== "object") return false
  try {
    const db = await openDb()
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite")
      db.close()
      const store = tx.objectStore(STORE_NAME)
      const record = {
        version: 1,
        key: cacheKey,
        updatedAt: Date.now(),
        pins: payload.pins && typeof payload.pins === "object" ? payload.pins : {},
        nodeRuns: Array.isArray(payload.nodeRuns) ? payload.nodeRuns : [],
        replayHistory: Array.isArray(payload.replayHistory) ? payload.replayHistory.slice(-40) : [],
      }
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
    return false
  }
}

module.exports = {
  loadDrafts: () => readRecord(RECORD_KEY), saveDrafts,
  loadRecentFiles: async () => (await readRecord(RECENT_KEY)) ?? [], recordRecentFile,
  loadRunCache, saveRunCache,
}
