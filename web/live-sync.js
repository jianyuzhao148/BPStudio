"use strict"
const { summarizeBlueprintPreview } = require("../sdk/preview.cjs")
const {
  DEFAULT_LIVE_SYNC_PORT,
  LIVE_TASK_HEARTBEAT_MS,
  LIVE_TASK_STALE_MS,
  sanitizeLiveTask,
} = require("../sdk/live-tasks.cjs")

function formatTriggerMeta(list, defaultIdle, pluralLabel, verb) {
  const fires = list.reduce((sum, t) => sum + (t.fireCount || 0), 0)
  const active = list.reduce((sum, t) => sum + (t.activeCount || 0), 0)
  const pending = list.reduce((sum, t) => sum + (t.pendingCount || 0), 0)
  if (active > 0 || pending > 0) {
    const cap = list.length === 1 && list[0].maxConcurrency > 1 ? ("/" + list[0].maxConcurrency) : ""
    return "并发 " + active + cap + (pending > 0 ? " · 排队 " + pending : "")
  }
  return fires > 0 ? (verb + " " + fires + " 次") : (list.length > 1 ? list.length + pluralLabel : defaultIdle)
}

function createWebLiveSync({
  onExternalTasks,
  onRemoteStopRun,
  onRemoteStopWatch,
} = {}) {
  const originId = crypto.randomUUID()
  const ownedTasks = new Map()
  const runMeta = new Map()
  const watchMeta = new Map()
  const bcPeers = new Map()
  let serverTasks = []
  let activeEndpoint = null
  let lastMergedSig = ""
  let pollInFlight = false
  let lastHeartbeatAt = 0

  const endpoints = []
  if (typeof location !== "undefined" && /^https?:$/i.test(location.protocol)) {
    endpoints.push(location.origin + "/api/live-tasks")
  }
  const desktopLoopback = "http://127.0.0.1:" + DEFAULT_LIVE_SYNC_PORT + "/api/live-tasks"
  if (!endpoints.includes(desktopLoopback)) endpoints.push(desktopLoopback)

  const channel = typeof BroadcastChannel === "function"
    ? new BroadcastChannel("bp-studio-live-tasks-v1")
    : null

  function emitMerged() {
    const now = Date.now()
    const merged = new Map()
    for (const item of serverTasks) {
      if (item && item.originId !== originId) merged.set(item.id, item)
    }
    for (const [id, item] of [...bcPeers.entries()]) {
      if (now - (item.heartbeatAt || 0) > LIVE_TASK_STALE_MS) {
        bcPeers.delete(id)
        continue
      }
      if (!merged.has(id) && item.originId !== originId) merged.set(id, item)
    }
    const list = [...merged.values()].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
    const sig = list.map((item) => [
      item.id,
      item.kind,
      item.phase,
      item.statusText,
      item.metaRight,
      item.progress ?? "",
      (item.activeNodeIds ?? []).join(","),
    ].join("|")).join(";")
    if (sig !== lastMergedSig) {
      lastMergedSig = sig
      onExternalTasks?.(list)
    }
    return list
  }

  function handleRemoteStopId(taskId) {
    const owned = ownedTasks.get(taskId)
    if (!owned) return
    if (owned.kind === "running" && owned.runId) {
      void onRemoteStopRun?.(owned.runId)
    } else if ((owned.kind === "watching" || owned.kind === "scheduled") && owned.tabId) {
      void onRemoteStopWatch?.(owned.tabId)
    }
  }

  if (channel) {
    channel.onmessage = ({ data }) => {
      if (!data || data.originId === originId) return
      if (data.type === "upsert" && data.task) {
        const entry = sanitizeLiveTask(data.task)
        if (entry) {
          bcPeers.set(entry.id, entry)
          emitMerged()
        }
      } else if (data.type === "remove" && Array.isArray(data.ids)) {
        for (const id of data.ids) bcPeers.delete(id)
        emitMerged()
      } else if (data.type === "stop" && data.id) {
        handleRemoteStopId(data.id)
      } else if (data.type === "hello") {
        for (const task of ownedTasks.values()) {
          channel.postMessage({ type: "upsert", originId, task })
        }
      }
    }
    try { channel.postMessage({ type: "hello", originId }) } catch {}
  }

  async function postJson(suffix, payload) {
    const targets = activeEndpoint ? [activeEndpoint] : endpoints
    for (const base of targets) {
      try {
        const res = await fetch(base + suffix, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        })
        if (res.ok) {
          activeEndpoint = base
          return true
        }
      } catch {}
    }
    return false
  }

  async function pollOnce() {
    if (pollInFlight) return emitMerged()
    pollInFlight = true
    try {
      const now = Date.now()
      const targets = activeEndpoint
        ? [activeEndpoint, ...endpoints.filter((e) => e !== activeEndpoint)]
        : endpoints
      const wasConnected = Boolean(activeEndpoint)
      let connected = false
      for (const base of targets) {
        try {
          const res = await fetch(base + "?originId=" + encodeURIComponent(originId), { cache: "no-store" })
          if (!res.ok) continue
          const data = await res.json()
          if (!data?.ok) continue
          activeEndpoint = base
          connected = true
          serverTasks = Array.isArray(data.tasks) ? data.tasks.map((t) => sanitizeLiveTask(t, now)).filter(Boolean) : []
          for (const stopId of data.stopIds ?? []) handleRemoteStopId(stopId)
          break
        } catch {}
      }
      if (!connected) {
        activeEndpoint = null
        serverTasks = []
      }
      if (ownedTasks.size && (now - lastHeartbeatAt >= LIVE_TASK_HEARTBEAT_MS || (connected && !wasConnected))) {
        lastHeartbeatAt = now
        const refreshed = []
        for (const [id, task] of ownedTasks.entries()) {
          const next = { ...task, heartbeatAt: now }
          ownedTasks.set(id, next)
          refreshed.push(next)
          try { channel?.postMessage({ type: "upsert", originId, task: next }) } catch {}
        }
        if (connected) void postJson("/upsert", { tasks: refreshed })
      }
      return emitMerged()
    } finally {
      pollInFlight = false
    }
  }

  function upsertOwned(raw) {
    const now = Date.now()
    const entry = sanitizeLiveTask({
      ...raw,
      source: "web",
      originId,
      updatedAt: now,
      heartbeatAt: now,
    }, now)
    if (!entry) return null
    ownedTasks.set(entry.id, entry)
    try { channel?.postMessage({ type: "upsert", originId, task: entry }) } catch {}
    void postJson("/upsert", { task: entry })
    return entry
  }

  function removeOwned(id) {
    ownedTasks.delete(id)
    try { channel?.postMessage({ type: "remove", originId, ids: [id] }) } catch {}
    void postJson("/remove", { ids: [id] })
  }

  function publishRunStart({ runId, tabId, doc, registry, file = "", workspace = "", summary = "" }) {
    if (!runId) return
    const preview = summarizeBlueprintPreview(doc, registry)
    const runnableTotal = Math.max(1, (doc?.nodes ?? []).filter((n) => !registry?.nodes?.get(n.typeId)?.entry).length)
    const meta = {
      id: "run:" + runId,
      runId,
      tabId: tabId || "",
      name: doc?.name || (file ? file.replace(/\.bp\.js$/i, "") : "未命名蓝图"),
      file: file || "",
      workspace: workspace || "",
      summary: summary || "",
      preview,
      nodeCount: preview.nodeCount,
      locked: doc?.locked === true,
      runnableTotal,
      startedAt: Date.now(),
      completedSet: new Set(),
      activeMap: new Map(),
      statusText: summary ? ("执行中 · " + summary) : "正在执行…",
      phase: "running",
      progress: 8,
      lastPushAt: 0,
      doc,
      registry,
    }
    runMeta.set(runId, meta)
    upsertOwned({
      id: meta.id,
      kind: "running",
      runId,
      tabId: meta.tabId,
      name: meta.name,
      file: meta.file,
      workspace: meta.workspace,
      summary: meta.summary,
      statusText: meta.statusText,
      phase: meta.phase,
      progress: meta.progress,
      nodeCount: meta.nodeCount,
      locked: meta.locked,
      startedAt: meta.startedAt,
      preview: meta.preview,
      activeNodeIds: [],
    })
  }

  function pushRunUpdate(meta, force = false) {
    const now = Date.now()
    if (!force && now - meta.lastPushAt < 250) return
    meta.lastPushAt = now
    upsertOwned({
      id: meta.id,
      kind: "running",
      runId: meta.runId,
      tabId: meta.tabId,
      name: meta.name,
      file: meta.file,
      workspace: meta.workspace,
      summary: meta.summary,
      statusText: meta.statusText,
      phase: meta.phase,
      progress: meta.progress,
      nodeCount: meta.nodeCount,
      locked: meta.locked,
      startedAt: meta.startedAt,
      preview: meta.preview,
      activeNodeIds: [...meta.activeMap.keys()],
    })
  }

  function publishRunEvent(runId, event) {
    const meta = runMeta.get(runId)
    if (!meta || !event || event.callId) return
    if (event.type === "node" && !event.subgraphId) {
      const node = (meta.doc?.nodes ?? []).find((n) => n.id === event.nodeId)
      const spec = node ? meta.registry?.nodes?.get(node.typeId) : null
      const label = node?.name || spec?.label || event.nodeId
      const phase = event.state?.phase
      if (phase === "completed") {
        meta.completedSet.add(event.nodeId)
        meta.activeMap.delete(event.nodeId)
      } else if (phase === "running" || phase === "paused") {
        const stepLabel = event.state?.steps?.[event.state.active]?.label || ""
        meta.activeMap.set(event.nodeId, label + (stepLabel ? " · " + stepLabel : ""))
      } else if (phase === "failed") {
        meta.activeMap.delete(event.nodeId)
      }
      const firstActive = meta.activeMap.values().next().value
      if (meta.phase !== "paused") {
        meta.statusText = firstActive ? ("执行中 · " + firstActive) : (meta.summary ? ("执行中 · " + meta.summary) : "正在执行…")
      }
      const ratio = (meta.completedSet.size + (meta.activeMap.size ? 0.35 : 0)) / meta.runnableTotal
      meta.progress = Math.max(8, Math.min(96, Math.round(ratio * 100)))
      pushRunUpdate(meta, phase === "completed" || phase === "failed")
    } else if (event.type === "paused") {
      meta.phase = "paused"
      meta.statusText = (event.reason === "question" ? "等待回复提问 · " : "等待人工核查 · ") + (event.title || "")
      pushRunUpdate(meta, true)
    } else if (event.type === "resumed") {
      meta.phase = "running"
      const firstActive = meta.activeMap.values().next().value
      meta.statusText = firstActive ? ("执行中 · " + firstActive) : "正在执行…"
      pushRunUpdate(meta, true)
    }
  }

  function publishRunEnd(runId) {
    const meta = runMeta.get(runId)
    runMeta.delete(runId)
    removeOwned(meta ? meta.id : ("run:" + runId))
  }

  function publishWatchStart({ tabId, doc, registry, file = "", workspace = "" }) {
    if (!tabId) return
    watchMeta.set(tabId, {
      tabId,
      name: doc?.name || (file ? file.replace(/\.bp\.js$/i, "") : "未命名蓝图"),
      file: file || "",
      workspace: workspace || "",
      locked: doc?.locked === true,
      preview: summarizeBlueprintPreview(doc, registry),
      startedAt: Date.now(),
    })
  }

  function publishWatchStatus(tabId, status) {
    const meta = watchMeta.get(tabId)
    if (!meta) return
    if (!status?.watching) {
      publishWatchStopped(tabId)
      return
    }
    const triggers = status.triggers ?? []
    const schedTriggers = triggers.filter((t) => t.kind === "schedule" && t.state !== "idle")
    if (schedTriggers.length) {
      const primary = schedTriggers[0]
      upsertOwned({
        id: "sched:" + tabId,
        kind: "scheduled",
        tabId,
        name: meta.name,
        file: meta.file,
        workspace: meta.workspace,
        statusText: primary.detail || (primary.label + " · 定时中"),
        metaRight: formatTriggerMeta(schedTriggers, "等待触发", " 个定时任务", "已运行"),
        phase: "watching",
        nodeCount: meta.preview.nodeCount,
        locked: meta.locked,
        startedAt: meta.startedAt,
        preview: meta.preview,
        activeNodeIds: schedTriggers.map((t) => t.nodeId),
      })
    } else {
      removeOwned("sched:" + tabId)
    }
  }

  function publishWatchStopped(tabId) {
    watchMeta.delete(tabId)
    removeOwned("sched:" + tabId)
  }

  async function requestStopExternal(taskId) {
    if (!taskId) return false
    const knownPeer = bcPeers.has(taskId)
    try { channel?.postMessage({ type: "stop", originId, id: taskId }) } catch {}
    const posted = await postJson("/stop", { id: taskId })
    return posted || knownPeer
  }

  function cleanupOnUnload() {
    if (!ownedTasks.size) return
    const ids = [...ownedTasks.keys()]
    ownedTasks.clear()
    try { channel?.postMessage({ type: "remove", originId, ids }) } catch {}
    if (activeEndpoint && typeof navigator?.sendBeacon === "function") {
      try {
        navigator.sendBeacon(
          activeEndpoint + "/remove",
          new Blob([JSON.stringify({ ids })], { type: "application/json" })
        )
      } catch {}
    }
  }

  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", cleanupOnUnload)
    window.addEventListener("beforeunload", cleanupOnUnload)
    setInterval(() => { void pollOnce() }, 1500)
    void pollOnce()
  }

  return {
    originId,
    listExternalTasks: () => pollOnce(),
    requestStopExternal,
    publishRunStart,
    publishRunEvent,
    publishRunEnd,
    publishWatchStart,
    publishWatchStatus,
    publishWatchStopped,
  }
}

module.exports = { createWebLiveSync }
