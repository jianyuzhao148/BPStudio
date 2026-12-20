import { $, icon, escapeHtml } from "./icons"
import type { BlueprintDoc, NodeInstance, StudioStore, StudioTab } from "./types"

function normalizeDoc(doc: BlueprintDoc): BlueprintDoc {
  doc.subgraphs ??= []
  doc.variables ??= []
  doc.comments ??= []
  return doc
}

function findNodeInDoc(doc: BlueprintDoc | null | undefined, nodeId: string, scopeId = ""): NodeInstance | null {
  const scope = scopeId
    ? (doc?.subgraphs ?? []).find((sg) => sg.id === scopeId)
    : doc
  return scope?.nodes?.find((node) => node.id === nodeId) ?? null
}

function pruneTabRuntimeState(tab: StudioTab, doc: BlueprintDoc): void {
  if (Array.isArray(tab.subgraphStack)) {
    const valid: string[] = []
    for (const sgId of tab.subgraphStack) {
      if ((doc.subgraphs ?? []).some((sg) => sg.id === sgId)) valid.push(sgId)
      else break
    }
    tab.subgraphStack = valid
  }
  if (tab.pinnedOutputs?.size) {
    for (const [pinKey, entry] of [...tab.pinnedOutputs.entries()]) {
      const scopeId = entry?.subgraphId ?? ""
      const nodeId = entry?.nodeId ?? (scopeId ? pinKey.slice(scopeId.length + 1) : pinKey)
      const node = findNodeInDoc(doc, nodeId, scopeId)
      if (!node || (entry?.typeId && node.typeId !== entry.typeId)) {
        tab.pinnedOutputs.delete(pinKey)
      }
    }
  }
}

export interface ExternalSyncCallbacks {
  render?: () => void
  renderReviewBar?: () => void
  onAuditStateChange?: () => void
  onBackgroundChange?: () => void
  onRecentFilesStale?: () => void
  onForceSave?: (tab: StudioTab) => Promise<void>
  onSaveAs?: (tab: StudioTab) => Promise<void>
}

export interface ExternalSyncApi {
  applyReloadedDoc: (tab: StudioTab | null | undefined, rawDoc: BlueprintDoc | null | undefined, options?: {
    pushHistory?: boolean
    silent?: boolean
    sourceLabel?: string
    persistWatch?: boolean
  }) => { changed: boolean }
  handleExternalEvent: (event: Record<string, unknown>) => void
  reloadTabFromDisk: (tab: StudioTab | null | undefined, opts?: { confirmDirty?: boolean; silent?: boolean }) => Promise<boolean>
  handleProjectRefresh: (tab: StudioTab | null | undefined, project: Record<string, unknown> | null | undefined) => void
  handleRunFinished: (tab: StudioTab | null | undefined) => void
  handleSaveConflict: (tab: StudioTab | null | undefined) => Promise<void>
  syncOpenTabs: () => Promise<void>
  renderBanner: () => void
}

