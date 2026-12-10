"use strict"
const fs = require("node:fs")
const fsPromises = require("node:fs/promises")
const path = require("node:path")

const pathKey = (file) => (process.platform === "win32" ? String(file || "").toLowerCase() : String(file || ""))
const TRANSIENT_FS_CODES = new Set(["EBUSY", "EPERM", "EACCES"])

const sleep = (ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms)
  timer.unref?.()
})

function createBlueprintFileWatcher({
  documents,
  onChange,
  debounceMs = 180,
  retryDelayMs = 120,
  maxRetries = 4,
  pollIntervalMs = 2000,
  isActive = () => true,
} = {}) {
  const dirWatchers = new Map()
  const tabStates = new Map()
  let pollTimer = null
  let disposed = false

  function closeDirWatcher(dirKey) {
    const entry = dirWatchers.get(dirKey)
    if (!entry) return
    dirWatchers.delete(dirKey)
    try { entry.watcher.close() } catch {}
  }

  function clearTabState(tabId) {
    const st = tabStates.get(tabId)
    if (!st) return
    if (st.debounceTimer) {
      clearTimeout(st.debounceTimer)
      st.debounceTimer = null
    }
    st.generation += 1
    st.lastNotifiedKey = null
    st.lastStatKey = null
    st.recheck = false
    st.acceptedRevision = st.revision
  }

  function dropTabState(tabId) {
    const st = tabStates.get(tabId)
    if (!st) return
    if (st.debounceTimer) clearTimeout(st.debounceTimer)
    st.generation += 1
    tabStates.delete(tabId)
  }

  function ensureTabState(tabId, file) {
    const fileKey = pathKey(file)
    const dir = path.dirname(file)
    const dirKey = pathKey(dir)
    const baseKey = pathKey(path.basename(file))
    let st = tabStates.get(tabId)
    if (st && st.fileKey === fileKey) return st
    if (st) {
      if (st.debounceTimer) clearTimeout(st.debounceTimer)
      st.generation += 1
      st.file = file
      st.fileKey = fileKey
      st.dir = dir
      st.dirKey = dirKey
      st.baseKey = baseKey
      st.debounceTimer = null
      st.lastNotifiedKey = null
      st.lastStatKey = null
      st.recheck = false
      st.acceptedRevision = st.revision
      return st
    }
    st = {
      tabId,
      file,
      fileKey,
      dir,
      dirKey,
      baseKey,
      debounceTimer: null,
      checking: false,
      activePromise: null,
      recheck: false,
      lastNotifiedKey: null,
      lastStatKey: null,
      revision: 0,
      acceptedRevision: 0,
      generation: 0,
    }
    tabStates.set(tabId, st)
    return st
  }

  function scheduleCheck(tabId) {
    if (disposed) return
    const st = tabStates.get(tabId)
    if (!st) return
    if (st.debounceTimer) clearTimeout(st.debounceTimer)
    st.debounceTimer = setTimeout(() => {
      st.debounceTimer = null
      void inspectTab(tabId, { statOnly: false, emit: true, initial: false })
    }, debounceMs)
    st.debounceTimer.unref?.()
  }

  function handleFsEvent(dirKey, _eventType, filename) {
    if (disposed) return
    const dirEntry = dirWatchers.get(dirKey)
    if (!dirEntry) return
    if (filename) {
      const targetKey = pathKey(path.basename(String(filename)))
      for (const tabId of dirEntry.tabs) {
        const st = tabStates.get(tabId)
        if (st && st.baseKey === targetKey) scheduleCheck(tabId)
      }
      return
    }
    for (const tabId of dirEntry.tabs) scheduleCheck(tabId)
  }

  function attachDirWatcher(dirKey, dir, tabs) {
    if (disposed || dirWatchers.has(dirKey)) return
    try {
      const watcher = fs.watch(dir, { persistent: false }, (eventType, filename) => {
        handleFsEvent(dirKey, eventType, filename)
      })
      watcher.on("error", () => {
        closeDirWatcher(dirKey)
      })
      dirWatchers.set(dirKey, { dir, watcher, tabs })
    } catch {
      // Directory missing or OS watcher unavailable; focus/poll fallback still covers it.
    }
  }

  function syncPollTimer() {
    if (disposed) return
    const shouldPoll = pollIntervalMs > 0 && tabStates.size > 0
    if (shouldPoll && !pollTimer) {
      pollTimer = setInterval(() => {
        if (!disposed && isActive()) void checkAll({ statOnly: true })
      }, pollIntervalMs)
      pollTimer.unref?.()
    } else if (!shouldPoll && pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }

  function syncWatchers() {
    if (disposed) return
    const activeIds = new Set()
    const desiredDirs = new Map()
    for (const [tabId, entry] of documents.list()) {
      if (!entry?.file) continue
      activeIds.add(tabId)
      const st = ensureTabState(tabId, entry.file)
      let bucket = desiredDirs.get(st.dirKey)
      if (!bucket) {
        bucket = { dir: st.dir, tabs: new Set() }
        desiredDirs.set(st.dirKey, bucket)
      }
      bucket.tabs.add(tabId)
    }
    for (const tabId of [...tabStates.keys()]) {
      if (!activeIds.has(tabId)) dropTabState(tabId)
    }
    for (const dirKey of [...dirWatchers.keys()]) {
      const desired = desiredDirs.get(dirKey)
      if (!desired) closeDirWatcher(dirKey)
      else dirWatchers.get(dirKey).tabs = desired.tabs
    }
    for (const [dirKey, { dir, tabs }] of desiredDirs) {
      if (!dirWatchers.has(dirKey)) attachDirWatcher(dirKey, dir, tabs)
    }
    syncPollTimer()
  }

  async function readWithRetry(tabId, generation, { initial = false } = {}) {
    let lastResult = null
    let lastErrorText = null
    const limit = initial ? 1 : Math.max(0, maxRetries)
    for (let attempt = 0; attempt <= limit; attempt++) {
      if (disposed) return null
      const st = tabStates.get(tabId)
      if (!st || st.generation !== generation) return null
      try {
        const result = await documents.readTabFile(tabId)
        lastResult = result
        if (result.kind === "no-file" || result.kind === "unchanged" || result.kind === "modified") {
          return result
        }
        if (result.kind === "deleted") {
          if (attempt < Math.min(2, limit)) {
            await sleep(retryDelayMs)
            continue
          }
          return result
        }
        if (result.kind === "error") {
          const text = typeof result.text === "string" ? result.text : ""
          const maybeTruncated = !text.trim()
          const changedSinceLast = lastErrorText !== null && text !== lastErrorText
          lastErrorText = text
          if (attempt < Math.min(maybeTruncated ? limit : 2, limit) && (attempt === 0 || maybeTruncated || changedSinceLast)) {
            await sleep(retryDelayMs)
            continue
          }
          return result
        }
        return result
      } catch (error) {
        if (TRANSIENT_FS_CODES.has(error?.code) && attempt < limit) {
          await sleep(retryDelayMs)
          continue
        }
        return {
          kind: "error",
          file: st.file,
          message: error?.message || String(error),
          digest: null,
        }
      }
    }
    return lastResult
  }

  async function runInspect(tabId, { statOnly = false, emit = true, initial = false } = {}) {
    if (disposed) return null
    const st = tabStates.get(tabId)
    if (!st) return null
    const generation = st.generation
    let entry
    try {
      entry = documents.location(tabId)
    } catch {
      return null
    }
    if (!entry?.file || pathKey(entry.file) !== st.fileKey) return null

    if (statOnly) {
      try {
        const stat = await fsPromises.stat(entry.file)
        if (disposed || st.generation !== generation) return null
        const statKey = stat.isFile() ? (stat.mtimeMs + ":" + stat.size) : "deleted"
        if (st.lastStatKey && st.lastStatKey === statKey) return null
      } catch (error) {
        if (disposed || st.generation !== generation) return null
        if (["ENOENT", "ENOTDIR"].includes(error?.code)) {
          if (st.lastStatKey === "deleted" && st.lastNotifiedKey === "deleted") return null
        }
      }
    }

    const result = await readWithRetry(tabId, generation, { initial })
    if (!result || disposed || st.generation !== generation) return null

    let latestEntry
    try {
      latestEntry = documents.location(tabId)
    } catch {
      return null
    }
    if (!latestEntry?.file || pathKey(latestEntry.file) !== st.fileKey) return null

    if (result.mtimeMs != null && result.size != null) {
      st.lastStatKey = result.mtimeMs + ":" + result.size
    } else if (result.kind === "deleted") {
      st.lastStatKey = "deleted"
    }

    let event = null
    if (result.kind === "unchanged") {
      if (st.lastNotifiedKey) {
        st.lastNotifiedKey = null
        st.revision += 1
        event = {
          tabId,
          kind: "reverted",
          file: result.file,
          digest: result.digest,
          revision: st.revision,
          initial,
        }
      }
    } else if (result.kind === "modified") {
      if (latestEntry.digest && latestEntry.digest === result.digest) return null
      const notifyKey = "modified:" + result.digest
      if (st.lastNotifiedKey === notifyKey && !initial) return null
      st.lastNotifiedKey = notifyKey
      st.revision += 1
      event = {
        tabId,
        kind: "modified",
        file: result.file,
        workspace: result.workspace,
        doc: result.doc,
        digest: result.digest,
        mtimeMs: result.mtimeMs,
        hadBaseline: result.hadBaseline,
        revision: st.revision,
        initial,
      }
    } else if (result.kind === "deleted") {
      const notifyKey = "deleted"
      if (st.lastNotifiedKey === notifyKey && !initial) return null
      st.lastNotifiedKey = notifyKey
      st.revision += 1
      event = {
        tabId,
        kind: "deleted",
        file: result.file,
        revision: st.revision,
        initial,
      }
    } else if (result.kind === "error") {
      const notifyKey = "error:" + (result.digest || result.message)
      if (st.lastNotifiedKey === notifyKey && !initial) return null
      st.lastNotifiedKey = notifyKey
      st.revision += 1
      event = {
        tabId,
        kind: "error",
        file: result.file,
        message: result.message,
        revision: st.revision,
        initial,
      }
    }

    if (event && emit) {
      try { onChange?.(event) } catch {}
    }
    return event
  }

  async function inspectTab(tabId, options = {}) {
    if (disposed) return null
    const st = tabStates.get(tabId)
    if (!st) return null
    if (st.checking) {
      if (options.emit !== false) st.recheck = true
      try { await st.activePromise } catch {}
      if (options.emit === false) {
        return inspectTab(tabId, options)
      }
      return null
    }
    st.checking = true
    let result = null
    const task = (async () => {
      try {
        result = await runInspect(tabId, options)
      } finally {
        st.checking = false
        st.activePromise = null
      }
    })()
    st.activePromise = task
    await task
    if (!disposed && st.recheck && tabStates.get(tabId) === st) {
      st.recheck = false
      void inspectTab(tabId, { statOnly: false, emit: true, initial: false })
    }
    return result
  }

  async function checkAll({ statOnly = false } = {}) {
    if (disposed) return []
    syncWatchers()
    const ids = [...tabStates.keys()]
    const events = await Promise.all(ids.map((id) => inspectTab(id, { statOnly, emit: true, initial: false })))
    return events.filter(Boolean)
  }

  async function syncTabFiles(tabIds) {
    if (disposed) return []
    syncWatchers()
    const targets = Array.isArray(tabIds)
      ? tabIds.filter((id) => tabStates.has(id))
      : [...tabStates.keys()]
    const events = await Promise.all(targets.map((id) => inspectTab(id, { statOnly: false, emit: false, initial: true })))
    return events.filter(Boolean)
  }

  async function acknowledge(tabId, diskDigest, revision) {
    if (disposed) return false
    const st = tabStates.get(tabId)
    if (st && Number.isInteger(revision)) {
      if (revision < st.acceptedRevision) return false
      st.acceptedRevision = revision
    }
    const ok = await documents.acceptDigest(tabId, diskDigest)
    if (ok && st && st.lastNotifiedKey === "modified:" + diskDigest) {
      st.lastNotifiedKey = null
    }
    return ok
  }

  function resetNotifications() {
    for (const st of tabStates.values()) {
      st.lastNotifiedKey = null
    }
  }

  const unsubscribeDocs = typeof documents?.subscribe === "function"
    ? documents.subscribe((change) => {
      if (disposed) return
      if (change.kind === "save" || change.kind === "reload") {
        clearTabState(change.tabId)
        syncWatchers()
      } else if (change.kind === "accept-digest") {
        const st = tabStates.get(change.tabId)
        if (st && st.lastNotifiedKey === "modified:" + change.current?.digest) {
          st.lastNotifiedKey = null
        }
      } else if (change.kind === "forget") {
        dropTabState(change.tabId)
        syncWatchers()
      } else if (change.kind === "open" || change.kind === "restore") {
        syncWatchers()
      }
    })
    : () => {}

  function dispose() {
    if (disposed) return
    disposed = true
    unsubscribeDocs()
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    for (const dirKey of [...dirWatchers.keys()]) closeDirWatcher(dirKey)
    for (const tabId of [...tabStates.keys()]) dropTabState(tabId)
  }

  syncWatchers()

  return {
    syncWatchers,
    syncTabFiles,
    checkAll,
    checkTab: (tabId, options) => inspectTab(tabId, options),
    acknowledge,
    clearTabState,
    resetNotifications,
    dispose,
    watchedDirCount: () => dirWatchers.size,
    watchedTabCount: () => tabStates.size,
  }
}

module.exports = { createBlueprintFileWatcher }
