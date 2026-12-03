"use strict"
import { $, icon, escapeHtml } from "./icons.js"

export function createTabs(store, canvas, dialogs, callbacks) {
  function updateSaveState() {
    const changed = store.dirty(store.activeTab)
    $("saved").classList.toggle("dirty", changed)
    $("saved").textContent = changed ? (store.draftStored ? "草稿已缓存" : "有修改，待保存") : store.activeTab.file ? "文件已保存" : "未保存为文件"
    $("saved").title = store.activeTab.file ?? ""
  }

  function updateHeader() {
    $("project-name").textContent = store.graph.name ?? "未命名蓝图"
    $("workspace-button").title = store.activeTab.workspace ?? "选择工作目录"
    const runningHere = store.runsByTab.has(store.activeTab.id)
    const runLabel = runningHere ? "停止运行" : store.graph.demo ? "演示运行" : "运行蓝图"
    $("run").innerHTML = icon(runningHere ? "stop" : "play") + runLabel
    $("run-menu-action").textContent = runLabel
    $("run").disabled = false
    $("run").title = ""
    updateSaveState()
  }

  function renderTabs() {
    $("document-tabs").innerHTML = store.tabs.map((tab) => {
      const label = escapeHtml(store.tabName(tab))
      const running = store.runsByTab.has(tab.id)
      const paused = running && Boolean(tab.activePause)
      return '<div class="document-tab' + (tab === store.activeTab ? " active" : "") + '"><button type="button" class="document-select" role="tab" aria-selected="'
        + (tab === store.activeTab) + '" data-tab-id="' + escapeHtml(tab.id) + '" title="' + escapeHtml(tab.file ?? store.tabName(tab)) + '">'
        + icon("file") + '<span class="document-tab-label">' + label + '</span>'
        + (store.dirty(tab) ? '<i class="document-marker" title="未保存修改"></i>' : "")
        + (paused ? '<i class="document-marker paused" title="等待人工核查"></i>'
          : running ? '<i class="document-marker running" title="正在运行"></i>' : "") + '</button>'
        + '<button type="button" class="icon-btn" data-close-tab="' + escapeHtml(tab.id) + '" aria-label="关闭 ' + label + '" title="关闭标签">'
        + icon("close") + '</button></div>'
    }).join("")
  }

  function captureTab(tab) {
    Object.assign(tab, {
      graph: store.graph,
      selected: store.selected,
      selectedVariable: store.selectedVariable,
      selectedEdge: store.selectedEdge,
      inspectorTab: store.inspectorTab,
      view: store.view,
      logHtml: $("log").innerHTML,
      logOpen: !$("log").hidden,
    })
  }

  function selectTab(tab) {
    if (tab === store.activeTab) return
    captureTab(store.activeTab)
    store.activeTab = tab
    store.graph = tab.graph
    store.setSelection(tab.selected ? [tab.selected] : [])
    store.selectedVariable = tab.selectedVariable
    store.selectedEdge = tab.selectedEdge
    store.inspectorTab = tab.inspectorTab
    store.nodeRuns = tab.nodeRuns
    store.edgeFlows = tab.edgeFlows
    store.activePause = tab.activePause
    store.history = tab.history
    store.redoHistory = tab.redoHistory
    store.view = tab.view ?? { x: 0, y: 0, scale: 1 }
    canvas.resetConnection()
    $("log").innerHTML = tab.logHtml
    $("log").scrollTop = $("log").scrollHeight
    store.showConsole(tab.logOpen)
    store.paintStatus(...tab.status)
    canvas.setView()
    callbacks.render()
    callbacks.renderReviewBar?.()
    if (!tab.view) canvas.fit()
    store.saveGraph()
    $("document-tabs").querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" })
  }

  function newTab() {
    let name = "未命名蓝图"
    let index = 1
    while (store.tabs.some((tab) => tab.graph.name === name)) name = "未命名蓝图 " + ++index
    const tab = store.makeTab({ formatVersion: 1, name, variables: [], nodes: [store.graphNode("start", "flow.start", 0, 0)], edges: [] })
    store.tabs.push(tab)
    selectTab(tab)
  }

  function tabForProject(project) {
    const existing = store.tabs.find((tab) => tab.id === project.tabId)
    if (existing) return existing
    const tab = store.makeTab(project.doc, { id: project.tabId, file: project.file, workspace: project.workspace })
    store.tabs.push(tab)
    return tab
  }

  let recentRequest = 0

  async function refreshRecentFiles() {
    const request = ++recentRequest
    const list = $("recent-files")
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
    const rows = entries.map(({ id, name, detail }) => {
      const button = document.createElement("button")
      button.type = "button"
      button.setAttribute("role", "menuitem")
      button.tabIndex = -1
      button.title = detail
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

  async function openTab(recentId) {
    const id = crypto.randomUUID()
    const project = recentId ? await store.bridge.openRecent(id, recentId) : await store.bridge.open(id)
    if (project) selectTab(tabForProject(project))
  }

  function applyFileImport(tab, point, result) {
    if (!result) return
    const { projects, nodes, errors } = result
    const isOpen = store.tabs.includes(tab)
    if (nodes.length && isOpen) {
      const target = tab === store.activeTab ? store.graph : tab.graph
      const before = JSON.stringify(target)
      const imported = nodes.map(({ typeId, config, name }, index) => store.graphNode(
        crypto.randomUUID(), typeId, Math.round(point.x + Math.floor(index / 3) * 250),
        Math.round(point.y + index % 3 * 244), config, name,
      ))
      target.nodes.push(...imported)
      store.checkpoint(before, tab)
      const selection = { selected: imported[0].id, selectedVariable: null, selectedEdge: -1, inspectorTab: "properties" }
      if (tab === store.activeTab) {
        Object.assign(store, selection)
        callbacks.render()
      } else Object.assign(tab, selection)
    }
    if (errors.length) {
      const logTab = isOpen ? tab : store.activeTab
      for (const { name, message } of errors) store.log(name + " · " + message, "error", logTab)
      if (logTab === store.activeTab) store.showConsole(true)
      else logTab.logOpen = true
    }
    const opened = projects.map(tabForProject)
    if (opened.length && !nodes.length && store.activeTab === tab) selectTab(opened.at(-1))
    store.saveGraph(true)
    const summary = [
      opened.length ? "已打开 " + new Set(opened).size + " 个蓝图" : "",
      nodes.length ? isOpen ? "已添加 " + nodes.length + " 个节点" : "目标蓝图已关闭" : "",
      errors.length ? errors.length + " 个文件导入失败" : "",
    ].filter(Boolean)
    if (summary.length) store.toast(summary.join(" · "))
  }

  async function saveTab(tab, saveAs = false) {
    if (tab.saving) return false
    const snapshot = structuredClone(tab.graph)
    tab.saving = true
    try {
      const project = await store.bridge.save(tab.id, snapshot, saveAs)
      if (!project) return false
      tab.file = project.file
      tab.workspace = project.workspace
      tab.savedText = JSON.stringify(snapshot)
      store.saveGraph(true)
      updateHeader()
      store.toast("已保存 " + store.tabName(tab))
      return true
    } finally { tab.saving = false }
  }

  async function closeTab(tab) {
    if (!tab || tab.saving) return
    if (store.runsByTab.has(tab.id)) throw new Error("请先停止此蓝图的运行")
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
      if (store.tabs.length) selectTab(store.tabs[Math.min(index, store.tabs.length - 1)])
      else newTab()
    } else store.saveGraph(true)
  }

  async function handleWindowBeforeClose() {
    const dirtyTabs = store.tabs.filter(store.dirty)
    if (!dirtyTabs.length) {
      await store.flushDraftSave()
      await store.bridge.allowClose?.()
      return
    }
    const choice = await dialogs.confirmWindowClose(dirtyTabs.length)
    if (choice === "cancel") return
    if (choice === "save") {
      for (const tab of dirtyTabs) {
        selectTab(tab)
        if (!await saveTab(tab) || store.dirty(tab)) return
      }
    }
    await store.flushDraftSave()
    await store.bridge.allowClose?.()
  }

  $("document-tabs").addEventListener("click", (event) => {
    const close = event.target.closest("[data-close-tab]")
    const select = event.target.closest("[data-tab-id]")
    if (close) store.safe(() => closeTab(store.tabs.find((tab) => tab.id === close.dataset.closeTab)))()
    else if (select) selectTab(store.tabs.find((tab) => tab.id === select.dataset.tabId))
  })
  $("new").onclick = $("new-tab").onclick = newTab
  $("open").onclick = store.safe(() => openTab())
  $("import-files").onclick = store.safe(async () => {
    const tab = store.activeTab
    const point = canvas.centerPoint()
    applyFileImport(tab, point, await store.bridge.pickImportFiles(tab.id))
  })
  $("export").onclick = store.safe(() => saveTab(store.activeTab))
  $("save-as").onclick = store.safe(() => saveTab(store.activeTab, true))
  $("workspace-button").onclick = store.safe(async () => {
    const tab = store.activeTab
    const result = await store.bridge.workspace(tab.id)
    if (result) {
      tab.workspace = result
      if (tab === store.activeTab) {
        canvas.clearMediaCache()
        canvas.renderNodes()
      }
      updateHeader()
      store.toast("已设定工作目录")
    }
  })

  return {
    updateHeader,
    updateSaveState,
    renderTabs,
    selectTab,
    newTab,
    openTab,
    refreshRecentFiles,
    saveTab,
    closeTab,
    applyFileImport,
    handleWindowBeforeClose,
  }
}
