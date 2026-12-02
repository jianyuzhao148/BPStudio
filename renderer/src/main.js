"use strict"
import { $, icon } from "./icons.js"
import { createStore } from "./state.js"
import { createCanvas } from "./canvas.js"
import { createDialogs } from "./dialogs.js"
import { createInspector } from "./inspector.js"
import { createRuntime } from "./runtime.js"
import { createTabs } from "./tabs.js"

async function mount() {
  const bridge = window.blueprint
  if (!bridge) throw new Error("请从桌面应用或受支持的浏览器启动蓝图工坊")
  const catalogData = await bridge.catalog()
  const portsSdk = window.blueprintPorts
  const store = createStore(bridge, catalogData, portsSdk)
  try { store.settingsSnapshot = await bridge.settings() } catch {}

  const staticIcons = {
    "brand-icon": "logo", "search-icon": "search", "library-hint-icon": "cursor",
    "canvas-icon": "grid", "console-icon": "console", "console-chevron": "chevron",
    undo: "undo", redo: "redo", fit: "fit", clear: "clear",
    "zoom-in": "plus", "zoom-out": "minus", "toggle-library": "list",
    "toggle-inspector": "grid", "close-library": "close", "close-inspector": "close",
    "new-tab": "plus", "add-variable": "plus",
  }
  for (const [id, glyph] of Object.entries(staticIcons)) $(id).innerHTML = icon(glyph)
  $("export").insertAdjacentHTML("afterbegin", icon("save"))
  $("service-settings").insertAdjacentHTML("afterbegin", icon("settings"))
  $("run").insertAdjacentHTML("afterbegin", icon("play"))

  const paletteStyle = document.createElement("style")
  paletteStyle.textContent = Object.values(store.wireTypes)
    .filter(([slug, , color]) => /^[a-z0-9-]+$/.test(slug) && /^#[a-f0-9]{6}$/i.test(color))
    .map(([slug, , color]) => ".wire-type-" + slug + "{--wire-color:" + color + "}")
    .join("")
  document.head.append(paletteStyle)

  const session = await store.readSession()
  store.tabs = session.tabs
  store.activeTab = store.tabs.find(({ id }) => id === session.activeId) ?? store.tabs[0]
  store.graph = store.activeTab.graph
  store.selected = store.activeTab.selected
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
    canvas.renderNodes()
    inspector.renderInspector()
    store.syncHistory()
  }

  canvas = createCanvas(store, {
    render,
    onProgressRefresh: (node) => inspector.refreshProgressPanel(node),
  })
  dialogs = createDialogs(store, { render })
  inspector = createInspector(store, canvas, dialogs, { render })
  tabsApi = createTabs(store, canvas, dialogs, {
    render,
    renderReviewBar: () => runtimeApi?.renderReviewBar(),
  })
  runtimeApi = createRuntime(store, canvas, {
    render,
    updateHeader: () => tabsApi.updateHeader(),
    renderTabs: () => tabsApi.renderTabs(),
  })

  store.onSaveStateChange = () => {
    tabsApi.updateSaveState()
    tabsApi.renderTabs()
  }

  function recall(from, to) {
    if (!from.length) return
    to.push(JSON.stringify(store.graph))
    store.graph = JSON.parse(from.pop())
    if (!store.getNode(store.selected)) store.selected = null
    if (!store.getVariable(store.selectedVariable)) store.selectedVariable = null
    store.selectedEdge = -1
    canvas.resetConnection()
    store.saveGraph()
    render()
  }

  $("undo").onclick = () => recall(store.history, store.redoHistory)
  $("redo").onclick = () => recall(store.redoHistory, store.history)
  $("service-settings").onclick = store.safe(() => dialogs.openSettingsDialog("agents"))
  $("toggle-console").onclick = () => store.showConsole($("log").hidden)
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
    if (event.dataTransfer.types.includes("text/blueprint-node") || event.dataTransfer.types.includes("text/blueprint-variable")) {
      event.preventDefault()
      event.dataTransfer.dropEffect = "copy"
    }
  })
  viewport.addEventListener("drop", (event) => {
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
    if (event.key === "Escape") {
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
    if (store.drag?.kind === "wire" || event.target.matches("input,textarea,select,[contenteditable]")) return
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
    if (event.key === "F9" && store.getNode(store.selected)) {
      event.preventDefault()
      canvas.toggleBreakpoint(store.selected)
      return
    }
    if (event.key !== "Delete" || (store.selectedEdge < 0 && !store.getNode(store.selected))) return
    store.checkpoint()
    if (store.selectedEdge >= 0) store.graph.edges.splice(store.selectedEdge, 1)
    else {
      store.graph.nodes = store.graph.nodes.filter((node) => node.id !== store.selected)
      store.graph.edges = store.graph.edges.filter(({ from, to }) => from.nodeId !== store.selected && to.nodeId !== store.selected)
      store.selected = null
    }
    store.selectedEdge = -1
    canvas.resetConnection()
    store.saveGraph()
    render()
  })

  bridge.onBeforeClose?.(() => { store.safe(() => tabsApi.handleWindowBeforeClose())() })

  inspector.renderCatalog()
  render()
  canvas.fit()
  store.saveGraph(true)
}

mount().catch((error) => {
  const message = document.getElementById("toast")
  message.textContent = error.message
  message.hidden = false
})
