"use strict"
const fs = require("node:fs/promises")
const path = require("node:path")
const { randomUUID } = require("node:crypto")

const DEFAULT_THRESHOLD_BYTES = 4096
const DEFAULT_MAX_FILES = 1200
const DEFAULT_MAX_TOTAL_BYTES = 128 * 1024 * 1024
const SPILL_ID_RE = /^[a-z0-9-]{8,64}$/i

function isValidSpillId(id) {
  return typeof id === "string" && SPILL_ID_RE.test(id)
}

function isSpillMarker(value, expectedKind) {
  return Boolean(
    value
    && typeof value === "object"
    && !Array.isArray(value)
    && value.__bpSpill === expectedKind
    && isValidSpillId(value.id)
  )
}

function createReplaySpillStore({
  dir,
  thresholdBytes = DEFAULT_THRESHOLD_BYTES,
  maxFiles = DEFAULT_MAX_FILES,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
} = {}) {
  if (!dir || typeof dir !== "string") {
    throw new Error("createReplaySpillStore 需要提供有效的持久化目录 dir")
  }
  const spillDir = path.resolve(dir)
  const pendingWrites = new Map()
  const inflight = new Set()
  let dirReady = null
  let writeCount = 0
  let pruning = null

  function ensureDir() {
    if (!dirReady) {
      dirReady = fs.mkdir(spillDir, { recursive: true }).catch((err) => {
        dirReady = null
        throw err
      })
    }
    return dirReady
  }

  function filePathFor(id) {
    if (!isValidSpillId(id)) throw new Error("无效的溢出存储键：" + String(id))
    return path.join(spillDir, id + ".json")
  }

  function scheduleWrite(id, serialized) {
    pendingWrites.set(id, serialized)
    const target = filePathFor(id)
    const tmp = target + "." + process.pid + ".tmp"
    const promise = ensureDir()
      .then(async () => {
        await fs.writeFile(tmp, serialized, "utf8")
        try {
          await fs.rename(tmp, target)
        } catch (err) {
          if (err?.code === "EEXIST" || err?.code === "EPERM") {
            await fs.rm(target, { force: true }).catch(() => {})
            await fs.rename(tmp, target)
          } else {
            throw err
          }
        }
      })
      .catch(() => {
        // Keep data out of WebView RAM; best-effort cleanup on disk failure.
        return fs.rm(tmp, { force: true }).catch(() => {})
      })
      .finally(() => {
        if (pendingWrites.get(id) === serialized) pendingWrites.delete(id)
        inflight.delete(promise)
      })
    inflight.add(promise)
    writeCount += 1
    if (writeCount % 64 === 0) void prune()
    return id
  }

  async function readPayload(id) {
    if (!isValidSpillId(id)) return null
    const buffered = pendingWrites.get(id)
    if (typeof buffered === "string") {
      return JSON.parse(buffered)
    }
    try {
      const raw = await fs.readFile(filePathFor(id), "utf8")
      return JSON.parse(raw)
    } catch (err) {
      if (err?.code === "ENOENT") {
        throw new Error("白盒重放缓存已过期或被清理，请重新运行此蓝图")
      }
      throw err
    }
  }

  function spillValue(prefix, value) {
    let serialized
    try {
      serialized = JSON.stringify(value)
    } catch {
      return null
    }
    if (typeof serialized !== "string") return null
    const bytes = Buffer.byteLength(serialized, "utf8")
    if (bytes < thresholdBytes) return null
    const id = prefix + "-" + randomUUID()
    scheduleWrite(id, serialized)
    return { id, bytes }
  }

  function deflateEvent(event) {
    if (!event || typeof event !== "object") return event

    if (event.type === "replay-output" && event.record && typeof event.record === "object") {
      const spilled = spillValue("out", event.record)
      if (!spilled) return event
      return {
        ...event,
        record: {
          __bpSpill: "output",
          id: spilled.id,
          nodeId: event.record.nodeId,
          typeId: event.record.typeId,
          version: event.record.version,
          bytes: spilled.bytes,
        },
      }
    }

    if (event.type === "node" && event.state?.replaySnapshot && typeof event.state.replaySnapshot === "object") {
      const snap = event.state.replaySnapshot
      const heavy = {
        inputs: snap.inputs,
        variables: snap.variables,
        outputValues: snap.outputValues,
      }
      const spilled = spillValue("snap", heavy)
      if (!spilled) return event

      const nextSnap = {
        ...snap,
        __bpSpillSnapshot: spilled.id,
        __bpSpillBytes: spilled.bytes,
      }
      if (snap.inputs !== undefined) nextSnap.inputs = undefined
      if (snap.variables !== undefined) nextSnap.variables = undefined
      if (snap.outputValues && typeof snap.outputValues === "object") {
        const keys = Object.keys(snap.outputValues)
        nextSnap.outputValues = keys.length
          ? { __bpSpill: "values", id: spilled.id, keys }
          : {}
      }
      return {
        ...event,
        state: {
          ...event.state,
          replaySnapshot: nextSnap,
        },
      }
    }

    return event
  }

  async function hydrateOutputRecord(item) {
    if (!isSpillMarker(item, "output")) return item
    return readPayload(item.id)
  }

  async function hydrateSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== "object") return snapshot
    let hydrated = { ...snapshot }

    if (isValidSpillId(hydrated.__bpSpillSnapshot)) {
      const heavy = await readPayload(hydrated.__bpSpillSnapshot)
      if (heavy && typeof heavy === "object") {
        if (heavy.inputs !== undefined) hydrated.inputs = heavy.inputs
        if (heavy.variables !== undefined) hydrated.variables = heavy.variables
        if (heavy.outputValues !== undefined) hydrated.outputValues = heavy.outputValues
      }
      delete hydrated.__bpSpillSnapshot
      delete hydrated.__bpSpillBytes
    }

    if (isSpillMarker(hydrated.outputValues, "values")) {
      const heavy = await readPayload(hydrated.outputValues.id)
      hydrated.outputValues = heavy?.outputValues ?? {}
    }

    if (hydrated.continuation && Array.isArray(hydrated.continuation.outputs)) {
      const resolvedOutputs = await Promise.all(
        hydrated.continuation.outputs.map((entry) => hydrateOutputRecord(entry))
      )
      hydrated.continuation = {
        ...hydrated.continuation,
        outputs: resolvedOutputs,
      }
    }

    return hydrated
  }

  async function hydrateNodeRun(nodeRun) {
    if (!nodeRun || typeof nodeRun !== "object" || !nodeRun.snapshot) return nodeRun
    const snapshot = await hydrateSnapshot(nodeRun.snapshot)
    return { ...nodeRun, snapshot }
  }

  async function hydratePinnedOutputs(pinnedOutputs) {
    if (!pinnedOutputs || typeof pinnedOutputs !== "object") return pinnedOutputs
    let changed = false
    const next = {}
    for (const [key, entry] of Object.entries(pinnedOutputs)) {
      if (entry && typeof entry === "object" && isSpillMarker(entry.outputs, "values")) {
        const heavy = await readPayload(entry.outputs.id)
        next[key] = { ...entry, outputs: heavy?.outputValues ?? {} }
        changed = true
      } else {
        next[key] = entry
      }
    }
    return changed ? next : pinnedOutputs
  }

  async function prune() {
    if (pruning) return pruning
    pruning = (async () => {
      try {
        await ensureDir()
        const names = await fs.readdir(spillDir)
        const files = []
        let totalBytes = 0
        for (const name of names) {
          if (!name.endsWith(".json")) continue
          const full = path.join(spillDir, name)
          const st = await fs.stat(full).catch(() => null)
          if (!st?.isFile()) continue
          totalBytes += st.size
          files.push({ full, size: st.size, mtimeMs: st.mtimeMs })
        }
        if (files.length <= maxFiles && totalBytes <= maxTotalBytes) return
        files.sort((a, b) => a.mtimeMs - b.mtimeMs)
        let remaining = files.length
        for (const item of files) {
          if (remaining <= maxFiles && totalBytes <= maxTotalBytes) break
          await fs.rm(item.full, { force: true }).catch(() => {})
          remaining -= 1
          totalBytes -= item.size
        }
      } catch {}
    })().finally(() => { pruning = null })
    return pruning
  }

  async function flush() {
    while (inflight.size > 0) {
      await Promise.allSettled([...inflight])
    }
    if (pruning) await pruning
  }

  return {
    dir: spillDir,
    deflateEvent,
    hydrateSnapshot,
    hydrateNodeRun,
    hydratePinnedOutputs,
    prune,
    flush,
  }
}

module.exports = {
  createReplaySpillStore,
  isSpillMarker,
  DEFAULT_THRESHOLD_BYTES,
}
