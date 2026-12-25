import { $, icon, deleteShortcutLabel, isDeleteShortcut } from "./icons"
import { createStore } from "./state"
import { createCanvas } from "./canvas"
import { createDialogs } from "./dialogs"
import { createTraceView } from "./trace-view"
import { createScriptView } from "./script-view"
import { createInspector } from "./inspector"
import { createRuntime } from "./runtime"
import { createTabs } from "./tabs"
import { createExternalSync } from "./external-sync"
import { createDashboard } from "./dashboard"
import { initDocks, copyPlainText, extractConsoleText } from "./docks"
import { initAppMenu } from "./app-menu"
import { openAutoEvolution } from "./auto-evolution"
import { resolveDropTargetNode, dragoverMatchesRules } from "./file-drop"
import type { AuditTier, BlueprintDoc, LiveTask } from "./types"

async function mount(): Promise<void> {
  const bridge = window.blueprint
  if (!bridge) throw new Error("请从桌面应用或受支持的浏览器启动 BP Studio")
  const catalogData = await bridge.catalog()
  const store = createStore(bridge, catalogData)
  try { store.settingsSnapshot = await bridge.settings() } catch {}

  const staticIcons: Record<string, string> = {
    "search-icon": "search", "library-hint-icon": "cursor",
    "canvas-icon": "grid", "console-icon": "console", "console-chevron": "chevron",
    undo: "undo", redo: "redo", fit: "fit", "copy-console": "copy", clear: "clear",
    "auto-layout": "layout", "add-comment": "comment", "toggle-audit": "shieldLock", "toggle-auto-hide-wires": "wireBundle", "view-script": "code", "toggle-snap": "snap",
    "zoom-in": "plus", "zoom-out": "minus", "toggle-library": "list",
    "toggle-inspector": "grid", "close-library": "close", "close-inspector": "close", "close-script-drawer": "close",
    "new-tab": "plus", "add-variable": "plus", "add-subgraph": "plus",
  }
  for (const [id, glyph] of Object.entries(staticIcons)) {
    const el = $(id)
    if (el) el.innerHTML = icon(glyph)
  }
  const menuDeleteKbd = $("menu-delete")?.querySelector("kbd")
  if (menuDeleteKbd) menuDeleteKbd.textContent = deleteShortcutLabel

  const paletteStyle = document.createElement("style")
  function syncWirePalette(): void {
    paletteStyle.textContent = Object.values(store.wireTypes)
      .filter(([slug, , color]) => /^[a-z0-9-]+$/.test(slug) && /^#[a-f0-9]{6}$/i.test(color))
      .map(([slug, , color]) => ".wire-type-" + slug + "{--wire-color:" + color + "}")
      .join("")
  }
  syncWirePalette()
  document.head.append(paletteStyle)

  const session = await store.readSession()
  store.tabs = session.tabs
  store.activeTab = store.tabs.find(({ id }) => id === session.activeId) ?? store.tabs[0] ?? null
  if (store.activeTab) {
    store.doc = store.activeTab.graph
    store.auditMode = store.activeTab.graph?.locked === true ? true : store.activeTab.auditMode !== false
    store.activeTab.auditMode = store.auditMode
    store.libraryOpen = !store.auditMode
    store.subgraphStack = [...(store.activeTab.subgraphStack ?? [])]
    store.syncScope()
    store.setSelection(store.activeTab.selected ? [store.activeTab.selected] : [])
    store.nodeRuns = store.activeTab.nodeRuns
    store.edgeFlows = store.activeTab.edgeFlows
    store.history = store.activeTab.history
    store.redoHistory = store.activeTab.redoHistory
  } else {
    store.doc = null
    store.graph = null
    store.subgraphStack = []
    store.activeSubgraph = null
    store.setSelection([])
  }

  let canvas!: ReturnType<typeof createCanvas>
  let dialogs!: ReturnType<typeof createDialogs>
  let inspector!: ReturnType<typeof createInspector>
  let tabsApi!: ReturnType<typeof createTabs>
  let externalSync!: ReturnType<typeof createExternalSync>
  let runtimeApi!: ReturnType<typeof createRuntime>
  let dashboardApi!: ReturnType<typeof createDashboard>
  let scriptView!: ReturnType<typeof createScriptView>

  function render(): void {
    tabsApi.renderTabs()
    if (store.activeTab && store.doc) {
      tabsApi.updateHeader()
      runtimeApi?.renderInstanceBar?.()
      inspector.renderVariableList()
      inspector.renderSubgraphList()
      canvas.renderNodes()
      inspector.renderInspector()
      store.syncHistory()
      if (scriptView?.isOpen()) void scriptView.refresh()
    }
    externalSync?.renderBanner()
    dashboardApi?.scheduleRender()
  }

  function enterSubgraphScope(sgId: string | null | undefined): void {
    if (!sgId) return
    const res = store.enterSubgraph(sgId)
    if (!res) {
      store.toast("找不到对应的子蓝图定义")
      return
    }
    canvas.resetConnection()
    canvas.setView()
    render()
    if (!res.restored) canvas.fit()
  }

  function exitSubgraphScope(depth: number): void {
    const res = store.exitToDepth(depth)
    if (res.unchanged) return
    canvas.resetConnection()
    canvas.setView()
    render()
    if (!res.restored) canvas.fit()
  }

  function enterChildRunScope(callId: string, focusNodeId = ""): void {
    const res = store.enterChildRun(callId, focusNodeId)
    if (!res) {
      store.toast("找不到该蓝图调用的执行快照")
      return
    }
    if (window.innerWidth <= 970) {
      document.body.classList.remove("inspector-open", "library-open")
    }
    canvas.resetConnection()
    canvas.setView()
    render()
    if (focusNodeId && store.getNode(focusNodeId)) canvas.focusNode(focusNodeId)
    else if (!res.restored) canvas.fit()
  }

  function exitChildRunScope(depth: number): void {
    const res = store.exitChildRunToDepth(depth)
    if (res.unchanged) return
    canvas.resetConnection()
    canvas.setView()
    render()
    if (!res.restored) canvas.fit()
  }

  function openChildRunSource(callId: string): void {
    const tab = store.activeTab
    const rec = tab?.childRuns?.get(callId)
    if (!rec || !tab) return
    if (rec.targetKind === "subgraph" && rec.subgraphId) {
      exitChildRunScope(0)
      enterSubgraphScope(rec.subgraphId)
      return
    }
    store.safe(() => tabsApi.openBlueprintSource(rec.file || rec.relPath, rec.graphSnapshot, tab.id))()
  }

  function toggleNodePin(nodeId: string): void {
    if (!store.activeTab) return
    if (store.isTabRunning(store.activeTab.id)) {
      store.toast("请先停止当前运行再修改节点锁定")
      return
    }
    const node = store.getNode(nodeId)
    if (!node) return
    if (store.isNodePinned(nodeId)) {
      store.unpinNodeOutput(nodeId)
      store.toast("已解除「" + store.nodeName(node) + "」的输出锁定")
    } else {
      const res = store.pinNodeOutput(nodeId)
      if (!res.ok) {
        store.toast(res.reason || "无法锁定输出")
        return
      }
      store.toast("已锁定「" + store.nodeName(node) + "」的输出缓存，下次运行时跳过此节点")
    }
    render()
  }

  const traceView = createTraceView(store, {
    onOpenChildRun: (callId) => enterChildRunScope(callId),
    onOpenChildSource: (callId) => openChildRunSource(callId),
  })
  canvas = createCanvas(store, {
    render,
    onRunNode: (id, mode) => runtimeApi.runNode(id, mode),
    onTogglePin: (id) => { if (id) toggleNodePin(id) },
    onSelectChange: () => {
      inspector.renderVariableList()
      inspector.renderSubgraphList()
      inspector.renderInspector()
      if (scriptView?.isOpen()) scriptView.syncHighlight()
    },
    onProgressRefresh: (node) => inspector.refreshProgressPanel(node),
    onConfigChange: (node, id) => {
      inspector.syncConfigControl(node, id)
      store.refreshGraphPorts()
    },
    onOpenSubgraph: (node) => {
      const id = String(node?.config?.subgraphId ?? "")
      if (!id || !store.getSubgraph(id)) {
        store.toast("请先在右侧属性面板选择要调用的子蓝图")
        return
      }
      enterSubgraphScope(id)
    },
    onExitSubgraph: exitSubgraphScope,
    onEnterChildRun: enterChildRunScope,
    onExitChildRun: exitChildRunScope,
    onOpenChildSource: openChildRunSource,
    onOpenOutputTrace: (node) => traceView.openTraceDialog(node, "outputs"),
  })
  dialogs = createDialogs(store, {
    render,
    onCatalogChange: () => {
      syncWirePalette()
      inspector.renderCatalog()
      render()
      runtimeApi?.refreshDiagnostics()
    },
  })
  scriptView = createScriptView(store, {
    onFocusNode: (scopeId, nodeId) => {
      if (scopeId) {
        if (store.scopeKey() !== scopeId) enterSubgraphScope(scopeId)
      } else if (store.subgraphStack.length) {
        exitSubgraphScope(0)
      }
      if (nodeId) canvas.focusNode(nodeId)
    },
  })
  inspector = createInspector(store, canvas, dialogs, traceView, {
    render,
    onRunNode: (id, mode) => { void runtimeApi.runNode(id, mode) },
    onRunTrigger: (id) => { void runtimeApi.runFromTrigger(id) },
    onRetryFailed: (id) => { void runtimeApi.retryFailedBatch(id) },
    onTogglePin: (id) => { if (id) toggleNodePin(id) },
    onEnterSubgraph: enterSubgraphScope,
  })
  const refreshVisibleAudits = () => {
    if (!document.hidden && !store.drag) store.refreshExternalAudits()
  }
  window.setInterval(refreshVisibleAudits, 2000)
  window.addEventListener("focus", refreshVisibleAudits)
  document.addEventListener("visibilitychange", refreshVisibleAudits)
  store.onGraphPortsChanged = () => {
    canvas.refreshGraphFields()
    inspector.refreshGraphFields()
  }
  tabsApi = createTabs(store, canvas, dialogs, {
    render,
    renderReviewBar: () => runtimeApi?.renderReviewBar(),
    getDashboardBadgeCount: () => dashboardApi?.activeBadgeCount() ?? 0,
    onLeaveEditor: () => scriptView?.close(),
    onAuditStateChange: () => {
      syncLibraryVisibility()
      syncAuditToggle()
    },
    onShowDashboard: () => {
      dashboardApi?.render()
      void tabsApi.refreshRecentFiles()
      void Promise.resolve(bridge.liveTasks?.()).then(applyExternalTasks).catch(() => {})
    },
    onDashboardChange: () => {
      tabsApi.renderTabs()
      dashboardApi?.scheduleRender()
    },
    onExternalBannerChange: () => externalSync?.renderBanner(),
    onProjectRefresh: (tab, project) => externalSync?.handleProjectRefresh(tab, project),
    onSaveConflict: (tab) => externalSync?.handleSaveConflict(tab),
    onReloadTab: async (tab) => { await externalSync?.reloadTabFromDisk(tab, { confirmDirty: true }) },
  })
  externalSync = createExternalSync(store, canvas, dialogs, {
    render,
    renderReviewBar: () => runtimeApi?.renderReviewBar(),
    onAuditStateChange: () => {
      syncLibraryVisibility()
      syncAuditToggle()
    },
    onBackgroundChange: () => {
      tabsApi.renderTabs()
      dashboardApi?.scheduleRender()
    },
    onRecentFilesStale: () => { void tabsApi.refreshRecentFiles() },
    onForceSave: async (tab) => { await tabsApi.saveTab(tab, false, { force: true }) },
    onSaveAs: async (tab) => { await tabsApi.saveTab(tab, true) },
  })
  bridge.onDocumentChange?.((event) => { externalSync.handleExternalEvent(event) })
  runtimeApi = createRuntime(store, canvas, {
    render,
    selectTab: (tab) => tabsApi.selectTab(tab),
    updateHeader: () => tabsApi.updateHeader(),
    renderTabs: () => tabsApi.renderTabs(),
    onDashboardChange: () => {
      tabsApi.renderTabs()
      dashboardApi?.scheduleRender()
    },
    onRunFinished: (tab) => externalSync?.handleRunFinished(tab),
    onNavigateSubgraph: enterSubgraphScope,
    onExitSubgraph: exitSubgraphScope,
    onNavigateChildRun: enterChildRunScope,
    onExitChildRun: exitChildRunScope,
    onNodeUpdate: (tab, scopeId, node, event) => {
      traceView.handleNodeUpdate(tab, scopeId, node.id, String(event.activationId ?? ""))
    },
    onNodeTrace: (tab, scopeId, node, event) => {
      if (tab === store.activeTab && scopeId === store.scopeKey()) {
        inspector.appendNodeTrace(node, event)
      }
      traceView.handleNodeTrace(tab, scopeId, node.id, event.activationId, event.entry)
    },
  })
  dashboardApi = createDashboard(store, {
    onOpenTab: (tab, runId) => {
      tabsApi.selectTab(tab)
      if (runId) runtimeApi.selectRunInstance(tab, runId)
    },
    onOpenChildRun: (tab, callId, runId) => {
      tabsApi.selectTab(tab)
      if (runId) runtimeApi.selectRunInstance(tab, runId)
      enterChildRunScope(callId)
    },
    onOpenFile: () => tabsApi.openTab(),
    onNewFile: () => tabsApi.newTab(),
    onStopRun: (id) => runtimeApi.stopTabRun(id),
    onStopWatch: (tabId) => runtimeApi.stopTabWatch(tabId),
    onStopExternalTask: async (taskId) => {
      const ok = await bridge.stopLiveTask?.(taskId)
      store.toast(ok ? "已发送跨端停止指令" : "未能通知对应进程停止（任务可能已结束）")
    },
    onOpenExternalTask: async (task) => {
      const key = task?.file ? String(task.file).replace(/\\/g, "/").toLowerCase() : ""
      const existing = key && store.tabs.find((t) => t.file && String(t.file).replace(/\\/g, "/").toLowerCase() === key)
      if (existing) { tabsApi.selectTab(existing); return }
      if (task?.file && bridge.platform === "desktop") {
        await tabsApi.openBlueprintSource(task.file)
        return
      }
      const label = task?.source === "desktop" ? "桌面端" : task?.source === "cli" ? "CLI" : "Web"
      store.toast("该任务正在 " + label + " 中运行" + (task?.file ? "（" + task.file + "）" : ""))
    },
  })
  const applyExternalTasks = (tasks: LiveTask[] | undefined) => {
    store.externalLiveTasks = Array.isArray(tasks) ? tasks : []
    tabsApi.renderTabs()
    dashboardApi?.scheduleRender()
  }
  bridge.onLiveTasks?.(applyExternalTasks)
  void Promise.resolve(bridge.liveTasks?.()).then(applyExternalTasks).catch(() => {})
  const topbarSummary = $("topbar-live-summary")
  if (topbarSummary) topbarSummary.onclick = () => tabsApi.selectDashboard()

  store.onSaveStateChange = () => {
    tabsApi.renderTabs()
    runtimeApi?.refreshDiagnostics()
    dashboardApi?.scheduleRender()
  }

  function recall(from: string[], to: string[]): void {
    if (!store.activeTab || !store.doc || store.locked || !from.length) return
    to.push(store.snapshotDoc())
    store.doc = JSON.parse(from.pop()!) as BlueprintDoc
    store.syncScope()
    store.setSelection([...store.selectedNodes])
    if (!store.getVariable(store.selectedVariable)) store.selectedVariable = null
    if (!store.getSubgraph(store.selectedSubgraph)) store.selectedSubgraph = null
    store.selectedEdge = -1
    canvas.resetConnection()
    store.saveGraph()
    render()
  }

  const clearPinsBtn = $("clear-pins")
  if (clearPinsBtn) {
    clearPinsBtn.onclick = () => {
      if (!store.activeTab) return
      const cleared = store.clearAllPins(store.activeTab)
      if (cleared) {
        render()
        store.toast("已清除 " + cleared + " 个节点的输出锁定")
      }
    }
  }
  $("undo")!.onclick = () => recall(store.history, store.redoHistory)
  $("redo")!.onclick = () => recall(store.redoHistory, store.history)
  const bindClick = (id: string, fn: () => void) => { const el = $(id); if (el) el.onclick = fn }
  bindClick("evolution", () => openAutoEvolution(store, path => tabsApi.openBlueprintSource(path)))
  bindClick("menu-select-all", () => canvas.selectAll())
  bindClick("menu-copy", () => { canvas.copySelected() })
  bindClick("menu-cut", () => { canvas.cutSelected() })
  bindClick("menu-paste", () => { canvas.pasteClipboard() })
  bindClick("menu-duplicate", () => { canvas.duplicateSelected() })
  function deleteCurrentSelection(): boolean {
    if (store.locked) return false
    if (store.selectedEdge >= 0 || store.selectedNodes.size > 0 || Boolean(store.selected)) {
      canvas.deleteSelection()
      return true
    }
    if (store.selectedVariable) return inspector.deleteSelectedVariable()
    if (store.selectedSubgraph) return inspector.deleteSelectedSubgraph()
    return false
  }
  bindClick("menu-delete", () => { deleteCurrentSelection() })
  bindClick("menu-collapse-subgraph", () => { canvas.collapseSelection() })
  $("auto-layout")!.onclick = () => { canvas.runAutoLayout() }
  $("add-comment")!.onclick = () => { canvas.addCommentBox() }

  function syncLibraryVisibility(): void {
    const narrow = window.innerWidth <= 970
    const open = narrow ? document.body.classList.contains("library-open") : store.libraryOpen === true
    if (!narrow) {
      document.body.classList.toggle("library-collapsed", !open)
      if (!open) document.body.classList.remove("library-open")
    }
    const btn = $("toggle-library")
    if (btn) {
      btn.setAttribute("aria-pressed", String(open))
      btn.title = open ? "收起节点库" : "展开节点库（白盒审阅视图默认收起）"
    }
  }
  function syncAuditToggle(): void {
    const btn = $("toggle-audit")
    if (!btn) return
    const active = store.auditMode === true
    btn.innerHTML = icon(active ? "shieldLock" : "shield")
    btn.setAttribute("aria-pressed", String(active))
    btn.setAttribute("aria-label", active ? "退出白盒审阅视图并解锁蓝图" : "切换至白盒审阅视图并锁定蓝图")
    btn.title = active
      ? "白盒审阅视图（已锁定结构：仅常量可编辑，默认收起节点库、折叠未连引脚与内联常量 · Shift+A 解锁编辑）"
      : "完整编辑视图（已解锁：展开节点库、可编辑节点与连线 · Shift+A 切换白盒审阅视图并锁定）"
  }
  function syncAutoHideWiresToggle(): void {
    const btn = $("toggle-auto-hide-wires")
    if (!btn) return
    const active = store.autoHideWires === true
    btn.setAttribute("aria-pressed", String(active))
    btn.title = active
      ? "自动隐藏引线（已开启：自动合并同向 Exec+Data 数据线并弱化非焦点数据线 · 点击关闭）"
      : "自动隐藏引线（已关闭：显示全部连线 · 点击开启同向数据线合并与弱化）"
  }
  syncLibraryVisibility()
  syncAuditToggle()
  syncAutoHideWiresToggle()
  window.addEventListener("resize", syncLibraryVisibility)

  bindClick("toggle-audit", () => {
    const tab = store.activeTab
    if (!tab || !store.doc || store.drag || tab.saving) return
    const nextAudit = !store.auditMode
    store.auditMode = nextAudit
    tab.auditMode = nextAudit
    store.libraryOpen = !nextAudit
    store.hoveredNodeId = null
    if (nextAudit) {
      store.doc.locked = true
      canvas.resetConnection()
    } else {
      delete store.doc.locked
      store.expandedPinNodes.clear()
    }
    try { localStorage.setItem("bp-studio.audit-mode", String(nextAudit)) } catch {}
    store.saveGraph()
    syncLibraryVisibility()
    syncAuditToggle()
    render()
    store.toast(nextAudit
      ? "已切换至白盒审阅视图并锁定蓝图（仅常量可编辑，按 Shift+A 解锁）"
      : "已退出白盒审阅视图并解锁蓝图（已展开节点库与全部引脚）")
  })
  bindClick("toggle-auto-hide-wires", () => {
    store.autoHideWires = !store.autoHideWires
    if (!store.autoHideWires) {
      store.expandedBundles.clear()
      if (!store.auditMode) store.hoveredNodeId = null
    }
    try { localStorage.setItem("bp-studio.auto-hide-wires", String(store.autoHideWires)) } catch {}
    syncAutoHideWiresToggle()
    if (store.activeTab && store.doc) render()
    store.toast(store.autoHideWires
      ? "已开启自动隐藏引线（同向数据线合并为胶囊，悬停或点击胶囊可展开）"
      : "已关闭自动隐藏引线（已显示全部连线）")
  })
  const viewScriptBtn = $("view-script")
  if (viewScriptBtn) viewScriptBtn.onclick = store.safe(() => scriptView.toggle())
  $("audit-summary")?.addEventListener("click", (event) => {
    const pill = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-audit-filter]")
    if (!pill?.dataset.auditFilter) return
    const tier = pill.dataset.auditFilter as AuditTier
    store.auditFilterTier = store.auditFilterTier === tier ? null : tier
    render()
  })
  $("toggle-snap")!.onclick = () => {
    store.snapGrid = !store.snapGrid
    $("toggle-snap")!.setAttribute("aria-pressed", String(store.snapGrid))
    store.toast(store.snapGrid ? "已开启 10px 网格吸附" : "已关闭网格吸附")
  }
  $("service-settings")!.onclick = store.safe(() => dialogs.openSettingsDialog("agents"))
  const pluginSettingsBtn = $("plugin-settings")
  if (pluginSettingsBtn) pluginSettingsBtn.onclick = store.safe(() => dialogs.openSettingsDialog("plugins"))
  $("toggle-console")!.onclick = () => store.showConsole(!store.consoleOpen)
  $("copy-console")!.onclick = store.safe(async () => {
    const selObj = window.getSelection?.()
    const selection = String(selObj ?? "")
    const consoleRoot = $("log")!.closest(".console")
    const selectedInsideConsole = Boolean(selection && selObj?.anchorNode && consoleRoot?.contains(selObj.anchorNode))
    const text = selectedInsideConsole ? selection : extractConsoleText(store)
    if (!text) { store.toast("当前输出面板没有可复制的文字"); return }
    const ok = await copyPlainText(text)
    if (!ok) throw new Error("复制失败，请手动选中后按 Ctrl+C")
    const lines = text.split(/\r?\n/).length
    store.toast(selectedInsideConsole ? "已复制选中文字" : "已复制输出面板（" + lines + " 行）")
  })
  $("clear")!.onclick = () => { $("log")!.textContent = "" }
  $("toggle-library")!.onclick = () => {
    if (window.innerWidth <= 970) {
      document.body.classList.remove("inspector-open")
      document.body.classList.toggle("library-open")
      syncLibraryVisibility()
      return
    }
    store.libraryOpen = !store.libraryOpen
    syncLibraryVisibility()
  }
  $("toggle-inspector")!.onclick = () => {
    document.body.classList.remove("library-open")
    document.body.classList.toggle("inspector-open")
    syncLibraryVisibility()
  }
  $("close-library")!.onclick = () => {
    if (window.innerWidth <= 970) {
      document.body.classList.remove("library-open")
      syncLibraryVisibility()
      return
    }
    store.libraryOpen = false
    syncLibraryVisibility()
  }
  $("close-inspector")!.onclick = () => document.body.classList.remove("inspector-open")

  const viewport = canvas.viewport
  viewport.addEventListener("dragover", (event) => {
    if (store.locked || !event.dataTransfer) return
    if (event.dataTransfer.types.includes("text/blueprint-node")
        || event.dataTransfer.types.includes("text/blueprint-variable")
        || event.dataTransfer.types.includes("text/blueprint-subgraph")) {
      event.preventDefault()
      event.dataTransfer.dropEffect = "copy"
    }
  })
  viewport.addEventListener("drop", (event) => {
    if (store.locked || !event.dataTransfer) return
    const sgId = event.dataTransfer.getData("text/blueprint-subgraph")
    if (sgId) {
      event.preventDefault()
      canvas.addSubgraphCall(sgId, canvas.screenToWorld(...canvas.viewportPoint(event)))
      return
    }
    const variable = store.getVariable(event.dataTransfer.getData("text/blueprint-variable"))
    if (variable) {
      event.preventDefault()
      const point = canvas.viewportPoint(event)
      if (event.ctrlKey || event.metaKey || event.altKey) canvas.addVariableNode(variable, event.altKey ? "set" : "get", canvas.screenToWorld(...point))
      else canvas.openVariableMenu(variable, ...point)
      return
    }
    const typeId = event.dataTransfer.getData("text/blueprint-node")
    if (!store.registry[typeId] || store.registry[typeId].variableAccess) return
    event.preventDefault()
    canvas.addNode(typeId, canvas.screenToWorld(...canvas.viewportPoint(event)))
  })

  const fileDropHint = $("file-drop-hint")
  const fileDropHintText = fileDropHint?.querySelector("span")
  let highlightedDropCard: HTMLElement | null = null
  const setFileDropHighlight = (card: HTMLElement | null, label = "") => {
    if (highlightedDropCard && highlightedDropCard !== card) {
      highlightedDropCard.classList.remove("file-drop-target")
    }
    highlightedDropCard = card ?? null
    if (highlightedDropCard) highlightedDropCard.classList.add("file-drop-target")
    fileDropHint?.classList.toggle("targeting-node", Boolean(highlightedDropCard))
    if (fileDropHintText) {
      fileDropHintText.textContent = highlightedDropCard ? ("松开以载入到「" + label + "」") : "松开以导入文件"
    }
  }
  const hideFileDropHint = () => {
    setFileDropHighlight(null)
    if (fileDropHint) fileDropHint.hidden = true
  }
  document.addEventListener("dragover", (event) => {
    if (!event.dataTransfer?.types.includes("Files")) return
    event.preventDefault()
    event.dataTransfer.dropEffect = "copy"
    const candidate = resolveDropTargetNode(store, viewport, event.target)
    if (candidate && dragoverMatchesRules(event.dataTransfer, candidate.rules)) {
      setFileDropHighlight(candidate.card, store.nodeName(candidate.node))
    } else {
      setFileDropHighlight(null)
    }
    if (fileDropHint) fileDropHint.hidden = false
  })
  document.addEventListener("dragleave", (event) => {
    if (!event.relatedTarget) hideFileDropHint()
  })
  document.addEventListener("drop", (event) => {
    hideFileDropHint()
    const files = [...(event.dataTransfer?.files ?? [])]
    if (!files.length) return
    event.preventDefault()
    event.stopPropagation()
    const tab = store.activeTab
    if (!tab) {
      if (!files.some((file) => /\.bp$/i.test(file.name ?? "") && (file.name?.length ?? 0) > 3)) {
        store.toast("请先打开或新建蓝图再拖入资源文件")
        return
      }
      const tempId = crypto.randomUUID()
      store.safe(async () => {
        try {
          tabsApi.applyFileImport(null, { x: 0, y: 0 }, await bridge.dropFiles(tempId, files))
        } finally {
          await Promise.resolve(bridge.forget(tempId)).catch(() => {})
        }
      })()
      return
    }
    const point = viewport.contains(event.target as Node | null) ? canvas.screenToWorld(...canvas.viewportPoint(event)) : canvas.centerPoint()
    const target = resolveDropTargetNode(store, viewport, event.target)
    const targetContext = target ? {
      nodeId: target.node.id,
      typeId: target.node.typeId,
      subgraphStack: [...(store.subgraphStack ?? [])],
    } : null
    const dropOptions = target ? {
      target: { typeId: target.node.typeId, excludedFields: target.excludedFields },
    } : undefined
    store.safe(async () => tabsApi.applyFileImport(
      tab,
      point,
      await bridge.dropFiles(tab.id, files, dropOptions),
      targetContext,
    ))()
  }, { capture: true })
  window.addEventListener("blur", hideFileDropHint)
  window.addEventListener("pagehide", () => { void store.flushDraftSave() })

  document.addEventListener("keydown", (event) => {
    const target = event.target as HTMLElement | null
    if (target?.closest?.("dialog[open]")) return
    if (store.activeView === "dashboard") {
      if ((event.ctrlKey || event.metaKey) && !event.altKey) {
        const key = event.key.toLowerCase()
        if (key === "t" || key === "o") {
          event.preventDefault()
          if (!event.repeat) $(key === "t" ? "new" : "open")?.click()
        }
        return
      }
      if (event.key === "Escape") {
        if (dashboardApi.clearSearch()) event.preventDefault()
        return
      }
      if (event.key === "/" && !target?.matches("input,textarea,select,[contenteditable]")) {
        event.preventDefault()
        dashboardApi.focusSearch()
      }
      return
    }
    if ((event.ctrlKey || event.metaKey) && !store.drag) {
      const key = event.key.toLowerCase()
      const operation = ({ t: "new", o: "open", s: event.shiftKey ? "save-as" : "export" } as Record<string, string>)[key]
      if (operation || key === "w") {
        event.preventDefault()
        if (event.repeat) return
        if (operation) $(operation)?.click()
        else store.safe(() => tabsApi.closeTab(store.activeTab))()
        return
      }
    }
    if (event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey
      && !target?.matches?.("input,textarea,select,[contenteditable]")) {
      const k = event.key.toLowerCase()
      if (k === "a") {
        event.preventDefault()
        $("toggle-audit")?.click()
        return
      }
      if (k === "c") {
        event.preventDefault()
        $("view-script")?.click()
        return
      }
    }
    if (event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey
      && !target?.matches?.("input,textarea,select,[contenteditable]")
      && store.drag?.kind !== "wire" && store.drag?.kind !== "marquee") {
      event.preventDefault()
      if (store.libraryTab !== "nodes") inspector.showLibrary("nodes")
      if (window.innerWidth > 970) {
        if (!store.libraryOpen) {
          store.libraryOpen = true
          syncLibraryVisibility()
        }
      } else {
        document.body.classList.remove("inspector-open")
        document.body.classList.add("library-open")
        syncLibraryVisibility()
      }
      $("search")?.focus()
      return
    }
    if (event.key === "Escape" && scriptView?.isOpen()
      && !target?.matches?.("input:not([type=checkbox]):not([type=radio]),textarea,select,[contenteditable]")) {
      event.preventDefault()
      scriptView.close()
      return
    }
    if (target?.matches("input,textarea,select,[contenteditable]")) return
    if (event.key === "Escape") {
      if (canvas.cancelActiveMarquee()) { event.preventDefault(); return }
      store.selectedEdge = -1
      if (store.drag?.kind === "wire") {
        const pointer = store.drag.pointer
        store.drag = null
        viewport.classList.remove("wiring")
        if (viewport.hasPointerCapture(pointer)) viewport.releasePointerCapture(pointer)
      }
      canvas.resetConnection()
      canvas.renderNodes()
      document.body.classList.remove("library-open", "inspector-open")
      syncLibraryVisibility()
      return
    }
    if (store.drag?.kind === "wire" || store.drag?.kind === "marquee") return
    if (event.altKey && event.key === "ArrowLeft") {
      if (store.childRunStack.length > 0) {
        event.preventDefault()
        exitChildRunScope(store.childRunStack.length - 1)
        return
      }
      if (store.subgraphStack.length > 0) {
        event.preventDefault()
        exitSubgraphScope(store.subgraphStack.length - 1)
        return
      }
    }
    if (event.key === "Enter" && target?.closest(".node-head")) {
      const cardId = target.closest<HTMLElement>("[data-card]")?.dataset.card
      if (cardId) {
        store.setSelection([cardId])
        store.selectedVariable = null
        store.selectedSubgraph = null
        store.selectedEdge = -1
        if (store.inspectorTab !== "progress") store.inspectorTab = "properties"
        render()
      }
      return
    }
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey) {
      const k = event.key.toLowerCase()
      const hasTextSelection = String(window.getSelection?.() ?? "").length > 0
      const insidePanel = Boolean(target?.closest?.(".console, .inspector, .review-bar, .script-drawer"))
      if (k === "a") {
        if (insidePanel) return
        event.preventDefault()
        canvas.selectAll()
        return
      }
      if (k === "c") {
        if (hasTextSelection || insidePanel) return
        if (canvas.copySelected()) { event.preventDefault(); return }
      }
    }
    if (store.locked) return
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
      event.preventDefault()
      if (event.shiftKey) recall(store.redoHistory, store.history)
      else recall(store.history, store.redoHistory)
      return
    }
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "l") {
      event.preventDefault()
      canvas.runAutoLayout()
      return
    }
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey) {
      const k = event.key.toLowerCase()
      const hasTextSelection = String(window.getSelection?.() ?? "").length > 0
      const insidePanel = Boolean(target?.closest?.(".console, .inspector, .review-bar, .script-drawer"))
      if (k === "x" && (hasTextSelection || insidePanel)) return
      if (k === "x" && canvas.cutSelected()) { event.preventDefault(); return }
      if (k === "v" && canvas.pasteClipboard()) { event.preventDefault(); return }
      if (k === "d" && canvas.duplicateSelected()) { event.preventDefault(); return }
      if (k === "g" && !target?.closest?.(".inspector, .library, .console, .review-bar, .script-drawer")) {
        event.preventDefault()
        canvas.collapseSelection()
        return
      }
    }
    if (event.key.toLowerCase() === "c" && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      canvas.addCommentBox()
      return
    }
    if (event.key === "F9" && store.selected && store.getNode(store.selected)) {
      event.preventDefault()
      canvas.toggleBreakpoint(store.selected)
      return
    }
    if (!isDeleteShortcut(event)) return
    if (deleteCurrentSelection()) event.preventDefault()
  })

  let handlingClose = false
  bridge.onBeforeClose?.((runCount, watchCount = 0) => {
    store.safe(async () => {
      if (handlingClose) return
      handlingClose = true
      try { await tabsApi.handleWindowBeforeClose(runCount, watchCount) }
      finally { handlingClose = false }
    })()
  })

  initAppMenu($("app-menu")!, (popup) => {
    const onDashboard = store.activeView === "dashboard" || !store.activeTab || !store.doc
    const setMenuDisabled = (el: HTMLElement | null, disabled: boolean) => {
      if (!el) return
      el.dataset.menuDisabled = String(disabled)
      el.setAttribute("aria-disabled", String(disabled))
    }
    if (popup.id === "file-menu") {
      void tabsApi.refreshRecentFiles()
      for (const id of ["import-files", "export", "save-as"]) setMenuDisabled($(id), onDashboard)
    }
    if (popup.id === "edit-menu") {
      const canEdit = !onDashboard && !store.locked
      const hasNodes = !onDashboard && Boolean(store.graph?.nodes.length)
      const hasSel = !onDashboard && (store.selectedNodes.size > 0 || Boolean(store.selected))
      const hasDeletable = canEdit && (hasSel || store.selectedEdge >= 0 || Boolean(store.selectedVariable) || Boolean(store.selectedSubgraph))
      const hasClip = canEdit && Boolean(store.clipboard?.nodes?.length)
      for (const btn of popup.querySelectorAll<HTMLElement>("[data-menu-action]")) setMenuDisabled(btn, onDashboard)
      setMenuDisabled($("menu-select-all"), !hasNodes)
      setMenuDisabled($("menu-copy"), !hasSel)
      setMenuDisabled($("menu-cut"), !(canEdit && hasSel))
      setMenuDisabled($("menu-paste"), !hasClip)
      setMenuDisabled($("menu-duplicate"), !(canEdit && hasSel))
      setMenuDisabled($("menu-delete"), !hasDeletable)
      setMenuDisabled($("menu-collapse-subgraph"), !(canEdit && hasSel))
    }
    if (popup.id === "run-menu") setMenuDisabled($("evolution"), onDashboard)
    if (popup.id === "view-menu" || popup.id === "run-menu") {
      for (const btn of popup.querySelectorAll<HTMLElement>("[data-menu-action]")) {
        const allowOnDashboard = btn.dataset.menuAction === "toggle-auto-hide-wires"
        setMenuDisabled(btn, onDashboard && !allowOnDashboard)
      }
    }
  })
  initDocks(store)
  inspector.renderCatalog()
  await externalSync.syncOpenTabs()
  render()
  tabsApi.selectDashboard()
  for (const tab of store.tabs) {
    void store.restoreTabRunCache(tab).then((hydrated) => {
      if (hydrated && tab === store.activeTab && store.activeView === "editor") render()
    })
  }
  store.saveGraph(true)
}

mount().catch((error) => {
  const message = document.getElementById("toast")
  if (message) {
    message.textContent = (error as Error).message
    message.hidden = false
  }
})
