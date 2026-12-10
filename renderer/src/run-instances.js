"use strict"
import { $, escapeHtml } from "./icons.js"

const MAX_RETAINED_INSTANCES = 12
const MAX_ACTIVATIONS = 50
const MAX_HISTORY_SNAPSHOTS = 200
const PULSE_MS = 900

export function recordInstanceNodeEvent(store, tab, target, event) {
  const scopeId = event.subgraphId ?? ""
  const key = store.nodeRunKey(event.nodeId, scopeId)
  let record = target.nodeRuns.get(key)
  const existing = record?.history.find((item) => item.activationId === event.activationId)
  const entry = {
    ...event.state,
    activationId: event.activationId,
    loopPath: event.loopPath ?? [],
    subgraphId: scopeId,
    ...(existing?.traceEvents ? { traceEvents: existing.traceEvents } : {}),
    ...(existing?.traceTruncated ? { traceTruncated: existing.traceTruncated } : {}),
  }
  if (event.state.replaySnapshot) {
    const run = store.runsById.get(event.runId)
    entry.replayMode = run.nodeRun?.mode ?? (run.nodeRun ? "single" : null)
    const continuation = entry.replaySnapshot.continuation
    if (continuation) continuation.outputs = continuation.outputs.map((k) => run.outputs.get(k))
    tab.replayHistory.push({ runId: event.runId, entry })
    if (tab.replayHistory.length > MAX_HISTORY_SNAPSHOTS) tab.replayHistory.shift()
  }
  if (!record) {
    record = { latest: entry, history: [entry], selectedActivation: null }
    target.nodeRuns.set(key, record)
  } else {
    const existingIndex = record.history.findIndex((item) => item.activationId === event.activationId)
    if (existingIndex >= 0) record.history[existingIndex] = entry
    else {
      record.history.push(entry)
      if (record.history.length > MAX_ACTIVATIONS) record.history.shift()
    }
    record.latest = entry
  }
}

export function recordInstanceNodeTraceEvent(store, target, event) {
  const scopeId = event.subgraphId ?? ""
  const key = store.nodeRunKey(event.nodeId, scopeId)
  let record = target.nodeRuns.get(key)
  let targetEntry = record?.history.find((item) => item.activationId === event.activationId)
  if (!targetEntry) {
    targetEntry = {
      phase: "running",
      active: -1,
      complete: 0,
      visit: (record?.history.length ?? 0) + 1,
      steps: [],
      activationId: event.activationId,
      loopPath: event.loopPath ?? [],
      subgraphId: scopeId,
      traceEvents: [],
    }
    if (!record) {
      record = { latest: targetEntry, history: [targetEntry], selectedActivation: null }
      target.nodeRuns.set(key, record)
    } else {
      record.history.push(targetEntry)
      if (record.history.length > MAX_ACTIVATIONS) record.history.shift()
      record.latest = targetEntry
    }
  }
  if (!Array.isArray(targetEntry.traceEvents)) targetEntry.traceEvents = []
  const existingIdx = event.entry?.id
    ? targetEntry.traceEvents.findIndex((item) => item.id === event.entry.id)
    : -1
  if (existingIdx >= 0) {
    targetEntry.traceEvents[existingIdx] = { ...targetEntry.traceEvents[existingIdx], ...event.entry }
    return
  }
  if (targetEntry.traceEvents.length >= 200) {
    targetEntry.traceTruncated = (targetEntry.traceTruncated ?? 0) + 1
    return
  }
  targetEntry.traceEvents.push(event.entry)
}

export function recordInstanceEdgeEvent(store, target, event) {
  const scopeId = event.subgraphId ?? ""
  const key = store.edgeFlowKey(event.from, event.to, scopeId)
  const previous = target.edgeFlows.get(key)
  target.edgeFlows.set(key, {
    kind: event.kind,
    count: (previous?.count ?? 0) + 1,
    preview: event.preview ?? previous?.preview,
    activeUntil: Date.now() + PULSE_MS,
    loopPath: event.loopPath ?? [],
  })
}

export function ensureTabRunState(tab) {
  if (!tab) return null
  if (!(tab.runInstances instanceof Map)) tab.runInstances = new Map()
  if (!Array.isArray(tab.runOrder)) tab.runOrder = []
  if (!Number.isInteger(tab.runSeq)) tab.runSeq = 0
  if (tab.viewingRunId === undefined) tab.viewingRunId = null
  return tab.runInstances
}

export function getViewingRun(tab) {
  if (!tab?.viewingRunId) return null
  return tab.runInstances?.get(tab.viewingRunId) ?? null
}

export function registerTabRun(store, runEntry) {
  if (!store || !runEntry?.tab || !runEntry.id) return
  let set = store.runsByTab.get(runEntry.tab.id)
  if (!set) {
    set = new Set()
    store.runsByTab.set(runEntry.tab.id, set)
  }
  set.add(runEntry.id)
  store.runsById.set(runEntry.id, runEntry)
}

