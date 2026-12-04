"use strict"
import { $, icon } from "./icons.js"
import { createStore } from "./state.js"
import { createCanvas } from "./canvas.js"
import { createDialogs } from "./dialogs.js"
import { createTraceView } from "./trace-view.js"
import { createInspector } from "./inspector.js"
import { createRuntime } from "./runtime.js"
import { createTabs } from "./tabs.js"
import { initDocks, copyPlainText, extractConsoleText } from "./docks.js"
import { initAppMenu } from "./app-menu.js"

async function mount() {
  const bridge = window.blueprint
  if (!bridge) throw new Error("请从桌面应用或受支持的浏览器启动 BP Studio")
  const catalogData = await bridge.catalog()
  const portsSdk = window.blueprintPorts
  const store = createStore(bridge, catalogData, portsSdk)
  try { store.settingsSnapshot = await bridge.settings() } catch {}

  const staticIcons = {
    "search-icon": "search", "library-hint-icon": "cursor",
    "canvas-icon": "grid", "console-icon": "console", "console-chevron": "chevron",
    undo: "undo", redo: "redo", fit: "fit", "copy-console": "copy", clear: "clear",
    "auto-layout": "layout", "add-comment": "comment", "toggle-snap": "snap",
    "zoom-in": "plus", "zoom-out": "minus", "toggle-library": "list",
    "toggle-inspector": "grid", "close-library": "close", "close-inspector": "close",
    "new-tab": "plus", "add-variable": "plus", "add-subgraph": "plus",
  }
  for (const [id, glyph] of Object.entries(staticIcons)) {
    if ($(id)) $(id).innerHTML = icon(glyph)
  }

  const paletteStyle = document.createElement("style")
  function syncWirePalette() {
    paletteStyle.textContent = Object.values(store.wireTypes)
      .filter(([slug, , color]) => /^[a-z0-9-]+$/.test(slug) && /^#[a-f0-9]{6}$/i.test(color))
      .map(([slug, , color]) => ".wire-type-" + slug + "{--wire-color:" + color + "}")
      .join("")
  }
  syncWirePalette()
  document.head.append(paletteStyle)

  const session = await store.readSession()
  store.tabs = session.tabs
  store.activeTab = store.tabs.find(({ id }) => id === session.activeId) ?? store.tabs[0]
  store.doc = store.activeTab.graph
  store.subgraphStack = [...(store.activeTab.subgraphStack ?? [])]
  store.syncScope()
  store.setSelection(store.activeTab.selected ? [store.activeTab.selected] : [])
  store.nodeRuns = store.activeTab.nodeRuns
  store.edgeFlows = store.activeTab.edgeFlows
  store.history = store.activeTab.history
  store.redoHistory = store.activeTab.redoHistory

  let canvas
  let dialogs
  let inspector
  let tabsApi
  let runtimeApi

  function render() {
    tabsApi.updateHeader()
    tabsApi.renderTabs()
    inspector.renderVariableList()
    inspector.renderSubgraphList()
    canvas.renderNodes()
    inspector.renderInspector()
    store.syncHistory()
  }

  function enterSubgraphScope(sgId) {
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

  function exitSubgraphScope(depth) {
    const res = store.exitToDepth(depth)
    if (res.unchanged) return
    canvas.resetConnection()
    canvas.setView()
    render()
    if (!res.restored) canvas.fit()
  }

  function toggleNodePin(nodeId) {
    if (store.runsByTab.has(store.activeTab.id)) {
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
        store.toast(res.reason)
        return
      }
      store.toast("已锁定「" + store.nodeName(node) + "」的输出缓存，下次运行时跳过此节点")
    }
    render()
  }

  canvas = createCanvas(store, {
    render,
    onRunNode: (id, mode) => runtimeApi.runNode(id, mode),
    onTogglePin: toggleNodePin,
    onSelectChange: () => {
      inspector.renderVariableList()
      inspector.renderSubgraphList()
      inspector.renderInspector()
    },
    onProgressRefresh: (node) => inspector.refreshProgressPanel(node),
    onConfigChange: (node, id) => inspector.syncConfigControl(node, id),
    onOpenSubgraph: (node) => {
      const id = node?.config?.subgraphId
      if (!id || !store.getSubgraph(id)) {
        store.toast("请先在右侧属性面板选择要调用的子蓝图")
        return
      }
      enterSubgraphScope(id)
    },
    onExitSubgraph: exitSubgraphScope,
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
  const traceView = createTraceView(store)
  inspector = createInspector(store, canvas, dialogs, traceView, { render, onRunNode: (id, mode) => runtimeApi.runNode(id, mode), onRetryFailed: (id) => runtimeApi.retryFailedBatch(id), onTogglePin: toggleNodePin, onEnterSubgraph: enterSubgraphScope })
  tabsApi = createTabs(store, canvas, dialogs, {
    render,
    renderReviewBar: () => runtimeApi?.renderReviewBar(),
  })
  runtimeApi = createRuntime(store, canvas, {
    render,
    selectTab: (tab) => tabsApi.selectTab(tab),
    updateHeader: () => tabsApi.updateHeader(),
    renderTabs: () => tabsApi.renderTabs(),
    onNavigateSubgraph: enterSubgraphScope,
    onExitSubgraph: exitSubgraphScope,
    onNodeUpdate: (tab, scopeId, node, event) => {
      traceView.handleNodeUpdate(tab, scopeId, node.id, event.activationId)
    },
    onNodeTrace: (tab, scopeId, node, event) => {
      if (tab === store.activeTab && scopeId === store.scopeKey()) {
        inspector.appendNodeTrace(node, event)
      }
      traceView.handleNodeTrace(tab, scopeId, node.id, event.activationId, event.entry)
    },
  })

  store.onSaveStateChange = () => {
    tabsApi.renderTabs()
    runtimeApi?.refreshDiagnostics()
  }

  function recall(from, to) {
    if (store.locked || !from.length) return
    to.push(store.snapshotDoc())
    store.doc = JSON.parse(from.pop())
    store.syncScope()
    store.setSelection([...store.selectedNodes])
    if (!store.getVariable(store.selectedVariable)) store.selectedVariable = null
    if (!store.getSubgraph(store.selectedSubgraph)) store.selectedSubgraph = null
    store.selectedEdge = -1
    canvas.resetConnection()
    store.saveGraph()
    render()
  }

  if ($("clear-pins")) {
    $("clear-pins").onclick = () => {
      const cleared = store.clearAllPins(store.activeTab)
      if (cleared) {
        render()
        store.toast("已清除 " + cleared + " 个节点的输出锁定")
      }
    }
  }
  $("toggle-lock").onclick = store.safe(async () => {
    const tab = store.activeTab
    if (store.drag || tab.saving) return
    if (store.locked) delete store.doc.locked
    else store.doc.locked = true
    canvas.resetConnection()
    store.saveGraph()
    render()
    if (!await tabsApi.saveTab(tab)) store.toast("已取消文件保存，锁定状态保留在草稿中")
  })
  $("undo").onclick = () => recall(store.history, store.redoHistory)
  $("redo").onclick = () => recall(store.redoHistory, store.history)
  if ($("menu-select-all")) $("menu-select-all").onclick = () => canvas.selectAll()
  if ($("menu-copy")) $("menu-copy").onclick = () => canvas.copySelected()
  if ($("menu-cut")) $("menu-cut").onclick = () => canvas.cutSelected()
  if ($("menu-paste")) $("menu-paste").onclick = () => canvas.pasteClipboard()
  if ($("menu-duplicate")) $("menu-duplicate").onclick = () => canvas.duplicateSelected()
  if ($("menu-delete")) $("menu-delete").onclick = () => canvas.deleteSelection()
  if ($("menu-collapse-subgraph")) $("menu-collapse-subgraph").onclick = () => canvas.collapseSelection()
  $("auto-layout").onclick = () => canvas.runAutoLayout()
  $("add-comment").onclick = () => canvas.addCommentBox()
  $("toggle-snap").onclick = () => {
    store.snapGrid = !store.snapGrid
    $("toggle-snap").setAttribute("aria-pressed", String(store.snapGrid))
    store.toast(store.snapGrid ? "已开启 10px 网格吸附" : "已关闭网格吸附")
  }
  $("service-settings").onclick = store.safe(() => dialogs.openSettingsDialog("agents"))
  if ($("plugin-settings")) $("plugin-settings").onclick = store.safe(() => dialogs.openSettingsDialog("plugins"))
  $("toggle-console").onclick = () => store.showConsole(!store.consoleOpen)
  $("copy-console").onclick = store.safe(async () => {
    const selection = String(window.getSelection?.() ?? "")
    const consoleRoot = $("log").closest(".console")
    const selectedInsideConsole = Boolean(selection && consoleRoot?.contains(window.getSelection()?.anchorNode))
    const text = selectedInsideConsole ? selection : extractConsoleText(store)
    if (!text) { store.toast("当前输出面板没有可复制的文字"); return }
    const ok = await copyPlainText(text)
    if (!ok) throw new Error("复制失败，请手动选中后按 Ctrl+C")
    const lines = text.split(/\r?\n/).length
    store.toast(selectedInsideConsole ? "已复制选中文字" : "已复制输出面板（" + lines + " 行）")
  })
  $("clear").onclick = () => { $("log").textContent = "" }
  $("toggle-library").onclick = () => {
    document.body.classList.remove("inspector-open")
    document.body.classList.toggle("library-open")
  }
  $("toggle-inspector").onclick = () => {
    document.body.classList.remove("library-open")
    document.body.classList.toggle("inspector-open")
  }
  $("close-library").onclick = () => document.body.classList.remove("library-open")
  $("close-inspector").onclick = () => document.body.classList.remove("inspector-open")

  const viewport = canvas.viewport
  viewport.addEventListener("dragover", (event) => {
    if (store.locked) return
    if (event.dataTransfer.types.includes("text/blueprint-node")
        || event.dataTransfer.types.includes("text/blueprint-variable")
        || event.dataTransfer.types.includes("text/blueprint-subgraph")) {
      event.preventDefault()
      event.dataTransfer.dropEffect = "copy"
    }
  })
  viewport.addEventListener("drop", (event) => {
    if (store.locked) return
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
  const hideFileDropHint = () => { fileDropHint.hidden = true }
  document.addEventListener("dragover", (event) => {
    if (!event.dataTransfer.types.includes("Files")) return
    event.preventDefault()
    event.dataTransfer.dropEffect = "copy"
    fileDropHint.hidden = false
  })
  document.addEventListener("dragleave", (event) => {
    if (!event.relatedTarget) hideFileDropHint()
  })
  document.addEventListener("drop", (event) => {
    hideFileDropHint()
    const files = [...event.dataTransfer.files]
    if (!files.length) return
    event.preventDefault()
    event.stopPropagation()
    const tab = store.activeTab
    const point = viewport.contains(event.target) ? canvas.screenToWorld(...canvas.viewportPoint(event)) : canvas.centerPoint()
    store.safe(async () => tabsApi.applyFileImport(tab, point, await bridge.dropFiles(tab.id, files)))()
  }, { capture: true })
  window.addEventListener("blur", hideFileDropHint)
  window.addEventListener("pagehide", () => { store.flushDraftSave() })

  document.addEventListener("keydown", (event) => {
    if (event.target.closest?.("dialog[open]")) return
    if ((event.ctrlKey || event.metaKey) && !store.drag) {
      const key = event.key.toLowerCase()
      const operation = { t: "new", o: "open", s: event.shiftKey ? "save-as" : "export" }[key]
      if (operation || key === "w") {
        event.preventDefault()
        if (event.repeat) return
        if (operation) $(operation).click()
        else store.safe(() => tabsApi.closeTab(store.activeTab))()
        return
      }
    }
    if (store.locked) return
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === "g"
      && !event.target.closest?.(".inspector, .library, .console, .review-bar")
      && !event.target.matches?.("input,textarea,[contenteditable]")) {
      event.preventDefault()
      canvas.collapseSelection()
      return
    }
    if (event.target.matches("input,textarea,select,[contenteditable]")) return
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
    }
    if (store.drag?.kind === "wire" || store.drag?.kind === "marquee") return
    if (event.key === "/") {
      event.preventDefault()
      if (store.libraryTab !== "nodes") inspector.showLibrary("nodes")
      document.body.classList.remove("inspector-open")
      document.body.classList.add("library-open")
      $("search").focus()
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
      event.preventDefault()
      if (event.shiftKey) recall(store.redoHistory, store.history)
      else recall(store.history, store.redoHistory)
    }
    if (event.key === "Enter" && event.target.closest(".node-head")) {
      store.selected = event.target.closest("[data-card]").dataset.card
      store.selectedVariable = null
      store.selectedEdge = -1
      if (store.inspectorTab !== "progress") store.inspectorTab = "properties"
      render()
    }
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "l") {
      event.preventDefault()
      canvas.runAutoLayout()
      return
    }
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey) {
      const k = event.key.toLowerCase()
      const hasTextSelection = String(window.getSelection?.() ?? "").length > 0
      const insidePanel = Boolean(event.target.closest?.(".console, .inspector, .review-bar"))
      if (k === "a") {
        if (insidePanel) return
        event.preventDefault()
        canvas.selectAll()
        return
      }
      if ((k === "c" || k === "x") && (hasTextSelection || insidePanel)) return
      if (k === "c" && canvas.copySelected()) { event.preventDefault(); return }
      if (k === "x" && canvas.cutSelected()) { event.preventDefault(); return }
      if (k === "v" && canvas.pasteClipboard()) { event.preventDefault(); return }
      if (k === "d" && canvas.duplicateSelected()) { event.preventDefault(); return }
      if (k === "g") { event.preventDefault(); canvas.collapseSelection(); return }
    }
    if (event.altKey && event.key === "ArrowLeft" && store.subgraphStack.length > 0) {
      event.preventDefault()
      exitSubgraphScope(store.subgraphStack.length - 1)
      return
    }
    if (event.key.toLowerCase() === "c" && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      canvas.addCommentBox()
      return
    }
    if (event.key === "F9" && store.getNode(store.selected)) {
      event.preventDefault()
      canvas.toggleBreakpoint(store.selected)
      return
    }
    if (event.key !== "Delete") return
    canvas.deleteSelection()
  })

  let handlingClose = false
  bridge.onBeforeClose?.((runCount) => { store.safe(async () => {
    if (handlingClose) return
    handlingClose = true
    try { await tabsApi.handleWindowBeforeClose(runCount) }
    finally { handlingClose = false }
  })() })

  initAppMenu($("app-menu"), (popup) => {
    if (popup.id === "file-menu") void tabsApi.refreshRecentFiles()
    if (popup.id === "edit-menu") {
      const hasNodes = store.graph.nodes.length > 0
      const hasSel = store.selectedNodes.size > 0 || Boolean(store.selected)
      const hasDeletable = hasSel || store.selectedEdge >= 0
      const hasClip = Boolean(store.clipboard?.nodes?.length)
      $("menu-select-all")?.setAttribute("aria-disabled", String(!hasNodes))
      $("menu-copy")?.setAttribute("aria-disabled", String(!hasSel))
      $("menu-cut")?.setAttribute("aria-disabled", String(!hasSel))
      $("menu-paste")?.setAttribute("aria-disabled", String(!hasClip))
      $("menu-duplicate")?.setAttribute("aria-disabled", String(!hasSel))
      $("menu-delete")?.setAttribute("aria-disabled", String(!hasDeletable))
      $("menu-collapse-subgraph")?.setAttribute("aria-disabled", String(!hasSel))
    }
  })
  initDocks(store)
  inspector.renderCatalog()
  render()
  canvas.fit()
  for (const tab of store.tabs) {
    void store.restoreTabRunCache(tab).then((hydrated) => {
      if (hydrated && tab === store.activeTab) render()
    })
  }
  store.saveGraph(true)
}

mount().catch((error) => {
  const message = document.getElementById("toast")
  message.textContent = error.message
  message.hidden = false
})
