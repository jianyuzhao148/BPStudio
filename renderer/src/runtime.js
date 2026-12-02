"use strict"
import { $, edgeKey } from "./icons.js"

const MAX_ACTIVATIONS = 50
const PULSE_MS = 900

export function createRuntime(store, canvas, callbacks) {
  let pulseTimer

  function schedulePulseRefresh() {
    clearTimeout(pulseTimer)
    const now = Date.now()
    let nextExpiry = Infinity
    for (const flow of store.edgeFlows.values()) {
      if (flow.activeUntil > now && flow.activeUntil < nextExpiry) nextExpiry = flow.activeUntil
    }
    if (Number.isFinite(nextExpiry)) {
      pulseTimer = setTimeout(() => {
        canvas.drawWires()
        schedulePulseRefresh()
      }, Math.max(40, nextExpiry - now + 20))
    }
  }

  function recordNodeEvent(tab, event) {
    const entry = { ...event.state, activationId: event.activationId, loopPath: event.loopPath ?? [] }
    let record = tab.nodeRuns.get(event.nodeId)
    if (!record) {
      record = { latest: entry, history: [entry], selectedActivation: null }
      tab.nodeRuns.set(event.nodeId, record)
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

  function recordEdgeEvent(tab, event) {
    const key = edgeKey(event.from, event.to)
    const previous = tab.edgeFlows.get(key)
    tab.edgeFlows.set(key, {
      kind: event.kind,
      count: (previous?.count ?? 0) + 1,
      preview: event.preview ?? previous?.preview,
      activeUntil: Date.now() + PULSE_MS,
      loopPath: event.loopPath ?? [],
    })
  }

  function finishRun(phase, message) {
    if (!store.activeRun) return
    const tab = store.activeRun.tab
    const level = phase === "completed" ? "good" : phase === "failed" ? "error" : "info"
    store.status(phase === "completed" ? "执行完成" : phase === "failed" ? "执行出错" : "已停止", level === "info" ? "" : level, tab)
    store.log(message, level, tab)
    store.activeRun = null
    callbacks.updateHeader()
    callbacks.renderTabs()
  }

  store.bridge.onEvent((event) => {
    if (!store.activeRun || event.runId !== store.activeRun.id) return
    const tab = store.activeRun.tab
    if (event.type === "node") {
      const node = tab.graph.nodes.find(({ id }) => id === event.nodeId)
      if (!node) return
      recordNodeEvent(tab, event)
      if (tab === store.activeTab) canvas.refreshNodeProgress(node)
    } else if (event.type === "edge") {
      recordEdgeEvent(tab, event)
      if (tab === store.activeTab) {
        canvas.drawWires()
        schedulePulseRefresh()
      }
    } else if (event.type === "log") {
      store.log(event.message, event.level, tab)
    } else if (event.type === "finished") {
      finishRun(event.phase, event.message)
    }
  })

  $("run").onclick = async () => {
    if (store.activeRun) {
      if (store.activeRun.tab === store.activeTab) await store.bridge.stop(store.activeRun.id)
      return
    }
    store.activeRun = { id: crypto.randomUUID(), tab: store.activeTab }
    store.showConsole(true)
    $("log").textContent = ""
    store.status(store.graph.demo ? "演示运行中" : "运行中", "active")
    store.nodeRuns.clear()
    store.edgeFlows.clear()
    if (!store.getNode(store.selected)) store.selected = store.defaultSelectedNode(store.graph)
    store.selectedVariable = null
    store.inspectorTab = "progress"
    callbacks.render()
    try {
      await store.bridge.run(store.activeRun.tab.id, store.graph, store.activeRun.id)
    } catch (error) {
      if (store.activeRun) finishRun("failed", error.message)
    }
  }

  return { finishRun }
}
