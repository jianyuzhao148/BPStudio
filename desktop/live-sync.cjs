"use strict"
const http = require("node:http")
const { summarizeBlueprintPreview } = require("../sdk/preview.cjs")
const { DEFAULT_LIVE_SYNC_PORT } = require("../sdk/live-tasks.cjs")
const { createLiveTaskStore, createLiveTasksHttpHandler } = require("../host/live-tasks.cjs")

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

function createDesktopLiveSync({
  dir,
  syncPort = Number(process.env.BP_STUDIO_SYNC_PORT || DEFAULT_LIVE_SYNC_PORT),
  onExternalTasks,
  onRemoteStopRun,
  onRemoteStopWatch,
} = {}) {
  const runMeta = new Map()
  const watchMeta = new Map()
  let lastExternalSig = ""
  let cachedExternal = []
  let pollTimer = null
  let server = null
  let disposed = false

  const store = createLiveTaskStore({
    ...(dir ? { dir } : {}),
    source: "desktop",
    onStopRequested: async (entry) => {
      if (entry.kind === "running" && entry.runId) {
        await onRemoteStopRun?.(entry.runId)
      } else if ((entry.kind === "watching" || entry.kind === "scheduled") && entry.tabId) {
        await onRemoteStopWatch?.(entry.tabId)
      }
    },
  })

  async function refreshExternal() {
    if (disposed) return cachedExternal
    const list = await store.list({ excludeOriginId: store.originId }).catch(() => cachedExternal)
    cachedExternal = list
    const sig = list.map((item) => [
      item.id,
      item.kind,
      item.phase,
      item.statusText,
      item.metaRight,
      item.progress ?? "",
      (item.activeNodeIds ?? []).join(","),
    ].join("|")).join(";")
    if (sig !== lastExternalSig) {
      lastExternalSig = sig
      onExternalTasks?.(list)
    }
    return list
  }

  function start() {
    if (disposed) return
    if (!pollTimer) {
      pollTimer = setInterval(() => { void refreshExternal() }, 1200)
      pollTimer.unref?.()
    }
    void refreshExternal()

    if (!server && Number.isInteger(syncPort) && syncPort > 0) {
      const handler = createLiveTasksHttpHandler(store, { allowLocalhostCors: true })
      const candidate = http.createServer((req, res) => {
        void handler(req, res).then((handled) => {
          if (!handled) res.writeHead(404).end()
        }).catch(() => {
          if (!res.headersSent) res.writeHead(500).end()
        })
      })
      candidate.on("error", () => {
        if (server === candidate) server = null
      })
      candidate.listen(syncPort, "127.0.0.1")
      candidate.unref?.()
      server = candidate
    }
  }

  function publishRunStart({ runId, tabId, doc, registry, file = "", workspace = "", summary = "" }) {
    if (disposed || !runId) return
    const preview = summarizeBlueprintPreview(doc, registry)
    const runnableTotal = Math.max(1, (doc?.nodes ?? []).filter((n) => !registry?.nodes?.get(n.typeId)?.entry).length)
    const meta = {
      id: "run:" + runId,
      runId,
      tabId: tabId || "",
      name: doc?.name || (file ? file.split(/[\\/]/).pop().replace(/\.bp\.js$/i, "") : "未命名蓝图"),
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
    void store.upsert({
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
    void store.upsert({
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

  function publishRunEvent(runId, message) {
    const meta = runMeta.get(runId)
    if (!meta || !message || message.callId) return
    if (message.type === "node" && !message.subgraphId) {
      const node = (meta.doc?.nodes ?? []).find((n) => n.id === message.nodeId)
      const spec = node ? meta.registry?.nodes?.get(node.typeId) : null
      const label = node?.name || spec?.label || message.nodeId
      const phase = message.state?.phase
      if (phase === "completed") {
        meta.completedSet.add(message.nodeId)
        meta.activeMap.delete(message.nodeId)
      } else if (phase === "running" || phase === "paused") {
        const stepLabel = message.state?.steps?.[message.state.active]?.label || ""
        meta.activeMap.set(message.nodeId, label + (stepLabel ? " · " + stepLabel : ""))
      } else if (phase === "failed") {
        meta.activeMap.delete(message.nodeId)
      }
      const firstActive = meta.activeMap.values().next().value
      if (meta.phase !== "paused") {
        meta.statusText = firstActive ? ("执行中 · " + firstActive) : (meta.summary ? ("执行中 · " + meta.summary) : "正在执行…")
      }
      const ratio = (meta.completedSet.size + (meta.activeMap.size ? 0.35 : 0)) / meta.runnableTotal
      meta.progress = Math.max(8, Math.min(96, Math.round(ratio * 100)))
      pushRunUpdate(meta, phase === "completed" || phase === "failed")
    } else if (message.type === "paused") {
      meta.phase = "paused"
      meta.statusText = (message.reason === "question" ? "等待回复提问 · " : "等待人工核查 · ") + (message.title || "")
      pushRunUpdate(meta, true)
    } else if (message.type === "resumed") {
      meta.phase = "running"
      const firstActive = meta.activeMap.values().next().value
      meta.statusText = firstActive ? ("执行中 · " + firstActive) : "正在执行…"
      pushRunUpdate(meta, true)
    }
  }

  function publishRunEnd(runId) {
    const meta = runMeta.get(runId)
    runMeta.delete(runId)
    void store.remove(meta ? meta.id : ("run:" + runId))
  }

  function publishWatchStart({ tabId, doc, registry, file = "", workspace = "" }) {
    if (!tabId) return
    watchMeta.set(tabId, {
      tabId,
      name: doc?.name || (file ? file.split(/[\\/]/).pop().replace(/\.bp\.js$/i, "") : "未命名蓝图"),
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
    const eventTriggers = triggers.filter((t) => t.kind !== "schedule" && t.state !== "idle")
    const schedTriggers = triggers.filter((t) => t.kind === "schedule" && t.state !== "idle")
    if (eventTriggers.length) {
      const primary = eventTriggers[0]
      void store.upsert({
        id: "watch:" + tabId,
        kind: "watching",
        tabId,
        name: meta.name,
        file: meta.file,
        workspace: meta.workspace,
        statusText: primary.detail || (primary.label + " · 监听中"),
        metaRight: formatTriggerMeta(eventTriggers, "监听待命", " 个监听器", "累计触发"),
        phase: "watching",
        nodeCount: meta.preview.nodeCount,
        locked: meta.locked,
        startedAt: meta.startedAt,
        preview: meta.preview,
        activeNodeIds: eventTriggers.map((t) => t.nodeId),
      })
    } else {
      void store.remove("watch:" + tabId)
    }
    if (schedTriggers.length) {
      const primary = schedTriggers[0]
      void store.upsert({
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
      void store.remove("sched:" + tabId)
    }
  }

  function publishWatchStopped(tabId) {
    watchMeta.delete(tabId)
    void store.remove("watch:" + tabId)
    void store.remove("sched:" + tabId)
  }

  async function dispose() {
    disposed = true
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    if (server) {
      try { server.close() } catch {}
      server = null
    }
    runMeta.clear()
    watchMeta.clear()
    await store.dispose()
  }

  return {
    start,
    refreshExternal,
    listExternalTasks: () => refreshExternal(),
    requestStopExternal: (taskId) => store.requestStop(taskId),
    publishRunStart,
    publishRunEvent,
    publishRunEnd,
    publishWatchStart,
    publishWatchStatus,
    publishWatchStopped,
    dispose,
  }
}

module.exports = { createDesktopLiveSync }
