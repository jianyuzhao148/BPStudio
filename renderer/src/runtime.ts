import { $, escapeHtml } from "./icons"
import { createReviewBar } from "./review-bar"
import { handleResearchEvent } from "./researcher-review"
import { autoProgress } from "./auto-evolution"
import {
  recordChildRunStart,
  recordChildRunEnd,
  recordChildNodeEvent,
  recordChildNodeTraceEvent,
  recordChildEdgeEvent,
} from "./child-runs"
import {
  registerTabRun,
  unregisterTabRun,
  pruneRetainedInstances,
  createRunInstance,
  shouldAutoFocusNewRun,
  projectRunToTab,
  appendInstanceLog,
  updateInstanceStatus,
  clearFinishedInstances,
  renderRunInstanceBar,
  recordInstanceNodeEvent,
  recordInstanceNodeTraceEvent,
  recordInstanceEdgeEvent,
} from "./run-instances"
import type {
  ConsoleTab,
  NodeActivation,
  NodeInstance,
  PauseRequest,
  RunInstance,
  RunPhase,
  StudioStore,
  StudioTab,
  TraceEntry,
  WatchState,
} from "./types"

interface RuntimeCanvasApi {
  focusNode: (nodeId: string) => void
  drawWires: () => void
  refreshNodeProgress: (node: NodeInstance) => void
  renderBreadcrumb?: () => void
}

interface RuntimeCallbacks {
  render: () => void
  selectTab: (tab: StudioTab) => void
  updateHeader: () => void
  renderTabs: () => void
  onDashboardChange?: () => void
  onRunFinished?: (tab: StudioTab) => void
  onNavigateSubgraph?: (sgId: string) => void
  onExitSubgraph?: (depth: number) => void
  onNavigateChildRun?: (callId: string, nodeId?: string) => void
  onExitChildRun?: (depth: number) => void
  onNodeUpdate?: (tab: StudioTab, scopeId: string, node: NodeInstance, event: Record<string, unknown>) => void
  onNodeTrace?: (tab: StudioTab, scopeId: string, node: NodeInstance, event: { activationId: string; entry: TraceEntry }) => void
}

