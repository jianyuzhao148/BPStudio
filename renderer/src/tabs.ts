import { $, icon, escapeHtml } from "./icons"
import { copyPlainText } from "./docks"
import type { BlueprintDoc, GraphScope, NodeInstance, StudioStore, StudioTab } from "./types"

export interface TabsCanvasApi {
  resetConnection: () => void
  setView: () => void
  fit: () => void
  centerPoint: () => { x: number; y: number }
  clearMediaCache: () => void
}

export interface TabsDialogsApi {
  confirmUnsavedTab: (name: string) => Promise<string>
  confirmWindowClose: (dirtyCount: number, runCount: number, watchCount: number) => Promise<string>
}

export interface ProjectRef {
  tabId: string
  doc: BlueprintDoc
  file?: string | null
  dirty?: boolean
  externallyModified?: boolean
  [key: string]: unknown
}

export interface FileImportTargetContext {
  nodeId: string
  typeId: string
  subgraphStack?: string[]
}

export interface FileImportResult {
  projects?: ProjectRef[]
  nodes?: Array<{ typeId: string; config?: Record<string, unknown>; name?: string }>
  errors?: Array<string | { name?: string; message?: string; error?: string }>
  targetUpdate?: { config?: Record<string, unknown>; name?: string; count?: number } | null
}

export interface TabsCallbacks {
  render: () => void
  renderReviewBar?: () => void
  getDashboardBadgeCount?: () => number
  onLeaveEditor?: () => void
  onAuditStateChange?: () => void
  onShowDashboard?: () => void
  onDashboardChange?: () => void
  onExternalBannerChange?: () => void
  onProjectRefresh?: (tab: StudioTab, project: ProjectRef) => void
  onSaveConflict?: (tab: StudioTab) => Promise<void> | void
  onReloadTab?: (tab: StudioTab) => Promise<void> | void
}