export function createExternalSync(
  store: StudioStore,
  canvas: { clearMediaCache?: () => void; resetConnection?: () => void } | null,
  dialogs: { confirmReloadDirtyTab?: (name: string) => Promise<string> } | null,
  callbacks: ExternalSyncCallbacks = {},
): ExternalSyncApi {
  const deferredByTab = new Map<string, Record<string, unknown>>()
  let dragFlushBound = false
  const isTabRunning = (tabId: string) => typeof store.isTabRunning === "function"
    ? store.isTabRunning(tabId)
    : Boolean(store.runsByTab?.has(tabId))

  function scheduleDragFlush(): void {
    if (dragFlushBound || typeof window === "undefined") return
    dragFlushBound = true
    const flush = () => {
      dragFlushBound = false
      window.removeEventListener("pointerup", flush, true)
      window.removeEventListener("pointercancel", flush, true)
      setTimeout(() => {
        if (store.drag) {
          scheduleDragFlush()
          return
        }
        const pending = [...deferredByTab.values()]
        deferredByTab.clear()
        for (const event of pending) handleExternalEvent(event)
      }, 0)
    }
    window.addEventListener("pointerup", flush, true)
    window.addEventListener("pointercancel", flush, true)
  }

  async function resyncTriggerWatcher(tab: StudioTab): Promise<void> {
    if (!tab?.watchState?.watching) return
    try {
      if (store.hasTriggers(tab)) {
        tab.watchState = await store.bridge.startWatch?.(tab.id, tab.graph)
        store.log("已按最新蓝图自动更新后台触发监听", "info", tab)
      } else {
        tab.watchState = await store.bridge.stopWatch?.(tab.id)
        store.log("新版本蓝图不含触发器，已自动停止后台监听", "info", tab)
      }
      callbacks.onBackgroundChange?.()
      if (tab === store.activeTab && store.activeView === "editor") callbacks.render?.()
    } catch (error) {
      store.log("更新后台触发监听失败：" + (error?.message || String(error)), "warn", tab)
    }
  }

  function applyReloadedDoc(
    tab: StudioTab | null | undefined,
    rawDoc: BlueprintDoc | null | undefined,
    options: { pushHistory?: boolean; silent?: boolean; sourceLabel?: string; persistWatch?: boolean } = {},
  ): { changed: boolean } {
    if (!tab || !rawDoc || typeof rawDoc !== "object") return { changed: false }
    const {
      pushHistory = true,
      silent = false,
      sourceLabel = "外部修改",
      persistWatch = true,
    } = options
    const nextDoc = normalizeDoc(structuredClone(rawDoc))
    const beforeText = JSON.stringify(tab.graph)
    const afterText = JSON.stringify(nextDoc)
    const changed = beforeText !== afterText

    if (changed && pushHistory) {
      tab.history.push(beforeText)
      if (tab.history.length > 50) tab.history.shift()
      tab.redoHistory.length = 0
    }

    const prevLocked = tab.graph?.locked === true || tab.auditMode === true
    tab.graph = nextDoc
    tab.savedText = afterText
    tab.externalChange = null
    if (nextDoc.locked === true) tab.auditMode = true
    pruneTabRuntimeState(tab, nextDoc)

    if (tab === store.activeTab) {
      const prevSelected = [...(store.selectedNodes ?? [])]
      const prevSelectedVar = store.selectedVariable
      const prevSelectedSg = store.selectedSubgraph
      store.doc = nextDoc
      store.auditMode = tab.graph.locked === true ? true : tab.auditMode === true
      tab.auditMode = store.auditMode
      const nextLocked = store.auditMode === true || store.doc.locked === true
      if (nextLocked !== prevLocked) store.libraryOpen = !store.auditMode
      callbacks.onAuditStateChange?.()
      store.syncScope()
      const surviving = prevSelected.filter((id) => store.getNode(id))
      if (surviving.length) store.setSelection(surviving)
      else if (prevSelected.length) store.setSelection([])
      store.selectedVariable = prevSelectedVar && store.getVariable(prevSelectedVar) ? prevSelectedVar : null
      store.selectedSubgraph = prevSelectedSg && store.getSubgraph(prevSelectedSg) ? prevSelectedSg : null
      store.selectedEdge = -1
      canvas?.clearMediaCache?.()
      canvas?.resetConnection?.()
      if (store.activeView === "editor") {
        callbacks.render?.()
        callbacks.renderReviewBar?.()
      } else {
        callbacks.onBackgroundChange?.()
      }
    } else {
      const scopeId = tab.subgraphStack?.length ? tab.subgraphStack[tab.subgraphStack.length - 1] : ""
      if (tab.selected && !findNodeInDoc(nextDoc, tab.selected, scopeId)) {
        tab.selected = store.defaultSelectedNode(scopeId
          ? ((nextDoc.subgraphs ?? []).find((sg) => sg.id === scopeId) ?? null)
          : nextDoc)
      }
      const activeScope = scopeId ? (nextDoc.subgraphs ?? []).find((sg) => sg.id === scopeId) : nextDoc
      if (tab.selectedVariable && !(activeScope?.variables ?? []).some((v) => v.id === tab.selectedVariable)) {
        tab.selectedVariable = null
      }
      if (tab.selectedSubgraph && !(nextDoc.subgraphs ?? []).some((sg) => sg.id === tab.selectedSubgraph)) {
        tab.selectedSubgraph = null
      }
      tab.selectedEdge = -1
      callbacks.onBackgroundChange?.()
    }

    renderBanner()
    store.saveGraph(true)

    if (changed && !silent) {
      const label = store.tabName(tab)
      store.log("已从磁盘同步" + sourceLabel + "：" + label, "info", tab)
      store.toast("已同步" + sourceLabel + "：" + label)
    }

    if (changed && persistWatch && tab.watchState?.watching) {
      void resyncTriggerWatcher(tab)
    }

    return { changed }
  }

  function renderBanner(): void {
    const banner = typeof document !== "undefined" ? $("external-change-banner") : null
    if (!banner) return
    const tab = store.activeTab
    const notice = tab?.externalChange
    if (!tab || store.isChildRunView || !notice || notice.dismissed) {
      banner.hidden = true
      banner.className = "external-change-banner"
      banner.innerHTML = ""
      return
    }
    const fileLabel = tab.file ? (tab.file.split(/[\\/]/).pop() ?? store.tabName(tab)) : store.tabName(tab)
    let tone = "is-warn"
    let tag = "外部已修改"
    let text = ""
    let actions = ""

    if (notice.kind === "conflict") {
      tone = "is-warn"
      tag = "外部已修改"
      text = "磁盘上的「" + fileLabel + "」已被外部改动，当前标签仍有未保存编辑。"
      actions = '<button type="button" class="button primary small" data-ext-op="reload">加载磁盘版本</button>'
        + '<button type="button" class="button secondary small" data-ext-op="overwrite">覆盖磁盘文件</button>'
        + '<button type="button" class="button secondary small" data-ext-op="save-as">另存为…</button>'
    } else if (notice.kind === "deleted") {
      tone = "is-warn"
      tag = "文件已移除"
      text = "磁盘上的「" + fileLabel + "」已被外部删除或移动，画布内容仍保留在内存中。"
      actions = '<button type="button" class="button primary small" data-ext-op="overwrite">重新保存到原路径</button>'
        + '<button type="button" class="button secondary small" data-ext-op="save-as">另存为…</button>'
    } else if (notice.kind === "error") {
      tone = "is-error"
      tag = "解析失败"
      text = "磁盘上的「" + fileLabel + "」已修改，但脚本解析失败：" + (notice.message || "语法错误")
      actions = '<button type="button" class="button secondary small" data-ext-op="reload">重试加载</button>'
    } else if (notice.kind === "pending-run") {
      tone = "is-info"
      tag = "等待同步"
      text = "磁盘上的「" + fileLabel + "」已在外部修改，将在当前运行结束后自动重新加载。"
      actions = ""
    }

    banner.className = "external-change-banner " + tone
    banner.innerHTML = '<div class="external-change-left">'
      + '<span class="external-change-tag">' + escapeHtml(tag) + "</span>"
      + '<span class="external-change-text" title="' + escapeHtml(text) + '">' + escapeHtml(text) + "</span>"
      + "</div>"
      + '<div class="external-change-actions">'
      + actions
      + '<button type="button" class="icon-btn external-change-dismiss" data-ext-op="dismiss" aria-label="忽略提示" title="暂时忽略">'
      + icon("close") + "</button></div>"
    banner.hidden = false
  }

  function handleExternalEvent(event: Record<string, unknown>): void {
    const tabId = String(event?.tabId ?? "")
    if (!tabId) return
    const tab = store.tabs.find((item) => item.id === tabId)
    if (!tab) return
    if (tab === store.activeTab && store.drag) {
      deferredByTab.set(tab.id, event)
      scheduleDragFlush()
      return
    }

    const file = typeof event.file === "string" ? event.file : tab.file
    const revision = typeof event.revision === "number" ? event.revision : 0

    if (event.kind === "reverted") {
      if (tab.externalChange) {
        tab.externalChange = null
        renderBanner()
        callbacks.onBackgroundChange?.()
      }
      return
    }

    if (event.kind === "deleted") {
      tab.externalChange = { kind: "deleted", file, revision, dismissed: false }
      store.log("磁盘上的蓝图文件已被删除或移动：" + (file || store.tabName(tab)), "warn", tab)
      renderBanner()
      callbacks.onBackgroundChange?.()
      return
    }

    if (event.kind === "error") {
      const msg = String(event.message || "脚本解析失败")
      tab.externalChange = { kind: "error", file, message: msg, revision, dismissed: false }
      store.log("外部修改的蓝图脚本存在解析错误：" + (msg || "未知错误"), "warn", tab)
      renderBanner()
      callbacks.onBackgroundChange?.()
      return
    }

    if (event.kind !== "modified" || !event.doc) return

    const isDirty = store.dirty(tab)
    const isRunning = isTabRunning(tab.id)

    if (isDirty && event.hadBaseline === false && event.initial === true) {
      return
    }

    const digest = typeof event.digest === "string" ? event.digest : undefined
    if (!isDirty && !isRunning) {
      applyReloadedDoc(tab, event.doc as BlueprintDoc, {
        pushHistory: !event.initial,
        silent: Boolean(event.initial),
        sourceLabel: "外部修改",
      })
      if (digest) {
        void Promise.resolve(store.bridge.acknowledgeTabSync?.(tab.id, digest, revision)).catch(() => {})
      }
      callbacks.onRecentFilesStale?.()
      return
    }

    if (!isDirty && isRunning) {
      tab.externalChange = {
        kind: "pending-run",
        file,
        digest,
        revision,
        pendingAutoReload: true,
        dismissed: false,
      }
      store.log("检测到磁盘上的蓝图文件已在外部修改，将在当前运行结束后自动重新加载", "info", tab)
      renderBanner()
      callbacks.onBackgroundChange?.()
      return
    }

    tab.externalChange = { kind: "conflict", file, digest, revision, dismissed: false }
    store.log("磁盘上的蓝图文件已在外部修改，当前标签有未保存编辑", "warn", tab)
    renderBanner()
    callbacks.onBackgroundChange?.()
    if (tab === store.activeTab && store.activeView === "editor" && !event.initial) {
      store.toast("「" + store.tabName(tab) + "」已在外部修改，请在顶部提示条选择处理方式")
    }
  }

  async function reloadTabFromDisk(
    tab: StudioTab | null | undefined,
    { confirmDirty = false, silent = false } = {},
  ): Promise<boolean> {
    if (!tab) return false
    if (isTabRunning(tab.id)) {
      store.toast("请先停止此蓝图的运行再重新加载")
      return false
    }
    if (confirmDirty && store.dirty(tab)) {
      const choice = await dialogs?.confirmReloadDirtyTab?.(store.tabName(tab))
      if (choice !== "discard") return false
    }
    const res = await store.bridge.reloadTab?.(tab.id)
    if (!res?.ok) {
      const resFile = typeof res?.file === "string" ? res.file : tab.file
      if (res?.kind === "missing") {
        tab.externalChange = { kind: "deleted", file: resFile, revision: Date.now(), dismissed: false }
        renderBanner()
        callbacks.onBackgroundChange?.()
      } else if (res?.kind === "error") {
        tab.externalChange = { kind: "error", file: resFile, message: String(res.message ?? ""), revision: Date.now(), dismissed: false }
        renderBanner()
        callbacks.onBackgroundChange?.()
      }
      store.toast(String(res?.message || "无法从磁盘重新加载蓝图"))
      return false
    }
    if (typeof res.file === "string") tab.file = res.file
    const { changed } = applyReloadedDoc(tab, res.doc as BlueprintDoc, {
      pushHistory: true,
      silent,
      sourceLabel: "磁盘版本",
    })
    if (!changed && !silent) store.toast("当前蓝图已是磁盘最新版本")
    callbacks.onRecentFilesStale?.()
    return true
  }

  function handleProjectRefresh(tab: StudioTab | null | undefined, project: Record<string, unknown> | null | undefined): void {
    if (!tab || !project?.externallyModified || !project?.doc) return
    handleExternalEvent({
      tabId: tab.id,
      kind: "modified",
      file: project.file || tab.file,
      doc: project.doc,
      digest: project.diskDigest,
      hadBaseline: true,
      initial: false,
    })
  }

  function handleRunFinished(tab: StudioTab | null | undefined): void {
    if (!tab?.externalChange?.pendingAutoReload || isTabRunning(tab.id)) return
    if (!store.dirty(tab)) {
      void reloadTabFromDisk(tab, { confirmDirty: false, silent: false })
      return
    }
    tab.externalChange = {
      ...tab.externalChange,
      kind: "conflict",
      pendingAutoReload: false,
      dismissed: false,
    }
    renderBanner()
    callbacks.onBackgroundChange?.()
  }

  async function handleSaveConflict(tab: StudioTab | null | undefined): Promise<void> {
    if (!tab) return
    const events = await Promise.resolve(store.bridge.syncTabFiles?.([tab.id])).catch(() => [])
    if (Array.isArray(events) && events.length) {
      for (const event of events) handleExternalEvent({ ...event, initial: false })
      return
    }
    tab.externalChange = { kind: "conflict", file: tab.file, revision: Date.now(), dismissed: false }
    renderBanner()
    callbacks.onBackgroundChange?.()
  }

  async function syncOpenTabs(): Promise<void> {
    if (!store.bridge.syncTabFiles) return
    const ids = store.tabs.map((tab) => tab.id)
    const events = await Promise.resolve(store.bridge.syncTabFiles(ids)).catch(() => [])
    if (!Array.isArray(events)) return
    for (const event of events) handleExternalEvent(event)
  }

  const bannerEl = typeof document !== "undefined" ? $("external-change-banner") : null
  bannerEl?.addEventListener("click", store.safe(async (event: Event) => {
    const btn = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-ext-op]")
    const tab = store.activeTab
    if (!btn || !tab) return
    const op = btn.dataset.extOp
    if (op === "reload") {
      await reloadTabFromDisk(tab, { confirmDirty: false, silent: false })
    } else if (op === "overwrite") {
      await callbacks.onForceSave?.(tab)
    } else if (op === "save-as") {
      await callbacks.onSaveAs?.(tab)
    } else if (op === "dismiss") {
      if (tab.externalChange) tab.externalChange.dismissed = true
      renderBanner()
    }
  }))

  return {
    applyReloadedDoc,
    handleExternalEvent,
    reloadTabFromDisk,
    handleProjectRefresh,
    handleRunFinished,
    handleSaveConflict,
    syncOpenTabs,
    renderBanner,
  }
}