export function createRuntime(store: StudioStore, canvas: RuntimeCanvasApi, callbacks: RuntimeCallbacks) {
  let pulseTimer: ReturnType<typeof setTimeout> | undefined
  let diagTimer: ReturnType<typeof setTimeout> | undefined
  const { renderReviewBar } = createReviewBar(store)

  function refreshDiagnostics(): void {
    clearTimeout(diagTimer)
    diagTimer = setTimeout(async () => {
      const tab = store.activeTab
      if (!tab) return
      try {
        const issues = await store.bridge.diagnose?.(tab.graph, tab.id) ?? []
        if (tab !== store.activeTab) return
        const errors = issues.filter((item) => item.severity === "error").length
        const warns = issues.filter((item) => item.severity === "warn").length
        const badge = $("diag-badge")
        if (badge) {
          badge.textContent = String(issues.length)
          badge.className = "diag-badge" + (errors ? " has-error" : warns ? " has-warn" : "")
        }
        const list = $("diagnostics")
        if (list) {
          list.innerHTML = issues.length
            ? issues.map((issue) =>
              '<div class="diag-row" role="button" tabindex="0"'
              + (issue.nodeId ? ' data-focus-node="' + escapeHtml(issue.nodeId) + '"' : "")
              + (issue.subgraphId ? ' data-focus-subgraph="' + escapeHtml(issue.subgraphId) + '"' : "") + '>'
              + '<span class="diag-tag ' + escapeHtml(issue.severity) + '">' + (issue.severity === "error" ? "错误" : "提示") + '</span>'
              + '<span>' + escapeHtml(issue.message) + '</span></div>'
            ).join("")
            : '<p class="empty" style="padding:8px 4px">当前蓝图没有静态编译错误或警告。</p>'
        }
      } catch {}
    }, 220)
  }

  function focusDiagnosticRow(row: HTMLElement): void {
    const sgId = row.dataset.focusSubgraph || ""
    const nodeId = row.dataset.focusNode || ""
    if (sgId) {
      if (store.scopeKey() !== sgId) callbacks.onNavigateSubgraph?.(sgId)
    } else if (store.subgraphStack.length) {
      callbacks.onExitSubgraph?.(0)
    }
    if (nodeId) canvas.focusNode(nodeId)
  }

  $("diagnostics")!.addEventListener("click", (event) => {
    if (String(window.getSelection?.() ?? "").length > 0) return
    const row = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-focus-node], [data-focus-subgraph]")
    if (row) focusDiagnosticRow(row)
  })
  $("diagnostics")!.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return
    const row = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-focus-node], [data-focus-subgraph]")
    if (!row) return
    event.preventDefault()
    focusDiagnosticRow(row)
  })
  for (const btn of document.querySelectorAll<HTMLElement>("[data-console-tab]")) {
    btn.addEventListener("click", () => store.showConsole(true, btn.dataset.consoleTab as ConsoleTab))
  }

  function schedulePulseRefresh(): void {
    clearTimeout(pulseTimer)
    const now = Date.now()
    let nextExpiry = Infinity
    const activeFlows = store.activeChildRun?.edgeFlows ?? store.edgeFlows
    for (const flow of activeFlows.values()) {
      const until = flow.activeUntil ?? 0
      if (until > now && until < nextExpiry) nextExpiry = until
    }
    if (Number.isFinite(nextExpiry)) {
      pulseTimer = setTimeout(() => {
        canvas.drawWires()
        schedulePulseRefresh()
      }, Math.max(40, nextExpiry - now + 20))
    }
  }

  function renderRunHistory(): void {
    const el = $("run-history")
    if (!el) return
    const items = store.runHistory ?? []
    el.innerHTML = items.length
      ? items.map((item) => {
        const startedAt = Number(item.startedAt) || Date.now()
        const phase = String(item.phase ?? "")
        const runId = String(item.runId ?? "")
        const tabId = String(item.tabId ?? "")
        const time = new Intl.DateTimeFormat("zh-CN", { timeStyle: "medium", hour12: false }).format(new Date(startedAt))
        const cls = phase === "completed" ? "good" : phase === "failed" ? "error" : "warn"
        const label = phase === "completed" ? "完成" : phase === "failed" ? "失败" : "停止"
        const tab = store.tabs.find((t) => t.id === tabId)
        const choices = tab?.replayHistory.filter((r) => r.runId === runId && r.entry.replaySnapshot) ?? []
        const picker = choices.length && tab ? '<select aria-label="选择节点执行记录">' + choices.map(({ entry }) => {
          const snap = entry.replaySnapshot!
          const graph = snap.subgraphId ? tab.graph.subgraphs?.find((sg) => sg.id === snap.subgraphId) : tab.graph
          const node = graph?.nodes.find((n) => n.id === snap.nodeId)
          const nodeLabel = node?.name || (node && store.specOf(node)?.label) || snap.nodeId
          const loop = (entry.loopPath ?? []).map((s) => s.index).join("/")
          return '<option data-single="' + Boolean(node && store.canRunNode(node)) + '" data-from="'
            + Boolean(node && snap.continuation) + '" value="' + escapeHtml(entry.activationId) + '">' + escapeHtml(nodeLabel + " · " + snap.nodeId
            + " · 第 " + (entry.visit ?? 1) + " 次" + (loop ? " · 循环 [" + loop + "]" : "")
            + (entry.phase === "failed" ? " · 失败" : "")) + '</option>'
        }).join("") + '</select><button type="button" class="button secondary small" data-replay-run="'
          + escapeHtml(runId) + '">仅运行此节点</button><button type="button" class="button secondary small" data-mode="from" data-replay-run="'
          + escapeHtml(runId) + '">从此节点运行</button>' : ""
        return '<div class="history-row"><span class="log-time">' + escapeHtml(time) + '</span>'
          + '<span class="diag-tag ' + cls + '">' + label + '</span>'
          + '<strong>' + escapeHtml(item.name || "未命名蓝图") + '</strong>'
          + '<span class="muted">' + escapeHtml(item.message || "") + (item.elapsedMs ? " · " + item.elapsedMs + " ms" : "") + '</span>' + picker + '</div>'
      }).join("")
      : '<p class="empty" style="padding:8px 4px">还没有历史运行记录。</p>'
    for (const select of el.querySelectorAll("select")) updateReplayButtons(select)
  }

  function updateReplayButtons(select: HTMLSelectElement): void {
    const option = select.selectedOptions[0]
    for (const button of select.parentElement?.querySelectorAll<HTMLButtonElement>("[data-replay-run]") ?? []) {
      button.disabled = option?.dataset[button.dataset.mode || "single"] !== "true"
    }
  }

  $("run-history")!.addEventListener("change", (event) => {
    const target = event.target as HTMLElement | null
    if (target?.matches("select")) updateReplayButtons(target as HTMLSelectElement)
  })

  $("run-history")!.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-replay-run]")
    if (!button) return
    const item = store.runHistory.find((r) => r.runId === button.dataset.replayRun)
    const tab = store.tabs.find((t) => t.id === item?.tabId)
    const activationId = button.parentElement?.querySelector<HTMLSelectElement>("select")?.value
    const record = tab?.replayHistory.find((r) => r.runId === item?.runId && r.entry.activationId === activationId)
    if (!record || !tab || !record.entry.replaySnapshot) { store.toast("该执行记录已失效"); return }
    if (tab !== store.activeTab) callbacks.selectTab(tab)
    const snap = record.entry.replaySnapshot
    if (snap.subgraphId && !store.getSubgraph(snap.subgraphId)) { store.toast("找不到历史执行所在的子蓝图"); return }
    if (snap.subgraphId && store.scopeKey() !== snap.subgraphId) callbacks.onNavigateSubgraph?.(snap.subgraphId)
    if (!snap.subgraphId && store.scopeKey()) callbacks.onExitSubgraph?.(0)
    void runNode(snap.nodeId, button.dataset.mode || "single", record.entry)
  })

  function finishRun(runEntry: RunInstance | null | undefined, phase: RunPhase, message: string): void {
    if (!runEntry) return
    const tab = runEntry.tab
    const level = phase === "completed" ? "good" : phase === "failed" ? "error" : "info"
    const isViewing = tab.viewingRunId === runEntry.id
    runEntry.phase = phase
    runEntry.finishedAt = Date.now()
    runEntry.pendingPauses = []
    runEntry.activePause = null
    if (isViewing) {
      tab.activePause = null
      if (tab === store.activeTab) store.activePause = null
    }
    updateInstanceStatus(store, tab, runEntry, phase === "completed" ? "执行完成" : phase === "failed" ? "执行出错" : "已停止", level === "info" ? "" : level)
    appendInstanceLog(store, tab, runEntry, message, level)
    runEntry.outputs?.clear?.()
    unregisterTabRun(store, runEntry)
    pruneRetainedInstances(store, tab)
    const record = {
      runId: runEntry.id,
      tabId: tab.id,
      name: (tab.graph.name || store.tabName(tab)) + (runEntry.nodeRun ? " · " + runEntry.modeLabel + " · " + runEntry.nodeLabel : (runEntry.triggerKind && runEntry.summary ? " · " + runEntry.summary : "")),
      phase,
      message,
      startedAt: runEntry.startedAt,
      elapsedMs: Math.round(performance.now() - runEntry.startedPerf),
    }
    if (isViewing || !store.isTabRunning(tab.id)) store.persistTabRunCache(tab)
    Promise.resolve(store.bridge.recordRun?.(record)).then((list) => {
      if (Array.isArray(list)) {
        store.runHistory = list
        renderRunHistory()
      }
    }).catch(() => {})
    renderRunInstanceBar(store)
    renderReviewBar()
    callbacks.render()
    callbacks.onDashboardChange?.()
    callbacks.onRunFinished?.(tab)
  }

  store.bridge.onEvent((event) => {
    if (event.researchRun && event.type === "research-progress") return autoProgress(event)
    if (event.researchRun) return handleResearchEvent(store, event)
    const runEntry = store.runsById.get(String(event.runId ?? ""))
    if (!runEntry) return
    const tab = runEntry.tab
    const isViewing = tab === store.activeTab && tab.viewingRunId === runEntry.id
    const evType = String(event.type ?? "")
    const callId = String(event.callId ?? "")
    if (evType === "replay-output") {
      runEntry.outputs.set(String(event.key ?? ""), event.record)
    } else if (evType === "child-run-start") {
      recordChildRunStart(runEntry, event)
      callbacks.onDashboardChange?.()
    } else if (evType === "child-run-end") {
      recordChildRunEnd(runEntry, event)
      if (isViewing && store.activeChildRun?.callId === callId) canvas.renderBreadcrumb?.()
      callbacks.onDashboardChange?.()
    } else if (callId && evType === "node") {
      const updated = recordChildNodeEvent(runEntry, event, store)
      if (updated?.node && isViewing && store.scopeKey() === "child:" + callId) {
        canvas.refreshNodeProgress(updated.node)
        canvas.renderBreadcrumb?.()
      }
      if (updated?.node && isViewing) callbacks.onNodeUpdate?.(tab, "child:" + callId, updated.node, event)
      callbacks.onDashboardChange?.()
    } else if (callId && evType === "node-trace") {
      const updated = recordChildNodeTraceEvent(runEntry, event)
      if (updated?.node && isViewing) {
        callbacks.onNodeTrace?.(tab, "child:" + callId, updated.node, {
          activationId: String(event.activationId ?? ""),
          entry: (event.entry ?? {}) as TraceEntry,
        })
      }
    } else if (callId && evType === "edge") {
      recordChildEdgeEvent(runEntry, event)
      if (isViewing && store.scopeKey() === "child:" + callId) {
        canvas.drawWires()
        schedulePulseRefresh()
      }
    } else if (evType === "node") {
      const scopeId = String(event.subgraphId ?? "")
      const scopeGraph = scopeId ? (tab.graph.subgraphs ?? []).find((sg) => sg.id === scopeId) : tab.graph
      const node = scopeGraph?.nodes?.find(({ id }) => id === event.nodeId)
      if (!node) return
      recordInstanceNodeEvent(store, tab, runEntry, event)
      if (isViewing && scopeId === store.scopeKey()) canvas.refreshNodeProgress(node)
      if (isViewing) callbacks.onNodeUpdate?.(tab, scopeId, node, event)
      callbacks.onDashboardChange?.()
    } else if (evType === "node-trace") {
      const scopeId = String(event.subgraphId ?? "")
      const scopeGraph = scopeId ? (tab.graph.subgraphs ?? []).find((sg) => sg.id === scopeId) : tab.graph
      const node = scopeGraph?.nodes?.find(({ id }) => id === event.nodeId)
      if (!node) return
      recordInstanceNodeTraceEvent(store, runEntry, event)
      if (isViewing) {
        callbacks.onNodeTrace?.(tab, scopeId, node, {
          activationId: String(event.activationId ?? ""),
          entry: (event.entry ?? {}) as TraceEntry,
        })
      }
    } else if (evType === "edge") {
      const scopeId = String(event.subgraphId ?? "")
      recordInstanceEdgeEvent(store, runEntry, event)
      if (isViewing && scopeId === store.scopeKey()) {
        canvas.drawWires()
        schedulePulseRefresh()
      }
    } else if (evType === "paused") {
      const pause = event as unknown as PauseRequest
      runEntry.pendingPauses = runEntry.pendingPauses ?? []
      if (!runEntry.pendingPauses.some((p) => p.pauseId === pause.pauseId)) runEntry.pendingPauses.push(pause)
      const focusNow = !runEntry.activePause
      runEntry.activePause = runEntry.pendingPauses[0] ?? pause
      runEntry.phase = "paused"
      if (tab.viewingRunId === runEntry.id) tab.activePause = runEntry.activePause
      if (pause.callId) {
        const rec = runEntry.childRuns?.get(pause.callId)
        if (rec) {
          rec.phase = "paused"
          if (pause.nodeLabel) rec.activeNodeLabel = pause.nodeLabel
        }
      }
      updateInstanceStatus(store, tab, runEntry, runEntry.activePause.reason === "question" ? "等待回复 Agent 提问" : "等待人工核查", "paused")
      if (isViewing) {
        store.activePause = runEntry.activePause
        if (focusNow) {
          if (pause.callId) callbacks.onNavigateChildRun?.(pause.callId, pause.nodeId)
          else if (pause.subgraphId && store.scopeKey() !== pause.subgraphId) callbacks.onNavigateSubgraph?.(pause.subgraphId)
          else if (!pause.subgraphId && (store.subgraphStack.length || store.childRunStack.length)) {
            if (store.childRunStack.length) callbacks.onExitChildRun?.(0)
            else callbacks.onExitSubgraph?.(0)
          }
          store.setSelection([pause.nodeId])
          store.selectedVariable = null
          store.selectedSubgraph = null
          store.inspectorTab = "progress"
        }
        callbacks.render()
        renderReviewBar()
      } else {
        if (tab === store.activeTab) renderRunInstanceBar(store)
        callbacks.renderTabs()
      }
      callbacks.onDashboardChange?.()
    } else if (evType === "resumed") {
      const queue = runEntry.pendingPauses ?? []
      const pauseId = String(event.pauseId ?? "")
      const idx = pauseId ? queue.findIndex((p) => p.pauseId === pauseId) : 0
      if (idx >= 0) queue.splice(idx, 1)
      else if (queue.length && runEntry.activePause?.pauseId === pauseId) queue.shift()
      const nextPause = queue[0] ?? null
      runEntry.activePause = nextPause
      runEntry.phase = nextPause ? "paused" : "running"
      if (tab.viewingRunId === runEntry.id) tab.activePause = nextPause
      if (callId && !queue.some((p) => p.callId === callId)) {
        const rec = runEntry.childRuns?.get(callId)
        if (rec && rec.phase === "paused") rec.phase = "running"
      }
      updateInstanceStatus(
        store, tab, runEntry,
        nextPause ? (nextPause.reason === "question" ? "等待回复 Agent 提问" : "等待人工核查") : (tab.graph.demo ? "演示运行中" : "运行中"),
        nextPause ? "paused" : "active",
      )
      if (isViewing) {
        store.activePause = nextPause
        if (nextPause) {
          if (nextPause.callId) callbacks.onNavigateChildRun?.(nextPause.callId, nextPause.nodeId)
          else if (nextPause.subgraphId && store.scopeKey() !== nextPause.subgraphId) callbacks.onNavigateSubgraph?.(nextPause.subgraphId)
          else if (!nextPause.subgraphId && (store.subgraphStack.length || store.childRunStack.length)) {
            if (store.childRunStack.length) callbacks.onExitChildRun?.(0)
            else callbacks.onExitSubgraph?.(0)
          }
          store.setSelection([nextPause.nodeId])
          store.selectedVariable = null
          store.selectedSubgraph = null
          store.inspectorTab = "progress"
          callbacks.render()
        } else if (store.isChildRunView) {
          canvas.renderBreadcrumb?.()
        }
        renderReviewBar()
      }
      if (tab === store.activeTab) renderRunInstanceBar(store)
      callbacks.renderTabs()
      callbacks.onDashboardChange?.()
    } else if (evType === "log") {
      appendInstanceLog(store, tab, runEntry, String(event.message ?? ""), String(event.level ?? "info"))
    } else if (evType === "finished") {
      finishRun(runEntry, (event.phase as RunPhase) || "completed", String(event.message ?? ""))
    }
  })

  function selectRunInstance(tab: StudioTab | null, runId: string): boolean {
    if (!tab || !runId) return false
    const inst = tab.runInstances?.get(runId)
    if (!inst) return false
    projectRunToTab(store, tab, inst)
    if (tab === store.activeTab) {
      renderRunInstanceBar(store)
      renderReviewBar()
      callbacks.render()
      callbacks.onDashboardChange?.()
    }
    return true
  }

  $("run-instance-bar")?.addEventListener("click", (event) => {
    const target = event.target as HTMLElement | null
    const stopBtn = target?.closest<HTMLElement>("[data-stop-run]")
    if (stopBtn?.dataset.stopRun) {
      event.stopPropagation()
      const id = stopBtn.dataset.stopRun
      store.safe(() => stopRunById(id))()
      return
    }
    if (target?.closest("[data-stop-all-runs]")) {
      if (store.activeTab) {
        const id = store.activeTab.id
        store.safe(() => stopAllTabRuns(id))()
      }
      return
    }
    if (target?.closest("[data-clear-finished-runs]")) {
      if (store.activeTab && clearFinishedInstances(store, store.activeTab)) {
        renderRunInstanceBar(store)
        renderReviewBar()
        callbacks.render()
      }
      return
    }
    const selectBtn = target?.closest<HTMLElement>("[data-select-run]")
    if (selectBtn?.dataset.selectRun && store.activeTab) {
      selectRunInstance(store.activeTab, selectBtn.dataset.selectRun)
    }
  })

  function runNode(
    nodeId: string | null,
    mode = "single",
    entry: NodeActivation | null = nodeId ? store.getNodeActivation(nodeId) : null,
    extra: { onlyIndices?: number[] } | null = null,
  ): Promise<void> | void {
    if (!store.activeTab || !nodeId) return
    if (store.isChildRunView) { store.toast("子蓝图只读回看视图不支持直接运行"); return }
    if (store.isTabRunning(store.activeTab.id)) { store.toast("此标签正在运行"); return }
    const node = store.getNode(nodeId)
    if (!node) { store.toast("找不到历史执行对应的节点"); return }
    if (mode === "from" && !entry?.replaySnapshot?.continuation) { store.toast("请选择可向后运行的历史执行"); return }
    if (mode !== "from" && !store.canRunNode(node)) { store.toast("该节点无法单独运行"); return }
    if (entry && !entry.replaySnapshot) { store.toast("这次执行没有可复用的输入记录"); return }
    store.setSelection([nodeId])
    const label = node.name || store.specOf(node).label
    const iteration = entry?.loopPath?.map((step) => step.index).join("/")
    const onlyIndices = Array.isArray(extra?.onlyIndices) && extra.onlyIndices.length ? extra.onlyIndices : null
    const source = onlyIndices
      ? " · 仅重跑失败项 (" + onlyIndices.length + " 项)"
      : (entry ? " · 取自第 " + (entry.visit ?? 1) + " 次执行" + (iteration ? " · 循环 [" + iteration + "]" : "") : "")
    return startRun({
      nodeId,
      mode,
      subgraphId: store.scopeKey(),
      snapshot: entry?.replaySnapshot,
      ...(onlyIndices ? { onlyIndices } : {}),
    }, label + source)
  }

  function retryFailedBatch(nodeId: string): Promise<void> | void {
    const entry = store.getNodeActivation(nodeId)
    const failedIndices = entry?.batchFailures?.failedIndices
    if (!Array.isArray(failedIndices) || !failedIndices.length) {
      store.toast("当前没有可重跑的失败项")
      return
    }
    return runNode(nodeId, "from", entry, { onlyIndices: failedIndices })
  }

  $("run")!.onclick = () => { void startRun() }
  const watchBtn = $("toggle-watch")
  if (watchBtn) {
    watchBtn.onclick = store.safe(async () => {
      const tab = store.activeTab
      if (!tab || !store.bridge.startWatch) return
      const watching = Boolean(tab.watchState?.watching)
      if (watching) {
        tab.watchState = await store.bridge.stopWatch(tab.id)
        store.toast("已停止后台触发监听")
        callbacks.updateHeader()
        callbacks.renderTabs()
        callbacks.render()
        callbacks.onDashboardChange?.()
        return
      }
      const status = await store.bridge.startWatch(tab.id, tab.graph)
      tab.watchState = status
      store.toast("已开启触发监听（" + (status?.triggers?.length ?? 0) + " 个触发器）")
      callbacks.updateHeader()
      callbacks.renderTabs()
      callbacks.render()
      callbacks.onDashboardChange?.()
    })
  }

  async function stopRunById(runId: string): Promise<void> {
    if (!runId) return
    await store.bridge.stop(runId)
  }

  async function stopAllTabRuns(tabId: string): Promise<void> {
    const active = store.activeRunsForTab(tabId)
    if (!active.length) return
    await Promise.all(active.map((entry) => store.bridge.stop(entry.id)))
  }

  async function stopTabRun(tabIdOrRunId: string): Promise<void> {
    if (store.runsById.has(tabIdOrRunId)) {
      await store.bridge.stop(tabIdOrRunId)
      return
    }
    await stopAllTabRuns(tabIdOrRunId)
  }

  async function stopTabWatch(tabId: string): Promise<void> {
    const tab = store.tabs.find((t) => t.id === tabId)
    if (!tab || !store.bridge.stopWatch) return
    tab.watchState = await store.bridge.stopWatch(tab.id)
    store.toast("已停止「" + store.tabName(tab) + "」的后台触发监听")
    callbacks.updateHeader()
    callbacks.renderTabs()
    if (tab === store.activeTab && store.activeView === "editor") callbacks.render()
    callbacks.onDashboardChange?.()
  }

  store.bridge.onTriggerEvent?.((event) => {
    const tab = store.tabs.find((t) => t.id === event.tabId)
    if (!tab) return
    if (event.type === "status") {
      tab.watchState = event.status as WatchState
      if (tab === store.activeTab) {
        callbacks.updateHeader()
        const selected = store.getNode(store.selected)
        if (selected && store.specOf(selected)?.trigger && store.inspectorTab === "properties") callbacks.render()
      }
      callbacks.renderTabs()
      callbacks.onDashboardChange?.()
      return
    }
    if (event.type === "log") {
      store.log(String(event.message ?? ""), String(event.level || "info"), tab)
      return
    }
    if (event.type === "fired") {
      const runId = String(event.runId ?? "")
      if (!runId || store.runsById.has(runId)) return
      const focus = shouldAutoFocusNewRun(store, tab)
      const runEntry = createRunInstance(store, tab, runId, {
        nodeRun: null,
        modeLabel: "自动触发",
        nodeLabel: String(event.label || "触发器"),
        summary: String(event.summary || event.label || "自动触发"),
        triggerKind: String(event.kind || ""),
        statusLabel: "自动触发运行中",
      })
      registerTabRun(store, runEntry)
      if (focus) {
        if (tab === store.activeTab && store.isChildRunView) callbacks.onExitChildRun?.(0)
        projectRunToTab(store, tab, runEntry)
      }
      appendInstanceLog(store, tab, runEntry, "自动触发 · " + (event.label || "触发器") + (event.summary ? " · " + event.summary : ""), "info")
      if (tab === store.activeTab && store.activeView === "editor") {
        renderRunInstanceBar(store)
        if (focus) {
          renderReviewBar()
          store.showConsole(true, "log")
        }
        callbacks.render()
      } else {
        callbacks.renderTabs()
      }
      callbacks.onDashboardChange?.()
    }
  })

  function runFromTrigger(nodeId: string): Promise<void> | void {
    if (!store.activeTab) return
    if (store.isTabRunning(store.activeTab.id)) { store.toast("此标签正在运行"); return }
    const node = store.getNode(nodeId)
    if (!node || !store.specOf(node)?.trigger) { store.toast("找不到对应的触发器节点"); return }
    const label = node.name || store.specOf(node).label
    return startRun(null, label, { nodeId: node.id, source: "manual" })
  }

  async function startRun(
    nodeRun: Record<string, unknown> | null = null,
    nodeLabel = "",
    trigger: Record<string, unknown> | null = null,
  ): Promise<void> {
    if (!store.activeTab || !store.doc) return
    if (store.activeView === "dashboard") callbacks.selectTab(store.activeTab)
    const existing = store.getPrimaryTabRun(store.activeTab)
    if (existing) {
      await store.bridge.stop(existing.id)
      return
    }
    const modeLabel = nodeRun?.mode === "from" ? "从此节点运行" : nodeRun ? "仅运行此节点" : trigger ? "手动触发" : "运行"
    const preserveNodes = Boolean(nodeRun && nodeRun.mode !== "from")
    const seededNodes = preserveNodes ? new Map(store.activeTab.nodeRuns) : new Map()
    const runEntry = createRunInstance(store, store.activeTab, crypto.randomUUID(), {
      nodeRun,
      modeLabel,
      nodeLabel,
      summary: nodeLabel || modeLabel,
      statusLabel: store.doc.demo ? "演示运行中" : "运行中",
      nodeRuns: seededNodes,
    })
    registerTabRun(store, runEntry)
    if (!preserveNodes && store.isChildRunView) callbacks.onExitChildRun?.(0)
    projectRunToTab(store, store.activeTab, runEntry)
    renderRunInstanceBar(store)
    renderReviewBar()
    store.showConsole(true, "log")
    if (nodeRun) appendInstanceLog(store, store.activeTab, runEntry, modeLabel + " · " + nodeLabel, "info")
    else if (trigger) appendInstanceLog(store, store.activeTab, runEntry, "手动测试触发器 · " + nodeLabel, "info")
    if (preserveNodes && nodeRun?.nodeId) {
      const record = store.nodeRun(String(nodeRun.nodeId))
      if (record) record.selectedActivation = null
    }
    if (!store.getNode(store.selected)) store.setSelection([store.defaultSelectedNode(store.graph)])
    store.selectedVariable = null
    store.selectedSubgraph = null
    store.inspectorTab = "progress"
    callbacks.render()
    callbacks.onDashboardChange?.()
    try {
      await store.bridge.run(runEntry.tab.id, store.doc, runEntry.id, nodeRun, store.serializePins(runEntry.tab), trigger)
    } catch (error) {
      if (store.runsById.has(runEntry.id)) finishRun(runEntry, "failed", (error as Error).message)
    }
  }

  Promise.resolve(store.bridge.runHistory?.()).then((list) => {
    if (Array.isArray(list)) {
      store.runHistory = list
      renderRunHistory()
    }
  }).catch(() => {})

  return {
    runNode,
    runFromTrigger,
    retryFailedBatch,
    stopRunById,
    stopAllTabRuns,
    stopTabRun,
    stopTabWatch,
    selectRunInstance,
    finishRun,
    renderReviewBar,
    renderInstanceBar: () => renderRunInstanceBar(store),
    refreshDiagnostics,
    renderRunHistory,
  }
}