export function createTabs(
  store: StudioStore,
  canvas: TabsCanvasApi,
  dialogs: TabsDialogsApi,
  callbacks: TabsCallbacks,
) {
  function updateHeader(): void {
    if (!store.activeTab || !store.doc) return
    const auditBtn = $("toggle-audit") as HTMLButtonElement | null
    if (auditBtn) auditBtn.disabled = Boolean(store.activeTab.saving)
    for (const id of [
      "auto-layout", "add-comment", "add-variable", "add-subgraph",
      "menu-cut", "menu-paste", "menu-duplicate", "menu-delete", "menu-collapse-subgraph",
    ]) {
      const btn = $(id) as HTMLButtonElement | null
      if (btn) btn.disabled = store.locked
    }
    const catalogEl = $("catalog")
    if (catalogEl) catalogEl.inert = store.locked
    const hintText = $("catalog-hint-text")
    if (hintText) {
      hintText.textContent = store.locked
        ? "白盒审阅视图已锁定（仅常量可编辑，Shift+A 解锁）"
        : "点击添加，或拖到画布"
    }
    const activeRuns = store.activeRunsForTab(store.activeTab.id)
    const runningHere = activeRuns.length > 0
    const pinCount = store.pinnedCount(store.activeTab)
    const clearPinsBtn = $("clear-pins") as HTMLButtonElement | null
    if (clearPinsBtn) {
      clearPinsBtn.hidden = pinCount === 0
      clearPinsBtn.disabled = runningHere
      clearPinsBtn.textContent = "清除锁定 (" + pinCount + ")"
    }
    const watchBtn = $("toggle-watch") as HTMLButtonElement | null
    if (watchBtn) {
      const hasTriggers = store.hasTriggers(store.activeTab)
      const watchState = store.activeTab.watchState ?? { watching: false, triggers: [] }
      const watching = Boolean(watchState.watching)
      watchBtn.hidden = !hasTriggers && !watching
      watchBtn.classList.toggle("active", watching)
      watchBtn.setAttribute("aria-pressed", String(watching))
      watchBtn.innerHTML = icon(watching ? "stop" : "radar") + (watching ? "监听中" : "开启监听")
      const details = (watchState.triggers ?? []).map((t) => t.label + "：" + (t.detail || t.state)).join("\n")
      watchBtn.title = watching
        ? ("点击停止后台监听" + (details ? "\n" + details : ""))
        : "开启当前蓝图的触发器自动监听（不影响随时手动运行）"
    }
    const primaryRun = store.getPrimaryTabRun(store.activeTab)
    const runLabel = runningHere
      ? (activeRuns.length > 1 && primaryRun ? ("停止 #" + primaryRun.seq) : "停止运行")
      : store.doc.demo ? "演示运行" : "运行蓝图"
    const runBtn = $("run") as HTMLButtonElement
    runBtn.innerHTML = icon(runningHere ? "stop" : "play") + runLabel
    const runMenu = $("run-menu-action")
    if (runMenu) runMenu.textContent = runLabel
    runBtn.disabled = false
    runBtn.title = activeRuns.length > 1
      ? ("当前有 " + activeRuns.length + " 个并发运行实例，可在画布顶部切换或全部停止")
      : ""
  }

  function syncViewVisibility(): void {
    const isDashboard = store.activeView === "dashboard"
    const dashEl = $("dashboard-view")
    const wsEl = document.querySelector<HTMLElement>(".workspace")
    if (dashEl) dashEl.hidden = !isDashboard
    if (wsEl) wsEl.hidden = isDashboard
  }

  function renderTabs(): void {
    const isDashboard = store.activeView === "dashboard"
    const activeCount = callbacks.getDashboardBadgeCount?.() ?? 0
    const dashboardTabHtml = '<div class="document-tab dashboard-tab' + (isDashboard ? " active" : "") + '">'
      + '<button type="button" class="document-select" role="tab" aria-selected="' + isDashboard
      + '" data-dashboard-tab="true" title="蓝图总览看板（正在执行 / 正在监听 / 正在定时）">'
      + icon("dashboard")
      + '<span class="document-tab-label">看板</span>'
      + (activeCount > 0 ? '<span class="dashboard-tab-badge" title="' + activeCount + ' 项活跃任务">' + activeCount + '</span>' : "")
      + '</button></div>'
    const docTabsHtml = store.tabs.map((tab) => {
      const label = escapeHtml(store.tabName(tab))
      const locked = tab.graph.locked === true || tab.auditMode === true
      const activeRuns = store.activeRunsForTab(tab.id)
      const running = activeRuns.length > 0
      const paused = activeRuns.some((r) => Boolean(r.activePause))
      const watching = Boolean(tab.watchState?.watching)
      const triggers = tab.watchState?.triggers ?? []
      const activeTriggers = watching ? triggers.filter((t) => t.state !== "idle") : []
      const hasEventWatch = activeTriggers.some((t) => t.kind !== "schedule")
      const hasScheduleWatch = activeTriggers.some((t) => t.kind === "schedule")
      const watchTitle = activeTriggers.length
        ? ("后台监听中：" + activeTriggers.map((t) => t.label || t.kind).join("、"))
        : "触发器监听中"
      const extNotice = tab.externalChange
      const extTitle = extNotice?.kind === "deleted"
        ? "磁盘文件已被外部删除或移动"
        : extNotice?.kind === "error"
          ? "磁盘上的外部修改存在脚本解析错误"
          : extNotice?.kind === "pending-run"
            ? "磁盘文件已更新，运行结束后自动重载"
            : "磁盘文件已在外部修改"
      const isSelected = !isDashboard && tab === store.activeTab
      return '<div class="document-tab' + (isSelected ? " active" : "") + '"><button type="button" class="document-select" role="tab" aria-selected="'
        + isSelected + '" data-tab-id="' + escapeHtml(tab.id) + '" title="' + escapeHtml(tab.file ?? store.tabName(tab)) + '">'
        + (locked ? '<span role="img" aria-label="已锁定" title="已锁定">' + icon("lock") + "</span>" : icon("file")) + '<span class="document-tab-label">' + label + '</span>'
        + (store.dirty(tab) ? '<i class="document-marker" title="未保存修改"></i>' : "")
        + (extNotice ? '<i class="document-marker external' + (extNotice.kind === "error" ? " is-error" : "") + '" title="' + escapeHtml(extTitle) + '"></i>' : "")
        + (paused ? '<i class="document-marker paused" title="等待人工核查"></i>'
          : running ? '<i class="document-marker running" title="' + (activeRuns.length > 1 ? activeRuns.length + ' 个并发运行中' : '正在运行') + '"></i>'
          : hasEventWatch ? '<i class="document-marker watching" title="' + escapeHtml(watchTitle) + '"></i>'
          : hasScheduleWatch ? '<i class="document-marker scheduled" title="' + escapeHtml(watchTitle) + '"></i>'
          : watching ? '<i class="document-marker watching" title="' + escapeHtml(watchTitle) + '"></i>' : "")
        + (activeRuns.length > 1 ? '<span class="tab-run-count" title="' + activeRuns.length + ' 个并发运行中">' + activeRuns.length + '</span>' : "") + '</button>'
        + '<button type="button" class="icon-btn" data-close-tab="' + escapeHtml(tab.id) + '" aria-label="关闭 ' + label + '" title="关闭标签">'
        + icon("close") + '</button></div>'
    }).join("")
    $("document-tabs")!.innerHTML = dashboardTabHtml + docTabsHtml
  }

  function captureTab(tab: StudioTab | null): void {
    if (!tab) return
    tab.viewsByScope ??= new Map()
    if (tab.view || store.view.x !== 0 || store.view.y !== 0 || store.view.scale !== 1) {
      tab.viewsByScope.set(store.scopeKey(), { ...store.view })
    }
    const logEl = $("log")!
    Object.assign(tab, {
      graph: store.doc,
      auditMode: store.auditMode === true,
      subgraphStack: [...store.subgraphStack],
      childRunStack: [...(store.childRunStack ?? [])],
      selected: store.selected,
      selectedVariable: store.selectedVariable,
      selectedSubgraph: store.selectedSubgraph,
      selectedEdge: store.selectedEdge,
      inspectorTab: store.inspectorTab,
      view: (tab.view || store.view.x !== 0 || store.view.y !== 0 || store.view.scale !== 1) ? { ...store.view } : null,
      logHtml: logEl.innerHTML,
      logOpen: !logEl.hidden,
    })
    if (tab.viewingRunId && tab.runInstances?.has(tab.viewingRunId)) {
      tab.runInstances.get(tab.viewingRunId)!.logHtml = tab.logHtml
    }
  }

  function bindActiveTab(tab: StudioTab) {
    store.activeTab = tab
    store.doc = tab.graph
    store.auditMode = tab.graph.locked === true ? true : tab.auditMode !== false
    tab.auditMode = store.auditMode
    store.libraryOpen = !store.auditMode
    callbacks.onAuditStateChange?.()
    store.subgraphStack = [...(tab.subgraphStack ?? [])]
    store.childRunStack = [...(tab.childRunStack ?? [])]
    store.syncScope()
    store.setSelection(tab.selected ? [tab.selected] : [])
    store.selectedVariable = tab.selectedVariable
    store.selectedSubgraph = tab.selectedSubgraph ?? null
    store.selectedEdge = tab.selectedEdge
    store.auditFilterTier = null
    store.hoveredNodeId = null
    store.expandedPinNodes?.clear()
    store.expandedBundles?.clear()
    store.inspectorTab = tab.inspectorTab
    store.nodeRuns = tab.nodeRuns
    store.edgeFlows = tab.edgeFlows
    store.activePause = tab.activePause
    store.history = tab.history
    store.redoHistory = tab.redoHistory
    const savedScopeView = tab.viewsByScope?.get(store.scopeKey())
    store.view = savedScopeView ? { ...savedScopeView } : (tab.view ? { ...tab.view } : { x: 0, y: 0, scale: 1 })
    canvas.resetConnection()
    const logEl = $("log")!
    logEl.innerHTML = tab.logHtml
    logEl.scrollTop = logEl.scrollHeight
    store.showConsole(tab.logOpen)
    store.paintStatus(...tab.status)
    return savedScopeView
  }

  function clearActiveTab(): void {
    store.activeTab = null
    store.doc = null
    store.graph = null
    store.subgraphStack = []
    store.activeSubgraph = null
    store.childRunStack = []
    store.activeChildRun = null
    store.setSelection([])
    store.selectedVariable = null
    store.selectedSubgraph = null
    store.selectedEdge = -1
    store.auditFilterTier = null
    store.hoveredNodeId = null
    store.expandedPinNodes?.clear()
    store.expandedBundles?.clear()
    store.nodeRuns = new Map()
    store.edgeFlows = new Map()
    store.activePause = null
    store.history = []
    store.redoHistory = []
    store.view = { x: 0, y: 0, scale: 1 }
    canvas.resetConnection()
    $("log")!.innerHTML = ""
    store.paintStatus("等待运行", "")
  }

  function selectDashboard(): void {
    closeTabMenu()
    if (store.activeView === "editor" && store.activeTab) captureTab(store.activeTab)
    callbacks.onLeaveEditor?.()
    store.activeView = "dashboard"
    document.body.classList.remove("library-open", "inspector-open")
    syncViewVisibility()
    renderTabs()
    callbacks.onShowDashboard?.()
    store.refreshExternalAudits()
  }

  function selectTab(tab: StudioTab | null | undefined): void {
    if (!tab) { selectDashboard(); return }
    const leavingDashboard = store.activeView !== "editor"
    if (!leavingDashboard && tab === store.activeTab) return
    if (!leavingDashboard && store.activeTab) captureTab(store.activeTab)
    store.activeView = "editor"
    syncViewVisibility()
    const savedScopeView = bindActiveTab(tab)
    if (leavingDashboard) store.refreshExternalAudits()
    canvas.setView()
    callbacks.render()
    callbacks.renderReviewBar?.()
    callbacks.onExternalBannerChange?.()
    if (!savedScopeView && !tab.view) canvas.fit()
    store.saveGraph()
    $("document-tabs")?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" })
  }

  function newTab(): void {
    let name = "未命名蓝图"
    let index = 1
    while (store.tabs.some((tab) => tab.graph.name === name)) name = "未命名蓝图 " + ++index
    const tab = store.makeTab(
      { formatVersion: 1, name, variables: [], nodes: [store.graphNode("start", "flow.start", 0, 0)], edges: [] },
      { auditMode: false },
    )
    store.tabs.push(tab)
    selectTab(tab)
  }

  function tabForProject(project: ProjectRef): StudioTab {
    const existing = store.tabs.find((tab) => tab.id === project.tabId)
    if (existing) {
      if (project.externallyModified && project.doc) {
        callbacks.onProjectRefresh?.(existing, project)
      }
      return existing
    }
    const tab = store.makeTab(project.doc, { id: project.tabId, file: project.file, dirty: project.dirty === true })
    store.tabs.push(tab)
    void store.restoreTabRunCache(tab).then((hydrated) => {
      if (hydrated && tab === store.activeTab) callbacks.render()
    })
    return tab
  }

  let recentRequest = 0

  async function refreshRecentFiles(): Promise<void> {
    const request = ++recentRequest
    const list = $("recent-files")!
    const empty = document.createElement("div")
    empty.className = "app-menu-empty"
    empty.textContent = "正在检查…"
    list.replaceChildren(empty)
    const entries = await Promise.resolve(store.bridge.recentFiles()).catch(() => null)
    if (request !== recentRequest) return
    if (!entries?.length) {
      empty.textContent = entries ? "暂无记录" : "暂时无法读取最近文件"
      return
    }
    const rows = entries.map(({ id, name, detail, file }) => {
      const button = document.createElement("button")
      button.type = "button"
      button.setAttribute("role", "menuitem")
      button.tabIndex = -1
      button.title = detail ?? file ?? name
      button.innerHTML = icon("file")
      const label = document.createElement("span")
      label.className = "recent-file-name"
      label.textContent = name
      button.append(label)
      button.onclick = store.safe(() => openTab(id))
      return button
    })
    list.replaceChildren(...rows)
  }

  async function openTab(recentId?: string): Promise<void> {
    const id = crypto.randomUUID()
    const project = (recentId ? await store.bridge.openRecent(id, recentId) : await store.bridge.open(id)) as ProjectRef | null
    if (project) {
      selectTab(tabForProject(project))
      void refreshRecentFiles()
    }
  }

  async function openBlueprintSource(filePath: string, fallbackDoc?: BlueprintDoc | null, sourceTabId?: string | null): Promise<void> {
    const id = crypto.randomUUID()
    const project = (await store.bridge.openBlueprintPath?.(id, filePath, fallbackDoc, sourceTabId)) as unknown as ProjectRef | null
    if (project) {
      selectTab(tabForProject(project))
      void refreshRecentFiles()
    }
  }

  function resolveGraphScope(doc: BlueprintDoc | null, subgraphStack?: string[]): GraphScope | null {
    if (!doc) return null
    const stack = Array.isArray(subgraphStack) ? subgraphStack : []
    if (!stack.length) return doc
    const sgId = stack[stack.length - 1]
    return (doc.subgraphs ?? []).find((sg) => sg.id === sgId) ?? null
  }

  function applyFileImport(
    tab: StudioTab | null,
    point: { x: number; y: number },
    result: FileImportResult | Record<string, unknown> | null,
    targetContext: FileImportTargetContext | null = null,
  ): void {
    if (!result) return
    const { projects = [], nodes = [], errors = [], targetUpdate = null } = result as FileImportResult
    const isOpen = Boolean(tab) && store.tabs.includes(tab!)
    const readOnlyChildRun = tab === store.activeTab && store.isChildRunView
    const locked = readOnlyChildRun || tab?.graph?.locked === true || tab?.auditMode === true
    const targetDoc = isOpen && tab ? (tab === store.activeTab ? store.doc : tab.graph) : null
    const before = targetDoc ? JSON.stringify(targetDoc) : null

    let updatedTargetNode: NodeInstance | null = null
    if (targetUpdate && targetContext && isOpen && !readOnlyChildRun && targetDoc) {
      const targetScope = resolveGraphScope(targetDoc, targetContext.subgraphStack)
      const candidate = targetScope?.nodes?.find((node) => node.id === targetContext.nodeId && node.typeId === targetContext.typeId) ?? null
      const canEditTarget = Boolean(candidate) && (!locked || store.specOf(candidate)?.editableWhenLocked === true)
      if (canEditTarget && candidate) {
        candidate.config = { ...(candidate.config ?? {}), ...(targetUpdate.config ?? {}) }
        if (typeof targetUpdate.name === "string" && targetUpdate.name) candidate.name = targetUpdate.name
        updatedTargetNode = candidate
      }
    }

    let imported: NodeInstance[] = []
    if (nodes.length && isOpen && !locked && targetDoc && tab) {
      const targetScope = targetContext?.subgraphStack?.length
        ? (resolveGraphScope(targetDoc, targetContext.subgraphStack) ?? targetDoc)
        : (tab === store.activeTab ? (store.graph ?? targetDoc) : tab.graph)
      imported = nodes.map(({ typeId, config, name }, index) => store.graphNode(
        crypto.randomUUID(), typeId, Math.round(point.x + Math.floor(index / 3) * 250),
        Math.round(point.y + index % 3 * 244), config, name,
      ))
      targetScope.nodes.push(...imported)
    }

    if ((updatedTargetNode || imported.length) && tab) {
      if (before !== null && JSON.stringify(targetDoc) !== before) {
        store.checkpoint(before, tab)
      }
      const focusId = updatedTargetNode ? updatedTargetNode.id : imported[0].id
      if (tab === store.activeTab) {
        if (updatedTargetNode) canvas.clearMediaCache()
        if (store.getNode(focusId)) {
          store.setSelection([focusId])
          store.selectedVariable = null
          store.selectedSubgraph = null
          store.selectedEdge = -1
          store.inspectorTab = "properties"
        }
        callbacks.render()
      } else {
        Object.assign(tab, { selected: focusId, selectedVariable: null, selectedSubgraph: null, selectedEdge: -1, inspectorTab: "properties" })
      }
    }
    if (errors.length) {
      const logTab = isOpen ? tab : store.activeTab
      if (logTab) {
        for (const item of errors) {
          const text = typeof item === "string"
            ? item
            : [item?.name, item?.message || item?.error].filter(Boolean).join(" · ") || String(item)
          store.log(text, "error", logTab)
        }
        if (logTab === store.activeTab) store.showConsole(true)
        else logTab.logOpen = true
      }
    }
    const opened = projects.map(tabForProject)
    if (opened.length && (!tab || (!nodes.length && !updatedTargetNode) || locked) && store.activeTab === tab) selectTab(opened.at(-1))
    store.saveGraph(true)
    const targetSummary = updatedTargetNode && targetUpdate
      ? ((Number(targetUpdate.count) || 1) > 1
        ? ("「" + store.nodeName(updatedTargetNode) + "」已接收 " + targetUpdate.count + " 个文件")
        : ("「" + store.nodeName(updatedTargetNode) + "」已接收文件"))
      : (targetUpdate
        ? (!tab ? "请先打开或新建蓝图再导入资源文件"
          : readOnlyChildRun ? "子蓝图执行轨迹为只读视图，未修改节点"
            : locked ? "白盒审阅视图已锁定，未修改节点（按 Shift+A 解锁）"
              : isOpen ? "目标节点已不存在" : "目标蓝图已关闭")
        : "")
    const summary = [
      opened.length ? "已打开 " + new Set(opened).size + " 个蓝图" : "",
      targetSummary,
      nodes.length ? !tab ? "请先打开或新建蓝图再导入资源文件"
        : readOnlyChildRun ? "子蓝图执行轨迹为只读视图，未添加节点"
          : locked ? "白盒审阅视图已锁定，未添加节点（按 Shift+A 解锁）"
            : isOpen ? "已添加 " + nodes.length + " 个节点" : "目标蓝图已关闭" : "",
      errors.length ? errors.length + " 个文件导入失败" : "",
    ].filter(Boolean)
    if (summary.length) store.toast(summary.join(" · "))
  }

  async function saveTab(tab: StudioTab | null, saveAs = false, options: Record<string, unknown> = {}): Promise<boolean> {
    if (!tab || tab.saving) return false
    const snapshot = structuredClone(tab.graph)
    tab.saving = true
    const auditBtn = $("toggle-audit") as HTMLButtonElement | null
    if (tab === store.activeTab && auditBtn) auditBtn.disabled = true
    try {
      const project = (await store.bridge.save(tab.id, snapshot, saveAs, options)) as { file?: string | null } | null
      if (!project) return false
      const prevFile = tab.file
      tab.file = project.file
      tab.savedText = JSON.stringify(snapshot)
      tab.externalChange = null
      store.saveGraph(true)
      updateHeader()
      renderTabs()
      if (tab === store.activeTab && tab.file !== prevFile) void store.refreshGraphPorts(true)
      callbacks.onExternalBannerChange?.()
      void refreshRecentFiles()
      store.toast("已保存 " + store.tabName(tab))
      return true
    } catch (error) {
      if (!saveAs && !options?.force && /外部改动/.test((error as Error)?.message || "")) {
        void callbacks.onSaveConflict?.(tab)
      }
      throw error
    } finally {
      tab.saving = false
      if (tab === store.activeTab && auditBtn) auditBtn.disabled = false
    }
  }

  function duplicateTab(sourceTab: StudioTab | null): void {
    if (!sourceTab) return
    if (sourceTab === store.activeTab) captureTab(sourceTab)
    const copy = structuredClone(sourceTab.graph)
    const baseName = store.tabName(sourceTab) + " 副本"
    let name = baseName
    let index = 2
    while (store.tabs.some((tab) => store.tabName(tab) === name || tab.graph?.name === name)) {
      name = baseName + " " + index++
    }
    copy.name = name
    const created = store.makeTab(copy, {
      dirty: true,
      auditMode: copy.locked === true ? true : Boolean(sourceTab.auditMode),
    })
    const insertAt = store.tabs.indexOf(sourceTab)
    if (insertAt >= 0) store.tabs.splice(insertAt + 1, 0, created)
    else store.tabs.push(created)
    selectTab(created)
    store.toast("已创建副本标签「" + name + "」")
  }

  async function closeTabsBatch(targets: StudioTab[]): Promise<void> {
    let skippedRunning = 0
    for (const tab of [...targets]) {
      if (!store.tabs.includes(tab)) continue
      if (store.isTabRunning(tab.id)) {
        skippedRunning++
        continue
      }
      await closeTab(tab)
      if (store.tabs.includes(tab)) break
    }
    if (skippedRunning > 0) {
      store.toast("已跳过 " + skippedRunning + " 个正在运行的标签")
    }
  }

  let tabMenuTargetId: string | null = null

  function closeTabMenu(): void {
    const menu = $("tab-context-menu")
    if (menu) menu.hidden = true
    tabMenuTargetId = null
    for (const el of $("document-tabs")!.querySelectorAll(".document-tab.context-target")) {
      el.classList.remove("context-target")
    }
  }

  function openTabMenu(tab: StudioTab, clientX: number, clientY: number): void {
    const menu = $("tab-context-menu")
    if (!menu || !tab) return
    closeTabMenu()
    tabMenuTargetId = tab.id
    const tabEl = $("document-tabs")!.querySelector('[data-tab-id="' + CSS.escape(tab.id) + '"]')?.closest(".document-tab")
    tabEl?.classList.add("context-target")

    const index = store.tabs.indexOf(tab)
    const isDesktop = store.bridge.platform === "desktop"
    const hasPath = Boolean(tab.file)
    const canReveal = isDesktop && hasPath
    const revealDisabledReason = !isDesktop
      ? "Web 浏览器无法直接打开系统文件管理器，请使用桌面版"
      : "该蓝图尚未保存为本地文件，请先保存后再打开"
    const running = store.isTabRunning(tab.id)
    const canReload = isDesktop && Boolean(tab.file) && !running
    const reloadDisabledReason = !isDesktop
      ? "Web 浏览器不支持直接重载本地磁盘文件，请重新打开该文件"
      : running
        ? "请先停止此蓝图的运行"
        : "该蓝图尚未保存为本地文件"
    const hasOthers = store.tabs.length > 1
    const hasRight = index >= 0 && index < store.tabs.length - 1
    const hasSavedClean = store.tabs.some((t) => !store.dirty(t) && !store.isTabRunning(t.id))

    const item = (
      op: string,
      label: string,
      { glyph = "", disabled = false, reason = "", kbd = "" } = {},
    ) =>
      '<button type="button" role="menuitem" tabindex="-1" data-tab-op="' + op + '"'
      + (disabled ? ' aria-disabled="true"' : "")
      + (reason ? ' data-disabled-reason="' + escapeHtml(reason) + '" title="' + escapeHtml(reason) + '"' : "")
      + '>' + (glyph ? icon(glyph) : '<span class="menu-item-spacer" aria-hidden="true"></span>')
      + '<span>' + escapeHtml(label) + '</span>'
      + (kbd ? '<kbd aria-hidden="true">' + escapeHtml(kbd) + '</kbd>' : "") + '</button>'

    menu.innerHTML = [
      item("reveal-file", "在默认文件管理器中打开", {
        glyph: "folder",
        disabled: !canReveal,
        reason: canReveal ? (tab.file ?? "") : revealDisabledReason,
      }),
      item("copy-path", "复制文件路径", {
        glyph: "copy",
        disabled: !hasPath,
        reason: hasPath ? (tab.file ?? "") : "该蓝图尚未保存，暂无文件路径",
      }),
      item("reload-disk", "从磁盘重新加载", {
        glyph: "refresh",
        disabled: !canReload,
        reason: canReload ? ("重新读取 " + tab.file) : reloadDisabledReason,
      }),
      '<div role="separator"></div>',
      item("save", "保存", { glyph: "save", kbd: tab === store.activeTab ? "Ctrl+S" : "" }),
      item("save-as", "另存为…", { glyph: "file", kbd: tab === store.activeTab ? "Ctrl+Shift+S" : "" }),
      item("duplicate", "复制副本标签", { glyph: "plus" }),
      '<div role="separator"></div>',
      item("close", "关闭", {
        glyph: "close",
        disabled: running,
        reason: running ? "请先停止此蓝图的运行" : "",
        kbd: tab === store.activeTab ? "Ctrl+W" : "",
      }),
      item("close-others", "关闭其他标签", { disabled: !hasOthers }),
      item("close-right", "关闭右侧标签", { disabled: !hasRight }),
      item("close-saved", "关闭已保存的标签", { disabled: !hasSavedClean }),
    ].join("")

    menu.hidden = false
    const rect = menu.getBoundingClientRect()
    const pad = 8
    const left = Math.max(pad, Math.min(clientX, window.innerWidth - rect.width - pad))
    const top = Math.max(pad, Math.min(clientY, window.innerHeight - rect.height - pad))
    menu.style.left = left + "px"
    menu.style.top = top + "px"
    menu.focus({ preventScroll: true })
  }

  async function closeTab(tab: StudioTab | null | undefined): Promise<void> {
    if (!tab || tab.saving) return
    if (store.isTabRunning(tab.id)) throw new Error("请先停止此蓝图的运行")
    if (store.dirty(tab)) {
      const choice = await dialogs.confirmUnsavedTab(store.tabName(tab))
      if (choice === "cancel") return
      if (choice === "save" && (!await saveTab(tab) || store.dirty(tab))) return
    }
    await store.bridge.forget(tab.id)
    const index = store.tabs.indexOf(tab)
    if (index < 0) return
    store.tabs.splice(index, 1)
    if (tab === store.activeTab) {
      if (store.tabs.length) {
        const nextTab = store.tabs[Math.min(index, store.tabs.length - 1)]
        if (store.activeView === "dashboard") {
          bindActiveTab(nextTab)
          store.saveGraph(true)
          renderTabs()
          callbacks.onDashboardChange?.()
        } else {
          selectTab(nextTab)
        }
      } else {
        clearActiveTab()
        selectDashboard()
        store.saveGraph(true)
      }
    } else {
      store.saveGraph(true)
      renderTabs()
      callbacks.onDashboardChange?.()
    }
  }

  async function handleWindowBeforeClose(runCount: number, watchCount = 0): Promise<void> {
    const dirtyTabs = store.tabs.filter(store.dirty)
    if (!dirtyTabs.length && !runCount && !watchCount) {
      await store.flushDraftSave()
      await store.bridge.allowClose?.()
      return
    }
    const choice = await dialogs.confirmWindowClose(dirtyTabs.length, runCount, watchCount)
    if (choice === "tray") {
      await store.bridge.hideToTray?.()
      return
    }
    if (choice !== "discard" && choice !== "save") return
    if (choice === "save") {
      for (const tab of dirtyTabs) {
        selectTab(tab)
        if (!await saveTab(tab) || store.dirty(tab)) return
      }
    }
    await store.flushDraftSave()
    await store.bridge.allowClose?.()
  }

  $("document-tabs")!.addEventListener("click", (event) => {
    closeTabMenu()
    const target = event.target as HTMLElement | null
    const dash = target?.closest("[data-dashboard-tab]")
    if (dash) { selectDashboard(); return }
    const close = target?.closest<HTMLElement>("[data-close-tab]")
    const select = target?.closest<HTMLElement>("[data-tab-id]")
    if (close) store.safe(() => closeTab(store.tabs.find((tab) => tab.id === close.dataset.closeTab)))()
    else if (select) selectTab(store.tabs.find((tab) => tab.id === select.dataset.tabId))
  })
  $("document-tabs")!.addEventListener("contextmenu", (event) => {
    const target = event.target as HTMLElement | null
    const tabEl = target?.closest(".document-tab")
    const tabId = tabEl?.querySelector<HTMLElement>("[data-tab-id]")?.dataset.tabId
    const tab = tabId && store.tabs.find((item) => item.id === tabId)
    if (!tab) return
    event.preventDefault()
    openTabMenu(tab, event.clientX, event.clientY)
  })
  $("document-tabs")!.addEventListener("scroll", closeTabMenu)

  $("tab-context-menu")?.addEventListener("click", store.safe(async (event: Event) => {
    const target = event.target as HTMLElement | null
    const btn = target?.closest<HTMLElement>("[data-tab-op]")
    if (!btn) return
    const tab = store.tabs.find((item) => item.id === tabMenuTargetId)
    const op = btn.dataset.tabOp
    const disabled = btn.getAttribute("aria-disabled") === "true"
    const reason = btn.dataset.disabledReason || ""
    closeTabMenu()
    if (!tab) return
    if (disabled) {
      if (reason) store.toast(reason)
      return
    }
    if (op === "reveal-file") {
      const res = await store.bridge.revealTabFile?.(tab.id)
      if (res && !res.ok) store.toast(res.message || "无法在文件管理器中打开")
    } else if (op === "copy-path") {
      const targetPath = tab.file
      if (targetPath && await copyPlainText(targetPath)) store.toast("已复制路径：" + targetPath)
      else store.toast("复制路径失败")
    } else if (op === "reload-disk") {
      await callbacks.onReloadTab?.(tab)
    } else if (op === "save") {
      await saveTab(tab, false)
    } else if (op === "save-as") {
      await saveTab(tab, true)
    } else if (op === "duplicate") {
      duplicateTab(tab)
    } else if (op === "close") {
      await closeTab(tab)
    } else if (op === "close-others") {
      await closeTabsBatch(store.tabs.filter((item) => item !== tab))
    } else if (op === "close-right") {
      const idx = store.tabs.indexOf(tab)
      if (idx >= 0) await closeTabsBatch(store.tabs.slice(idx + 1))
    } else if (op === "close-saved") {
      await closeTabsBatch(store.tabs.filter((item) => !store.dirty(item)))
    }
  }))
  $("tab-context-menu")?.addEventListener("keydown", (event) => {
    const menu = $("tab-context-menu")
    if (!menu || menu.hidden) return
    const items = [...menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')]
    const current = items.indexOf(document.activeElement as HTMLButtonElement)
    if (event.key === "Escape") {
      event.preventDefault()
      closeTabMenu()
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      const delta = event.key === "ArrowDown" ? 1 : -1
      const next = (current + delta + items.length) % items.length
      items[next]?.focus()
    }
  })
  document.addEventListener("pointerdown", (event) => {
    const menu = $("tab-context-menu")
    if (menu && !menu.hidden && !menu.contains(event.target as Node | null)) closeTabMenu()
  })
  window.addEventListener("blur", closeTabMenu)
  window.addEventListener("resize", closeTabMenu)
  $("new")!.onclick = $("new-tab")!.onclick = newTab
  $("open")!.onclick = store.safe(() => openTab())
  $("import-files")!.onclick = store.safe(async () => {
    const tab = store.activeTab
    if (!tab) return
    const point = canvas.centerPoint()
    applyFileImport(tab, point, await store.bridge.pickImportFiles(tab.id))
  })
  $("export")!.onclick = store.safe(async () => { if (store.activeTab) await saveTab(store.activeTab) })
  $("save-as")!.onclick = store.safe(async () => { if (store.activeTab) await saveTab(store.activeTab, true) })

  return {
    updateHeader,
    renderTabs,
    selectDashboard,
    selectTab,
    newTab,
    openTab,
    openBlueprintSource,
    refreshRecentFiles,
    saveTab,
    closeTab,
    applyFileImport,
    handleWindowBeforeClose,
  }
}