export function unregisterTabRun(store, runEntry) {
  if (!store || !runEntry?.tab || !runEntry.id) return
  const set = store.runsByTab.get(runEntry.tab.id)
  if (set) {
    set.delete(runEntry.id)
    if (!set.size) store.runsByTab.delete(runEntry.tab.id)
  }
  if (store.runsById.get(runEntry.id) === runEntry) store.runsById.delete(runEntry.id)
}

export function pruneRetainedInstances(store, tab) {
  ensureTabRunState(tab)
  const finishedIds = tab.runOrder.filter((id) => {
    if (id === tab.viewingRunId || store.runsById.has(id)) return false
    const inst = tab.runInstances.get(id)
    return inst && inst.phase !== "running" && inst.phase !== "paused"
  })
  const overflow = finishedIds.length - MAX_RETAINED_INSTANCES
  if (overflow <= 0) return
  const toRemove = new Set(finishedIds.slice(0, overflow))
  for (const id of toRemove) tab.runInstances.delete(id)
  tab.runOrder = tab.runOrder.filter((id) => !toRemove.has(id))
}

export function createRunInstance(store, tab, runId, options = {}) {
  ensureTabRunState(tab)
  const seq = ++tab.runSeq
  const modeLabel = options.modeLabel || "运行"
  const nodeLabel = options.nodeLabel || ""
  const summary = String(options.summary || nodeLabel || modeLabel || "运行").trim()
  const statusLabel = options.statusLabel || (tab.graph?.demo ? "演示运行中" : "运行中")
  const inst = {
    id: runId,
    seq,
    tab,
    nodeRun: options.nodeRun ?? null,
    modeLabel,
    nodeLabel,
    summary,
    triggerKind: options.triggerKind || "",
    phase: "running",
    startedAt: Date.now(),
    startedPerf: performance.now(),
    finishedAt: null,
    outputs: new Map(),
    nodeRuns: options.nodeRuns ?? new Map(),
    edgeFlows: new Map(),
    childRuns: new Map(),
    childRunOrder: [],
    childRunStack: [],
    activePause: null,
    logHtml: "",
    status: [statusLabel, "active"],
  }
  tab.runInstances.set(runId, inst)
  if (!tab.runOrder.includes(runId)) tab.runOrder.push(runId)
  pruneRetainedInstances(store, tab)
  return inst
}

export function shouldAutoFocusNewRun(store, tab) {
  const current = getViewingRun(tab)
  if (!current) return true
  if (store.runsById.has(current.id)) return false
  return current.phase !== "running" && current.phase !== "paused"
}

export function syncViewingLogFromDom(store, tab) {
  if (!tab || tab !== store.activeTab) return
  const logEl = $("log")
  if (!logEl) return
  const html = logEl.innerHTML
  tab.logHtml = html
  const current = getViewingRun(tab)
  if (current) current.logHtml = html
}

export function projectRunToTab(store, tab, inst) {
  if (!tab || !inst) return false
  ensureTabRunState(tab)
  if (tab === store.activeTab && tab.viewingRunId && tab.viewingRunId !== inst.id) {
    syncViewingLogFromDom(store, tab)
  }
  tab.viewingRunId = inst.id
  tab.nodeRuns = inst.nodeRuns
  tab.edgeFlows = inst.edgeFlows
  tab.childRuns = inst.childRuns
  tab.childRunOrder = inst.childRunOrder
  tab.childRunStack = inst.childRunStack
  tab.activePause = inst.activePause
  tab.logHtml = inst.logHtml
  tab.status = [...inst.status]
  if (tab === store.activeTab) {
    store.nodeRuns = tab.nodeRuns
    store.edgeFlows = tab.edgeFlows
    store.childRunStack = [...tab.childRunStack]
    store.activePause = tab.activePause
    store.syncScope()
    const logEl = $("log")
    if (logEl) {
      logEl.innerHTML = tab.logHtml
      logEl.scrollTop = logEl.scrollHeight
    }
    store.paintStatus(...tab.status)
  }
  return true
}

export function appendInstanceLog(store, tab, inst, message, level = "info") {
  const labels = { info: "信息", good: "完成", warn: "警告", error: "错误" }
  const timestamp = new Intl.DateTimeFormat("zh-CN", { timeStyle: "medium", hour12: false }).format(new Date())
  const row = '<div class="log-row ' + (Object.hasOwn(labels, level) ? level : "info") + '"><span class="log-time">' + timestamp
    + '</span><span class="log-level">' + (labels[level] ?? labels.info) + '</span><span>' + escapeHtml(message) + '</span></div>'
  if (inst) inst.logHtml += row
  const isViewing = Boolean(tab && inst && tab.viewingRunId === inst.id)
  if (!isViewing) return
  tab.logHtml = inst.logHtml
  if (tab === store.activeTab) {
    const logEl = $("log")
    if (logEl) {
      logEl.insertAdjacentHTML("beforeend", row)
      logEl.scrollTop = logEl.scrollHeight
    }
  }
}

