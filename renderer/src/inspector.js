"use strict"
import { $, icon, tile, escapeHtml, isDeleteShortcut } from "./icons.js"
import { readControl } from "./node-fields.js"
import { createEmptySubgraph, removeSubgraphPin, deleteSubgraph, countSubgraphCallers, wouldCreateCycle, wouldExceedSubgraphDepth } from "./subgraphs.js"
import {
  fileAuditPreview,
  propertyFields,
  interfaceFields,
  renderSubgraphInspectorHtml,
  renderVariableInspectorHtml,
} from "./inspector-fields.js"

export function createInspector(store, canvas, dialogs, traceView, callbacks) {
  const inspector = $("inspector")
  const catalog = $("catalog")
  const { registry, variableTypes, categories } = store

  function showLibrary(mode) {
    store.libraryTab = mode
    $("show-nodes").setAttribute("aria-selected", String(mode === "nodes"))
    $("show-variables").setAttribute("aria-selected", String(mode === "variables"))
    $("show-subgraphs")?.setAttribute("aria-selected", String(mode === "subgraphs"))
    $("catalog-search").hidden = $("catalog-hint").hidden = catalog.hidden = mode !== "nodes"
    $("variables-panel").hidden = mode !== "variables"
    if ($("subgraphs-panel")) $("subgraphs-panel").hidden = mode !== "subgraphs"
  }

  function renderCatalog() {
    const search = $("search").value.trim().toLowerCase()
    catalog.innerHTML = categories.map(([category, keys]) => {
      const matching = keys.filter((key) => (registry[key].label + " " + key + " " + category).toLowerCase().includes(search))
      if (!matching.length) return ""
      return '<details open><summary>' + icon("chevron") + escapeHtml(category) + '</summary><div class="catalog-list">'
        + matching.map((key) => {
          const def = registry[key]
          return '<button type="button" class="catalog-item" data-add="' + escapeHtml(key) + '" draggable="true">'
            + tile(def) + '<span>' + escapeHtml(def.label) + '</span><span class="add">' + icon("plus") + '</span></button>'
        }).join("") + '</div></details>'
    }).join("") || '<p class="empty">没有匹配的节点。</p>'
  }

  function renderVariableList() {
    $("variable-list").innerHTML = (store.graph.variables ?? []).map((variable) => '<button type="button" draggable="true" class="variable-row" data-variable="'
      + escapeHtml(variable.id) + '" aria-pressed="' + (variable.id === store.selectedVariable) + '"><i class="variable-dot '
      + store.wireClass(variable.type) + '"></i><span class="variable-label">' + escapeHtml(variable.name)
      + '</span>' + store.tag(variable.type) + '</button>').join("") || '<p class="variable-hint">还没有变量。</p>'
    const available = Boolean(store.getVariable(store.selectedVariable))
    $("get-variable").disabled = $("set-variable").disabled = store.locked || !available
  }

  function renderSubgraphList() {
    const list = $("subgraph-list")
    if (!list) return
    const subgraphs = store.doc?.subgraphs ?? []
    const activeSgId = store.activeSubgraph?.id ?? ""
    list.innerHTML = subgraphs.map((sg) => {
      const inCount = (sg.inputs ?? []).length
      const outCount = (sg.outputs ?? []).length
      const isEditing = sg.id === activeSgId
      return '<button type="button" draggable="true" class="variable-row subgraph-row' + (isEditing ? " active-scope" : "")
        + '" data-subgraph-item="' + escapeHtml(sg.id) + '" aria-pressed="' + (sg.id === store.selectedSubgraph) + '"'
        + ' title="单击管理引脚，双击进入画布编辑，拖到画布添加调用">'
        + '<span class="subgraph-badge">' + icon("grid") + '</span>'
        + '<span class="variable-label">' + escapeHtml(sg.name) + '</span>'
        + '<span class="muted subgraph-meta">' + inCount + '入/' + outCount + '出</span></button>'
    }).join("") || '<p class="variable-hint">还没有子蓝图。点右上角 + 新建，或在画布框选节点按 Ctrl+G 折叠。</p>'
    const available = Boolean(store.getSubgraph(store.selectedSubgraph))
    if ($("call-subgraph")) $("call-subgraph").disabled = store.locked || !available
    if ($("enter-subgraph")) $("enter-subgraph").disabled = !available
  }

  function editVariable(id) {
    store.selectedVariable = id
    store.selectedSubgraph = null
    store.setSelection([])
    store.selectedEdge = -1
    canvas.resetConnection()
    if (window.matchMedia("(max-width: 970px)").matches) {
      document.body.classList.remove("library-open")
      document.body.classList.add("inspector-open")
    }
    callbacks.render()
  }

  function editSubgraph(id) {
    if (!store.getSubgraph(id)) return
    store.selectedSubgraph = id
    store.selectedVariable = null
    store.setSelection([])
    store.selectedEdge = -1
    canvas.resetConnection()
    if (window.matchMedia("(max-width: 970px)").matches) {
      document.body.classList.remove("library-open")
      document.body.classList.add("inspector-open")
    }
    callbacks.render()
  }

  function refreshGraphFields() {
    if (store.inspectorTab === "progress") return
    const focused = document.activeElement
    if (focused && inspector.contains(focused) && focused.matches("input,textarea")) {
      const node = store.getNode(store.selected)
      if (!node || store.inspectorTab !== "properties" || !focused.matches("[data-config]")) return
      const html = fileAuditPreview(store, node)
      const current = inspector.querySelector(".file-audit")
      if (current) current.outerHTML = html
      else if (html) inspector.querySelector(".inspector-body")?.insertAdjacentHTML("afterbegin", html)
      return
    }
    renderInspector()
  }

  function renderInspector() {
    renderInspectorContent()
    if (!store.locked) return
    const activeNode = !store.selectedSubgraph && !store.selectedVariable ? store.getNode(store.selected) : null
    const allowConfig = store.inspectorTab === "properties" && store.canEditNodeConfig(activeNode)
    for (const control of inspector.querySelectorAll("input, textarea, select, button")) {
      if (control.matches('[data-tab], #progress-iteration, [data-run-node], [data-run-from], [data-run-trigger], [data-retry-failed], [data-toggle-pin], [data-open-trace], [data-open-child-run], [data-open-child-source], [data-copy-output], [data-trace-copy], [data-subgraph="view"], [data-enter-subgraph-id]')) continue
      if (allowConfig && control.matches("[data-config], [data-pick-file]")) continue
      control.disabled = true
    }
  }

  function renderInspectorContent() {
    const subgraph = store.getSubgraph(store.selectedSubgraph)
    if (subgraph) {
      $("inspector-title").textContent = "子蓝图签名"
      inspector.innerHTML = renderSubgraphInspectorHtml(store, subgraph)
      return
    }
    const variable = store.getVariable(store.selectedVariable)
    $("inspector-title").textContent = variable ? "变量属性" : "节点属性"
    if (variable) {
      inspector.innerHTML = renderVariableInspectorHtml(store, variable)
      return
    }
    const node = store.getNode(store.selected)
    if (!node) {
      inspector.innerHTML = '<div class="inspector-body"><p class="empty">选择画布上的节点查看属性。</p></div>'
      return
    }
    const existingPanel = $("node-progress-panel")
    if (store.inspectorTab === "progress" && existingPanel && existingPanel.dataset.mountedNodeId === node.id) {
      const headTitle = inspector.querySelector(".inspector-head h3")
      if (headTitle) headTitle.textContent = store.nodeName(node)
      traceView.updateProgressPanel(existingPanel, node)
      return
    }
    const def = store.specOf(node)
    const tabs = [["properties", "属性"], ["interface", "引脚"], ["progress", "进度"]]
    const fields = {
      properties: (n) => propertyFields(store, n),
      interface: (n) => interfaceFields(store, n),
    }
    inspector.innerHTML = '<div class="inspector-head">' + tile(def) + '<div><h3>' + escapeHtml(store.nodeName(node)) + '</h3><p class="type-id">'
      + escapeHtml(node.typeId) + '</p></div></div><div class="tabs" role="tablist" aria-label="节点设置">'
      + tabs.map(([id, label]) => '<button id="tab-' + id + '" type="button" role="tab" data-tab="' + id + '" aria-selected="'
        + (store.inspectorTab === id) + '">' + label + '</button>').join("")
      + '</div><section class="inspector-body" role="tabpanel" aria-labelledby="tab-' + store.inspectorTab + '"'
      + (store.inspectorTab === "progress" ? ' id="node-progress-panel"' : "") + '>'
      + (store.inspectorTab === "progress" ? "" : fields[store.inspectorTab](node)) + '</section>'
    if (store.inspectorTab === "progress") {
      const panel = $("node-progress-panel")
      if (panel) traceView.updateProgressPanel(panel, node)
    }
  }

  function refreshProgressPanel(node) {
    if (node.id === store.selected && store.inspectorTab === "progress") {
      const panel = $("node-progress-panel")
      const current = store.getNode(store.selected)
      if (panel && current) traceView.updateProgressPanel(panel, current)
    }
  }

  function appendNodeTrace(node, event) {
    if (node.id === store.selected && store.inspectorTab === "progress") {
      const panel = $("node-progress-panel")
      const current = store.getNode(store.selected)
      if (panel && current) traceView.appendTraceToPanel(panel, current, event.entry)
    }
  }

  async function changeVariable(input, overrideValue) {
    const current = store.getVariable(store.selectedVariable)
    if (!current) return
    const tab = store.activeTab
    const activeSgId = store.activeSubgraph?.id ?? null
    const before = store.snapshotDoc()
    const proposed = JSON.parse(before)
    const proposedScope = activeSgId
      ? (proposed.subgraphs ?? []).find((sg) => sg.id === activeSgId)
      : proposed
    if (!proposedScope) return
    const variable = (proposedScope.variables ?? []).find(({ id }) => id === current.id)
    if (!variable) return
    const field = input.dataset.varField
    let removed = 0
    if (field === "name") variable.name = input.value.trim()
    else if (field === "defaultValue") {
      const editor = variableTypes[current.type]?.editor ?? "json"
      if (overrideValue !== undefined) variable.defaultValue = overrideValue
      else if (editor === "json") variable.defaultValue = JSON.parse(input.value)
      else if (editor === "number") variable.defaultValue = input.valueAsNumber
      else if (editor === "image") variable.defaultValue = { kind: "image", path: input.value.trim() }
      else if (editor === "file-ref") variable.defaultValue = { kind: "file", path: input.value.trim() }
      else variable.defaultValue = editor === "boolean" ? input.value === "true" : input.value
    } else if (field === "type" && input.value !== current.type) {
      variable.type = input.value
      const nextMeta = variableTypes[variable.type]
      variable.defaultValue = structuredClone(nextMeta ? nextMeta.initial : null)
      for (const node of proposedScope.nodes) {
        if (node.config.variableId === variable.id && store.specOf(node).variableAccess === "set") {
          node.config.value = structuredClone(variable.defaultValue)
        }
      }
      const { invalidEdges } = await store.bridge.graphPorts(proposed, activeSgId)
      const invalid = new Set(invalidEdges)
      proposedScope.edges = proposedScope.edges.filter((_, index) => !invalid.has(index))
      removed = store.graph.edges.length - proposedScope.edges.length
    }
    let validated
    try {
      validated = await store.bridge.validate(proposed)
    } catch (error) {
      if (tab === store.activeTab && store.selectedVariable === current.id) renderInspector()
      throw error
    }
    if (store.activeTab !== tab || store.snapshotDoc() !== before || JSON.stringify(validated) === before) return
    store.checkpoint(before)
    store.doc = validated
    store.syncScope()
    store.selectedEdge = -1
    canvas.resetConnection()
    store.saveGraph()
    if (field === "type") callbacks.render()
    else {
      canvas.renderNodes()
      renderVariableList()
      if (store.selectedVariable === current.id) {
        const title = inspector.querySelector(".inspector-head h3")
        if (title) title.textContent = variable.name
      }
    }
    if (removed) store.toast("类型已更新，已移除 " + removed + " 条不兼容的连线。可撤销。")
  }

  $("show-nodes").onclick = () => showLibrary("nodes")
  $("show-variables").onclick = () => showLibrary("variables")
  if ($("show-subgraphs")) $("show-subgraphs").onclick = () => showLibrary("subgraphs")
  $("search").addEventListener("input", renderCatalog)
  catalog.addEventListener("click", (event) => {
    const item = event.target.closest("[data-add]")
    if (item) canvas.addNode(item.dataset.add, canvas.screenToWorld(canvas.viewport.clientWidth * .48, canvas.viewport.clientHeight * .47))
  })
  catalog.addEventListener("dragstart", (event) => {
    const item = event.target.closest("[data-add]")
    if (item) {
      event.dataTransfer.setData("text/blueprint-node", item.dataset.add)
      event.dataTransfer.effectAllowed = "copy"
    }
  })
  $("add-variable").onclick = () => {
    store.checkpoint()
    let name = "新变量"
    let suffix = 1
    while (store.graph.variables.some((item) => item.name === name)) name = "新变量 " + ++suffix
    const variable = { id: crypto.randomUUID(), name, type: "Text", defaultValue: "" }
    store.graph.variables.push(variable)
    editVariable(variable.id)
    store.saveGraph()
    $("variable-name")?.select()
  }
  $("variable-list").addEventListener("click", (event) => {
    const row = event.target.closest("[data-variable]")
    if (row) editVariable(row.dataset.variable)
  })
  $("variable-list").addEventListener("dragstart", (event) => {
    const row = event.target.closest("[data-variable]")
    if (!row) return
    event.dataTransfer.setData("text/blueprint-variable", row.dataset.variable)
    event.dataTransfer.effectAllowed = "copy"
  })
  $("get-variable").onclick = () => canvas.addVariableNode(store.getVariable(store.selectedVariable), "get", canvas.centerPoint())
  $("set-variable").onclick = () => canvas.addVariableNode(store.getVariable(store.selectedVariable), "set", canvas.centerPoint())

  if ($("add-subgraph")) {
    $("add-subgraph").onclick = () => {
      store.checkpoint()
      const sg = createEmptySubgraph(store.doc)
      store.saveGraph()
      editSubgraph(sg.id)
      $("subgraph-name")?.select()
      store.toast("已创建子蓝图「" + sg.name + "」")
    }
  }
  $("subgraph-list")?.addEventListener("click", (event) => {
    const row = event.target.closest("[data-subgraph-item]")
    if (row) editSubgraph(row.dataset.subgraphItem)
  })
  $("subgraph-list")?.addEventListener("dblclick", (event) => {
    const row = event.target.closest("[data-subgraph-item]")
    if (row) callbacks.onEnterSubgraph?.(row.dataset.subgraphItem)
  })
  $("subgraph-list")?.addEventListener("dragstart", (event) => {
    const row = event.target.closest("[data-subgraph-item]")
    if (!row) return
    event.dataTransfer.setData("text/blueprint-subgraph", row.dataset.subgraphItem)
    event.dataTransfer.effectAllowed = "copy"
  })
  if ($("call-subgraph")) $("call-subgraph").onclick = () => canvas.addSubgraphCall(store.selectedSubgraph, canvas.centerPoint())
  if ($("enter-subgraph")) $("enter-subgraph").onclick = () => callbacks.onEnterSubgraph?.(store.selectedSubgraph)

  function deleteSelectedVariable() {
    if (store.locked) return false
    const variable = store.getVariable(store.selectedVariable)
    if (!variable) return false
    const bindings = new Set(store.graph.nodes.filter((node) => node.config.variableId === variable.id).map((node) => node.id))
    if (!confirm("删除变量「" + variable.name + "」" + (bindings.size ? "及其 " + bindings.size + " 个取值或赋值节点" : "") + "？")) return true
    store.checkpoint()
    store.graph.variables = store.graph.variables.filter((item) => item !== variable)
    store.graph.nodes = store.graph.nodes.filter((node) => !bindings.has(node.id))
    store.graph.edges = store.graph.edges.filter((edge) => !bindings.has(edge.from.nodeId) && !bindings.has(edge.to.nodeId))
    store.selectedVariable = null
    canvas.resetConnection()
    store.saveGraph()
    callbacks.render()
    return true
  }

  function deleteSelectedSubgraph(sgId = store.selectedSubgraph) {
    if (store.locked || !sgId) return false
    const sg = store.getSubgraph(sgId)
    if (!sg) return false
    const callers = countSubgraphCallers(store.doc, sgId)
    if (callers > 0) {
      store.toast("仍有 " + callers + " 个调用节点引用「" + sg.name + "」，请先移除对应调用节点")
      return true
    }
    if (!confirm("删除子蓝图「" + sg.name + "」？此操作可撤销。")) return true
    store.checkpoint()
    deleteSubgraph(store.doc, sgId)
    if (store.subgraphStack.includes(sgId)) {
      const idx = store.subgraphStack.indexOf(sgId)
      store.subgraphStack = store.subgraphStack.slice(0, idx)
    }
    store.selectedSubgraph = null
    store.syncScope()
    store.saveGraph()
    callbacks.render()
    store.toast("已删除子蓝图「" + sg.name + "」")
    return true
  }

  inspector.addEventListener("click", (event) => {
    if (event.target.closest("[data-run-from]")) return callbacks.onRunNode(store.selected, "from")
    if (event.target.closest("[data-run-node]")) return callbacks.onRunNode(store.selected)
    const runTrigger = event.target.closest("[data-run-trigger]")
    if (runTrigger) return callbacks.onRunTrigger?.(runTrigger.dataset.runTrigger)
    const refreshNodeModels = event.target.closest("[data-refresh-node-models]")
    if (refreshNodeModels) {
      const providerId = refreshNodeModels.dataset.refreshNodeModels
      store.safe(async () => {
        const res = await store.refreshProviderModels(providerId)
        renderInspector()
        store.toast(res.message || "模型列表已刷新")
      })()
      return
    }
    const openSettings = event.target.closest("[data-open-settings]")
    if (openSettings) {
      store.safe(() => dialogs.openSettingsDialog(openSettings.dataset.openSettings))()
      return
    }
    const edit = event.target.closest("[data-edit-variable]")
    if (edit) {
      showLibrary("variables")
      editVariable(edit.dataset.editVariable)
      return
    }
    const varPick = event.target.closest("[data-var-pick-file]")
    if (varPick) {
      const variable = store.getVariable(store.selectedVariable)
      if (!variable) return
      store.safe(async () => {
        const path = await store.bridge.file(store.activeTab.id)
        if (!path || store.locked || store.getVariable(store.selectedVariable) !== variable) return
        const input = $("variable-default")
        if (input) input.value = path
        const kind = variable.type === "Image" ? "image" : "file"
        await changeVariable({ dataset: { varField: "defaultValue" } }, { kind, path })
        renderInspector()
      })()
      return
    }
    if (event.target.closest("#delete-variable")) {
      deleteSelectedVariable()
      return
    }
    const file = event.target.closest("[data-pick-file]")
    const subgraph = event.target.closest("[data-subgraph]")
    if (file || subgraph) {
      const node = store.getNode(store.selected)
      if (!node) return
      store.safe(async () => {
        if (file) {
          const path = await store.bridge.file(store.activeTab.id)
          if (!path || !store.canEditNodeConfig(node) || store.getNode(node.id) !== node) return
          store.checkpoint()
          node.config[file.dataset.pickFile] = path
          canvas.clearMediaCache()
          store.saveGraph()
          callbacks.render()
        } else if (subgraph.dataset.subgraph === "view") {
          const view = await store.bridge.inspectNode(node.typeId, node.config)
          if (store.getNode(node.id) !== node) return
          if (!view) throw new Error("此节点没有可预览的子图")
          dialogs.showSubgraph(node, view)
        } else {
          const picked = await store.bridge.pickJson(store.activeTab.id, subgraph.dataset.subgraphTitle)
          if (!picked || store.getNode(node.id) !== node) return
          const fieldId = subgraph.dataset.subgraphField || "workflow"
          const candidate = { ...node.config, [fieldId]: picked.data, workflowName: picked.name }
          const view = await store.bridge.inspectNode(node.typeId, candidate)
          if (store.locked || store.getNode(node.id) !== node) return
          if (!view) throw new Error("所选 JSON 不符合此节点的子图格式")
          store.checkpoint()
          node.config[fieldId] = picked.data
          node.config.workflowName = picked.name
          node.name = picked.name
          store.saveGraph()
          callbacks.render()
          dialogs.showSubgraph(node, view)
        }
      })()
      return
    }
    if (traceView.handleCopyClick(event.target)) return
    if (event.target.closest("[data-retry-failed]")) {
      if (store.selected) callbacks.onRetryFailed?.(store.selected)
      return
    }
    if (event.target.closest("[data-toggle-pin]")) {
      if (store.selected) callbacks.onTogglePin?.(store.selected)
      return
    }
    const openTrace = event.target.closest("[data-open-trace]")
    if (openTrace) {
      const node = store.getNode(store.selected)
      if (node) traceView.openTraceDialog(node, openTrace.dataset.openTrace || "timeline")
      return
    }
    const copyOutput = event.target.closest("[data-copy-output]")
    if (copyOutput) {
      const node = store.getNode(store.selected)
      if (node) traceView.copyOutputPin(node, copyOutput.dataset.copyOutput)
      return
    }
    const tab = event.target.closest("[data-tab]")
    if (tab) {
      store.inspectorTab = tab.dataset.tab
      renderInspector()
      inspector.querySelector('[data-tab="' + store.inspectorTab + '"]')?.focus()
      return
    }
    if (event.target.closest("[data-collapse-selected]")) {
      canvas.collapseSelection()
      return
    }
    const enterSg = event.target.closest("[data-enter-subgraph-id]")
    if (enterSg) {
      callbacks.onEnterSubgraph?.(enterSg.dataset.enterSubgraphId)
      return
    }
    const editSg = event.target.closest("[data-edit-subgraph-id]")
    if (editSg) {
      showLibrary("subgraphs")
      editSubgraph(editSg.dataset.editSubgraphId)
      return
    }
    const callSg = event.target.closest("[data-call-subgraph-id]")
    if (callSg) {
      canvas.addSubgraphCall(callSg.dataset.callSubgraphId, canvas.centerPoint())
      return
    }
    const delSg = event.target.closest("[data-delete-subgraph]")
    if (delSg) {
      deleteSelectedSubgraph(delSg.dataset.deleteSubgraph)
      return
    }
    const delSgPin = event.target.closest("[data-sg-del-pin]")
    if (delSgPin) {
      const sg = store.getSubgraph(delSgPin.dataset.sgId)
      if (!sg) return
      store.checkpoint()
      removeSubgraphPin(store.doc, sg, delSgPin.dataset.sgDelPin, delSgPin.dataset.sgPinId)
      store.selectedEdge = -1
      canvas.resetConnection()
      store.saveGraph()
      callbacks.render()
      return
    }
    const resetPin = event.target.closest("[data-reset-pin-id]")
    if (resetPin) {
      const node = store.getNode(store.selected)
      if (!node) return
      const before = store.snapshotDoc()
      if (store.renamePin(node, resetPin.dataset.resetPinSide, resetPin.dataset.resetPinId, "")) {
        store.checkpoint(before)
        store.saveGraph()
        callbacks.render()
      }
      return
    }
    const button = event.target.closest("[data-remove-port]")
    if (!button) return
    const node = store.getNode(store.selected)
    if (!node) return
    const id = button.dataset.removePort
    store.checkpoint()
    node.custom = node.custom.filter((port) => port.id !== id)
    store.graph.edges = store.graph.edges.filter(({ to }) => to.nodeId !== node.id || to.pinId !== id)
    if (node.config.bindings && Object.hasOwn(node.config.bindings, id)) {
      const next = { ...node.config.bindings }
      delete next[id]
      node.config.bindings = next
    }
    delete node.config[id]
    store.selectedEdge = -1
    canvas.resetConnection()
    store.saveGraph()
    callbacks.render()
  })

  let propertyBefore
  inspector.addEventListener("focusin", (event) => {
    if (event.target.matches("[data-config], [data-sg-name], [data-pin-label], [data-sg-pin-label]")) {
      propertyBefore = store.snapshotDoc()
      if (event.target.matches("[data-pin-label], [data-sg-pin-label]")) {
        event.target.dataset.origLabel = event.target.value
      }
    }
  })
  inspector.addEventListener("input", (event) => {
    const input = event.target
    if (input.dataset.pinLabel) {
      const node = store.getNode(store.selected)
      if (!node) return
      const side = input.dataset.pinSide
      const pinId = input.dataset.pinId
      if (store.renamePin(node, side, pinId, input.value)) {
        canvas.renderNodes()
        store.saveGraph()
      }
      return
    }
    if (input.dataset.sgPinLabel) {
      const sg = store.getSubgraph(input.dataset.sgId)
      if (!sg) return
      if (store.renameSubgraphPin(sg, input.dataset.sgPinSide, input.dataset.sgPinId, input.value)) {
        canvas.renderNodes()
        store.saveGraph()
      }
      return
    }
    if (input.dataset.sgName) {
      const sg = store.getSubgraph(input.dataset.sgName)
      const val = input.value.trim()
      if (!sg || !val) return
      store.renameSubgraph(sg, val)
      const title = inspector.querySelector(".inspector-head h3")
      if (title && store.selectedSubgraph === sg.id) title.textContent = val
      renderSubgraphList()
      canvas.renderBreadcrumb()
      canvas.renderNodes()
      store.saveGraph()
      return
    }
    if (!input.dataset.config || input.tagName === "SELECT" || input.type === "checkbox") return
    const node = store.getNode(store.selected)
    if (!node || !store.canEditNodeConfig(node)) return
    node.config[input.dataset.config] = readControl(input)
    store.saveGraph()
    canvas.renderNodes()
  })
  inspector.addEventListener("change", (event) => {
    const input = event.target
    if (input.dataset.pinLabel) {
      const node = store.getNode(store.selected)
      if (!node) return
      const side = input.dataset.pinSide
      const pinId = input.dataset.pinId
      store.renamePin(node, side, pinId, input.value)
      if (propertyBefore && propertyBefore !== store.snapshotDoc()) store.checkpoint(propertyBefore)
      propertyBefore = store.snapshotDoc()
      store.saveGraph()
      callbacks.render()
      return
    }
    if (input.dataset.sgPinLabel) {
      const sg = store.getSubgraph(input.dataset.sgId)
      if (!sg) return
      const side = input.dataset.sgPinSide
      const pinId = input.dataset.sgPinId
      const listKey = side === "in" ? "inputs" : "outputs"
      const current = (sg[listKey] ?? []).find((p) => p.id === pinId)
      if (!input.value.trim()) {
        if (current) input.value = current.label || current.id
        return
      }
      store.renameSubgraphPin(sg, side, pinId, input.value)
      if (propertyBefore && propertyBefore !== store.snapshotDoc()) store.checkpoint(propertyBefore)
      propertyBefore = store.snapshotDoc()
      store.saveGraph()
      callbacks.render()
      return
    }
    if (input.dataset.sgName) {
      const sg = store.getSubgraph(input.dataset.sgName)
      if (!sg) return
      const val = input.value.trim()
      if (!val) {
        input.value = sg.name
        return
      }
      if (propertyBefore && propertyBefore !== store.snapshotDoc()) store.checkpoint(propertyBefore)
      store.renameSubgraph(sg, val)
      propertyBefore = store.snapshotDoc()
      store.saveGraph()
      callbacks.render()
      return
    }
    if (input.dataset.callSubgraphSelect) {
      const node = store.getNode(store.selected)
      if (!node) return
      const nextId = input.value
      const activeSgId = store.activeSubgraph?.id ?? null
      if (nextId && wouldCreateCycle(store.doc, activeSgId, nextId)) {
        store.toast("不能递归调用当前子蓝图或其祖先子蓝图")
        renderInspector()
        return
      }
      if (nextId && wouldExceedSubgraphDepth(store.doc, activeSgId, nextId)) {
        store.toast("子蓝图嵌套深度不能超过 16 层")
        renderInspector()
        return
      }
      store.safe(async () => {
        const tab = store.activeTab
        const before = store.snapshotDoc()
        const proposed = JSON.parse(before)
        const proposedScope = activeSgId
          ? (proposed.subgraphs ?? []).find((sg) => sg.id === activeSgId)
          : proposed
        const proposedNode = (proposedScope?.nodes ?? []).find((n) => n.id === node.id)
        if (!proposedScope || !proposedNode) return
        proposedNode.config ??= {}
        proposedNode.config.subgraphId = nextId
        const targetSg = (proposed.subgraphs ?? []).find((sg) => sg.id === nextId)
        if (targetSg) proposedNode.name = targetSg.name
        const { invalidEdges } = await store.bridge.graphPorts(proposed, activeSgId, tab?.id)
        const invalid = new Set(invalidEdges)
        proposedScope.edges = (proposedScope.edges ?? []).filter((_, index) => !invalid.has(index))
        const removed = (store.graph?.edges?.length ?? 0) - proposedScope.edges.length
        const validated = await store.bridge.validate(proposed)
        if (store.activeTab !== tab || store.snapshotDoc() !== before) return
        store.checkpoint(before)
        store.doc = validated
        store.syncScope()
        store.selectedEdge = -1
        canvas.resetConnection()
        store.saveGraph()
        callbacks.render()
        if (removed > 0) store.toast("切换子蓝图已清理 " + removed + " 条不兼容连线")
      })()
      return
    }
    if (input.dataset.toggleBreakpoint) {
      const node = store.getNode(store.selected)
      if (node) canvas.toggleBreakpoint(node.id)
      return
    }
    if (input.dataset.modelOverride) {
      const node = store.getNode(store.selected)
      if (!node) return
      const fieldId = input.dataset.modelOverride
      const customEl = $("prop-" + fieldId + "-custom")
      if (input.value === "__custom__") {
        if (customEl) { customEl.hidden = false; customEl.focus() }
        return
      }
      if (customEl) customEl.hidden = true
      store.checkpoint()
      node.config[fieldId] = input.value
      store.saveGraph()
      callbacks.render()
      return
    }
    if (input.dataset.agentSelect) {
      const node = store.getNode(store.selected)
      if (!node) return
      store.checkpoint()
      const fieldId = input.dataset.agentSelect
      node.config[fieldId] = input.value
      const profile = (store.settingsSnapshot?.agents ?? []).find((item) => item.id === input.value)
      node.config.agentName = profile ? profile.name : ("内联 · " + (node.config.provider || "codex"))
      store.saveGraph()
      callbacks.render()
      return
    }
    if (input.dataset.arrayToggle) {
      const node = store.getNode(store.selected)
      if (!node) return
      store.checkpoint()
      const key = input.dataset.arrayToggle
      const current = new Set(Array.isArray(node.config[key]) ? node.config[key] : [])
      if (input.checked) current.add(input.value)
      else current.delete(input.value)
      node.config[key] = [...current]
      store.saveGraph()
      canvas.renderNodes()
      return
    }
    if (input.id === "progress-iteration") {
      const record = store.nodeRun(store.selected)
      if (record) {
        record.selectedActivation = input.value
        const node = store.getNode(store.selected)
        if (node) refreshProgressPanel(node)
      }
      return
    }
    if (input.dataset.varField) {
      if (input.tagName === "SELECT") store.safe(() => changeVariable(input))()
      return
    }
    const node = store.getNode(store.selected)
    if (!node || !input.dataset.config || !store.canEditNodeConfig(node)) return
    const immediateCommit = input.tagName === "SELECT" || input.type === "checkbox"
    if (immediateCommit) store.checkpoint()
    else if (propertyBefore && propertyBefore !== store.snapshotDoc()) store.checkpoint(propertyBefore)
    const value = readControl(input)
    const changed = value !== node.config[input.dataset.config]
    node.config[input.dataset.config] = value
    propertyBefore = store.snapshotDoc()
    if (!immediateCommit) {
      store.saveGraph()
      // The input event already rendered this edit. A second redraw on blur
      // would destroy the inline control the user just clicked.
      if (changed) canvas.renderNodes()
      return
    }
    store.saveGraph()
    callbacks.render()
  })
  inspector.addEventListener("focusout", (event) => {
    if (event.target.matches("[data-var-field]:not(select)")) store.safe(() => changeVariable(event.target))()
  })
  inspector.addEventListener("keydown", (event) => {
    if (!store.locked && isDeleteShortcut(event) && !event.target.matches("input,textarea,select,[contenteditable]")) {
      const rowDel = event.target.closest(".port-row, .sg-pin-row, .binding-row")?.querySelector("[data-sg-del-pin], [data-remove-port]")
      if (rowDel && !rowDel.disabled) {
        event.preventDefault()
        event.stopPropagation()
        rowDel.click()
        return
      }
    }
    if (event.key === "Enter" && event.target.matches("input[data-var-field], input[data-sg-name], input[data-pin-label], input[data-sg-pin-label]")) {
      event.preventDefault()
      event.target.blur()
    } else if (event.key === "Escape" && event.target.matches("input[data-pin-label], input[data-sg-pin-label]")) {
      event.preventDefault()
      const input = event.target
      const orig = input.dataset.origLabel ?? ""
      if (input.dataset.pinLabel) {
        const node = store.getNode(store.selected)
        if (node) store.renamePin(node, input.dataset.pinSide, input.dataset.pinId, orig)
      } else if (input.dataset.sgPinLabel) {
        const sg = store.getSubgraph(input.dataset.sgId)
        if (sg) store.renameSubgraphPin(sg, input.dataset.sgPinSide, input.dataset.sgPinId, orig)
      }
      input.value = orig
      propertyBefore = store.snapshotDoc()
      store.saveGraph()
      callbacks.render()
    }
  })
  inspector.addEventListener("submit", (event) => {
    if (event.target.matches(".sg-pin-form")) {
      event.preventDefault()
      const side = event.target.dataset.sgAddPin
      const sg = store.getSubgraph(event.target.dataset.sgId)
      if (!sg) return
      const form = new FormData(event.target)
      const label = String(form.get("label") ?? "").trim()
      const type = String(form.get("type") ?? "Text")
      if (!label) return
      store.checkpoint()
      const listKey = side === "in" ? "inputs" : "outputs"
      sg[listKey] ??= []
      const usedIds = new Set(["in", "done", "failed", "error", ...sg[listKey].map((p) => p.id)])
      let pinId = (side === "in" ? "in_" : "out_") + crypto.randomUUID().slice(0, 6)
      while (usedIds.has(pinId)) pinId = (side === "in" ? "in_" : "out_") + crypto.randomUUID().slice(0, 6)
      sg[listKey].push({ id: pinId, label, type })
      store.saveGraph()
      callbacks.render()
      inspector.querySelector('.sg-pin-form[data-sg-add-pin="' + side + '"] [name="label"]')?.focus()
      return
    }
    if (!event.target.matches(".port-form")) return
    event.preventDefault()
    const form = new FormData(event.target)
    const label = String(form.get("label") ?? "").trim()
    if (!label) return
    store.checkpoint()
    const node = store.getNode(store.selected)
    node.custom.push(store.pin("custom-" + crypto.randomUUID().slice(0, 8), label, form.get("type"), form.has("multiple")))
    store.saveGraph()
    callbacks.render()
    inspector.querySelector('[name="label"]')?.focus()
  })

  function syncConfigControl(node, id) {
    if (store.selected !== node.id) return
    const control = inspector.querySelector('[data-config="' + CSS.escape(id) + '"]')
    if (control) control.value = node.config[id]
  }

  return { showLibrary, renderCatalog, renderVariableList, renderSubgraphList, editVariable, editSubgraph, deleteSelectedVariable, deleteSelectedSubgraph, renderInspector, refreshGraphFields, refreshProgressPanel, appendNodeTrace, syncConfigControl }
}