export function updateInstanceStatus(store, tab, inst, label, mode = "") {
  if (!inst) return
  inst.status = [label, mode]
  if (tab && tab.viewingRunId === inst.id) {
    tab.status = [label, mode]
    if (tab === store.activeTab) store.paintStatus(label, mode)
  }
}

export function clearFinishedInstances(store, tab) {
  if (!tab) return false
  ensureTabRunState(tab)
  const activeRuns = store.activeRunsForTab(tab.id)
  let removed = 0
  for (const id of [...tab.runOrder]) {
    if (store.runsById.has(id)) continue
    if (id === tab.viewingRunId && activeRuns.length === 0) continue
    const inst = tab.runInstances.get(id)
    if (!inst || inst.phase === "running" || inst.phase === "paused") continue
    tab.runInstances.delete(id)
    removed++
  }
  tab.runOrder = tab.runOrder.filter((id) => tab.runInstances.has(id))
  if (tab.viewingRunId && !tab.runInstances.has(tab.viewingRunId)) {
    const fallback = activeRuns[0] ?? tab.runInstances.get(tab.runOrder[tab.runOrder.length - 1])
    if (fallback) projectRunToTab(store, tab, fallback)
    else tab.viewingRunId = null
  }
  return removed > 0
}

export function renderRunInstanceBar(store) {
  const bar = $("run-instance-bar")
  if (!bar) return
  const tab = store.activeTab
  if (!tab || !tab.runOrder?.length) {
    bar.hidden = true
    bar.innerHTML = ""
    return
  }
  const activeRuns = store.activeRunsForTab(tab.id)
  const items = tab.runOrder.map((id) => tab.runInstances.get(id)).filter(Boolean)
  const hasMultiple = items.length > 1
  const hasBackgroundActive = activeRuns.some((r) => r.id !== tab.viewingRunId)
  if (!hasMultiple && !hasBackgroundActive) {
    bar.hidden = true
    bar.innerHTML = ""
    return
  }

  const phaseText = (inst) => {
    if (inst.phase === "paused") return "等待核查"
    if (inst.phase === "running") return "运行中"
    if (inst.phase === "completed") return "已完成"
    if (inst.phase === "failed") return "失败"
    return "已停止"
  }

  const pillsHtml = items.map((inst) => {
    const active = inst.id === tab.viewingRunId
    const isLive = store.runsById.has(inst.id)
    const phaseCls = "phase-" + escapeHtml(inst.phase)
    const shortLabel = inst.summary.length > 22 ? inst.summary.slice(0, 21) + "…" : inst.summary
    const tip = "#" + inst.seq + " · " + inst.summary + "（" + phaseText(inst) + "）"
    return '<div class="run-pill-wrap ' + phaseCls + (active ? " active" : "") + '">'
      + '<button type="button" class="run-pill" data-select-run="' + escapeHtml(inst.id) + '" title="' + escapeHtml(tip) + '"'
      + ' aria-pressed="' + String(active) + '">'
      + '<i class="run-pill-dot"></i>'
      + '<span class="run-pill-seq">#' + inst.seq + '</span>'
      + '<span class="run-pill-label">' + escapeHtml(shortLabel) + '</span>'
      + (inst.phase === "paused" ? '<span class="run-pill-tag">待核查</span>' : "")
      + '</button>'
      + (isLive
        ? '<button type="button" class="run-pill-stop" data-stop-run="' + escapeHtml(inst.id) + '" aria-label="停止实例 #' + inst.seq + '" title="停止实例 #' + inst.seq + '">×</button>'
        : "")
      + '</div>'
  }).join("")

  const finishedCount = items.filter((inst) => !store.runsById.has(inst.id)).length
  const actionsHtml = '<div class="run-instance-actions">'
    + (activeRuns.length > 0 ? '<span class="run-instance-summary">' + activeRuns.length + ' 并发运行中</span>' : "")
    + (activeRuns.length > 1
      ? '<button type="button" class="button secondary small" data-stop-all-runs="true">全部停止</button>'
      : "")
    + (finishedCount > 0 && (activeRuns.length > 0 || finishedCount > 1)
      ? '<button type="button" class="button secondary small" data-clear-finished-runs="true">清理已完成</button>'
      : "")
    + '</div>'

  bar.innerHTML = '<div class="run-instance-pills" role="tablist" aria-label="运行实例列表">' + pillsHtml + '</div>' + actionsHtml
  bar.hidden = false
}
