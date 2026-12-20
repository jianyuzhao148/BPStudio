import { $, tile, escapeHtml, isDeleteShortcut } from "./icons"
import { readControl } from "./node-fields"
import { removeSubgraphPin, deleteSubgraph, countSubgraphCallers } from "./subgraphs"
import { createInspectorLibrary, type LibraryCanvasApi } from "./inspector-library"
import {
  fileAuditPreview,
  propertyFields,
  interfaceFields,
  renderSubgraphInspectorHtml,
  renderVariableInspectorHtml,
} from "./inspector-fields"
import type { SubgraphPreviewModel } from "./subgraph-dialog"
import type {
  BlueprintDoc,
  InspectorTab,
  NodeInstance,
  PortSide,
  StudioStore,
  TraceEntry,
} from "./types"

interface InspectorCanvasApi extends LibraryCanvasApi {
  resetConnection: () => void
  renderNodes: () => void
  renderBreadcrumb: () => void
  clearMediaCache: () => void
  collapseSelection: () => void
  toggleBreakpoint: (nodeId: string) => void
}

interface InspectorDialogsApi {
  openSettingsDialog: (tab?: string) => Promise<void> | void
  showSubgraph: (node: NodeInstance, view: SubgraphPreviewModel | null | undefined) => void
}

interface InspectorTraceViewApi {
  updateProgressPanel: (panel: HTMLElement, node: NodeInstance) => void
  appendTraceToPanel: (panel: HTMLElement, node: NodeInstance, entry: TraceEntry) => void
  openTraceDialog: (node: NodeInstance, initialTab?: string) => void
  copyOutputPin: (node: NodeInstance, pinId: string) => void
  handleCopyClick: (target: EventTarget | null) => boolean
}

interface InspectorCallbacks {
  render: () => void
  onRunNode: (nodeId: string | null, mode?: string) => void
  onRunTrigger?: (nodeId: string) => void
  onRetryFailed?: (nodeId: string) => void
  onTogglePin?: (nodeId: string) => void
  onEnterSubgraph?: (sgId: string | null | undefined) => void
}

type FormControl = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement

export function createInspector(
  store: StudioStore,
  canvas: InspectorCanvasApi,
  dialogs: InspectorDialogsApi,
  traceView: InspectorTraceViewApi,
  callbacks: InspectorCallbacks,
) {
  const inspector = $("inspector")!
  const { variableTypes } = store
  const { showLibrary, renderCatalog, renderVariableList, renderSubgraphList } = createInspectorLibrary(store, canvas, {
    editVariable: (id) => editVariable(id),
    editSubgraph: (id) => editSubgraph(id),
    onEnterSubgraph: callbacks.onEnterSubgraph,
  })

  function editVariable(id: string): void {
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

  function editSubgraph(id: string): void {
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

  function refreshGraphFields(): void {
    if (store.inspectorTab === "progress") return
    const focused = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null
    if (focused && inspector.contains(focused) && focused.matches("input,textarea")) {
      const formEl = focused.closest<HTMLFormElement>(".port-form, .sg-pin-form")
      if (formEl && !focused.value) {
        const selector = formEl.matches(".port-form")
          ? '.port-form[data-port-side="' + (formEl.dataset.portSide || "in") + '"] [name="label"]'
          : '.sg-pin-form[data-sg-add-pin="' + (formEl.dataset.sgAddPin || "in") + '"] [name="label"]'
        renderInspector()
        inspector.querySelector<HTMLInputElement>(selector)?.focus()
        return
      }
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

  function renderInspector(): void {
    renderInspectorContent()
    if (!store.locked) return
    const activeNode = !store.selectedSubgraph && !store.selectedVariable ? store.getNode(store.selected) : null
    const allowConfig = store.inspectorTab === "properties" && store.canEditNodeConfig(activeNode)
    for (const control of inspector.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input, textarea, select, button")) {
      if (control.matches('[data-tab], #progress-iteration, [data-run-node], [data-run-from], [data-run-trigger], [data-retry-failed], [data-toggle-pin], [data-open-trace], [data-open-child-run], [data-open-child-source], [data-copy-output], [data-trace-copy], [data-subgraph="view"], [data-enter-subgraph-id]')) continue
      if (allowConfig && control.matches("[data-config], [data-pick-file]")) continue
      control.disabled = true
    }
  }

  function renderInspectorContent(): void {
    const subgraph = store.getSubgraph(store.selectedSubgraph)
    if (subgraph) {
      $("inspector-title")!.textContent = "子蓝图签名"
      inspector.innerHTML = renderSubgraphInspectorHtml(store, subgraph)
      return
    }
    const variable = store.getVariable(store.selectedVariable)
    $("inspector-title")!.textContent = variable ? "变量属性" : "节点属性"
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
    const tabs: Array<[InspectorTab, string]> = [["properties", "属性"], ["interface", "引脚"], ["progress", "进度"]]
    const fields: Record<"properties" | "interface", (n: NodeInstance) => string> = {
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

  function refreshProgressPanel(node: NodeInstance): void {
    if (node.id === store.selected && store.inspectorTab === "progress") {
      const panel = $("node-progress-panel")
      const current = store.getNode(store.selected)
      if (panel && current) traceView.updateProgressPanel(panel, current)
    }
  }

  function appendNodeTrace(node: NodeInstance, event: { entry: TraceEntry }): void {
    if (node.id === store.selected && store.inspectorTab === "progress") {
      const panel = $("node-progress-panel")
      const current = store.getNode(store.selected)
      if (panel && current) traceView.appendTraceToPanel(panel, current, event.entry)
    }
  }

  async function changeVariable(
    input: { dataset: DOMStringMap; value?: string; valueAsNumber?: number },
    overrideValue?: unknown,
  ): Promise<void> {
    const current = store.getVariable(store.selectedVariable)
    if (!current || !store.graph) return
    const tab = store.activeTab
    const activeSgId = store.activeSubgraph?.id ?? null
    const before = store.snapshotDoc()
    const proposed = JSON.parse(before) as BlueprintDoc
    const proposedScope = activeSgId
      ? (proposed.subgraphs ?? []).find((sg) => sg.id === activeSgId)
      : proposed
    if (!proposedScope) return
    const variable = (proposedScope.variables ?? []).find(({ id }) => id === current.id)
    if (!variable) return
    const field = input.dataset.varField
    let removed = 0
    if (field === "name") variable.name = String(input.value ?? "").trim()
    else if (field === "defaultValue") {
      const editor = variableTypes[current.type]?.editor ?? "json"
      if (overrideValue !== undefined) variable.defaultValue = overrideValue
      else if (editor === "json") variable.defaultValue = JSON.parse(String(input.value ?? "null"))
      else if (editor === "number") variable.defaultValue = input.valueAsNumber
      else if (editor === "image") variable.defaultValue = { kind: "image", path: String(input.value ?? "").trim() }
      else if (editor === "file-ref") variable.defaultValue = { kind: "file", path: String(input.value ?? "").trim() }
      else variable.defaultValue = editor === "boolean" ? input.value === "true" : input.value
    } else if (field === "type" && input.value && input.value !== current.type) {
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
    let validated: BlueprintDoc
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

  function deleteSelectedVariable(): boolean {
    if (store.locked || !store.graph) return false
    const variable = store.getVariable(store.selectedVariable)
    if (!variable) return false
    const bindings = new Set(store.graph.nodes.filter((node) => node.config.variableId === variable.id).map((node) => node.id))
    if (!confirm("删除变量「" + variable.name + "」" + (bindings.size ? "及其 " + bindings.size + " 个取值或赋值节点" : "") + "？")) return true
    store.checkpoint()
    store.graph.variables = (store.graph.variables ?? []).filter((item) => item !== variable)
    store.graph.nodes = store.graph.nodes.filter((node) => !bindings.has(node.id))
    store.graph.edges = store.graph.edges.filter((edge) => !bindings.has(edge.from.nodeId) && !bindings.has(edge.to.nodeId))
    store.selectedVariable = null
    canvas.resetConnection()
    store.saveGraph()
    callbacks.render()
    return true
  }

  function deleteSelectedSubgraph(sgId = store.selectedSubgraph): boolean {
    if (store.locked || !sgId || !store.doc) return false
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
    const target = event.target as HTMLElement | null
    if (!target) return
    if (target.closest("[data-run-from]")) { callbacks.onRunNode(store.selected, "from"); return }
    if (target.closest("[data-run-node]")) { callbacks.onRunNode(store.selected); return }
    const runTrigger = target.closest<HTMLElement>("[data-run-trigger]")
    if (runTrigger?.dataset.runTrigger) { callbacks.onRunTrigger?.(runTrigger.dataset.runTrigger); return }
    const refreshNodeModels = target.closest<HTMLElement>("[data-refresh-node-models]")
    if (refreshNodeModels?.dataset.refreshNodeModels) {
      const providerId = refreshNodeModels.dataset.refreshNodeModels
      store.safe(async () => {
        const res = await store.refreshProviderModels(providerId)
        renderInspector()
        store.toast(res.message || "模型列表已刷新")
      })()
      return
    }
    const openSettings = target.closest<HTMLElement>("[data-open-settings]")
    if (openSettings) {
      store.safe(() => dialogs.openSettingsDialog(openSettings.dataset.openSettings))()
      return
    }
    const edit = target.closest<HTMLElement>("[data-edit-variable]")
    if (edit?.dataset.editVariable) {
      showLibrary("variables")
      editVariable(edit.dataset.editVariable)
      return
    }
    const varPick = target.closest("[data-var-pick-file]")
    if (varPick) {
      const variable = store.getVariable(store.selectedVariable)
      if (!variable || !store.activeTab) return
      const tabId = store.activeTab.id
      store.safe(async () => {
        const path = await store.bridge.file(tabId)
        if (!path || store.locked || store.getVariable(store.selectedVariable) !== variable) return
        const input = $("variable-default") as HTMLInputElement | null
        if (input) input.value = path
        const kind = variable.type === "Image" ? "image" : "file"
        await changeVariable({ dataset: { varField: "defaultValue" } as unknown as DOMStringMap }, { kind, path })
        renderInspector()
      })()
      return
    }
    if (target.closest("#delete-variable")) {
      deleteSelectedVariable()
      return
    }
    const file = target.closest<HTMLElement>("[data-pick-file]")
    const subgraph = target.closest<HTMLElement>("[data-subgraph]")
    if (file || subgraph) {
      const node = store.getNode(store.selected)
      if (!node || !store.activeTab) return
      const tabId = store.activeTab.id
      store.safe(async () => {
        if (file?.dataset.pickFile) {
          const path = await store.bridge.file(tabId)
          if (!path || !store.canEditNodeConfig(node) || store.getNode(node.id) !== node) return
          store.checkpoint()
          node.config[file.dataset.pickFile] = path
          canvas.clearMediaCache()
          store.saveGraph()
          callbacks.render()
        } else if (subgraph?.dataset.subgraph === "view") {
          const view = (await store.bridge.inspectNode(node.typeId, node.config)) as SubgraphPreviewModel | null
          if (store.getNode(node.id) !== node) return
          if (!view) throw new Error("此节点没有可预览的子图")
          dialogs.showSubgraph(node, view)
        } else if (subgraph) {
          const picked = (await store.bridge.pickJson(tabId, subgraph.dataset.subgraphTitle)) as { data?: unknown; name?: string } | null
          if (!picked || store.getNode(node.id) !== node) return
          const fieldId = subgraph.dataset.subgraphField || "workflow"
          const candidate = { ...node.config, [fieldId]: picked.data, workflowName: picked.name }
          const view = (await store.bridge.inspectNode(node.typeId, candidate)) as SubgraphPreviewModel | null
          if (store.locked || store.getNode(node.id) !== node) return
          if (!view) throw new Error("所选 JSON 不符合此节点的子图格式")
          store.checkpoint()
          node.config[fieldId] = picked.data
          node.config.workflowName = picked.name
          if (picked.name) node.name = picked.name
          store.saveGraph()
          callbacks.render()
          dialogs.showSubgraph(node, view)
        }
      })()
      return
    }
    if (traceView.handleCopyClick(target)) return
    if (target.closest("[data-retry-failed]")) {
      if (store.selected) callbacks.onRetryFailed?.(store.selected)
      return
    }
    if (target.closest("[data-toggle-pin]")) {
      if (store.selected) callbacks.onTogglePin?.(store.selected)
      return
    }
    const openTrace = target.closest<HTMLElement>("[data-open-trace]")
    if (openTrace) {
      const node = store.getNode(store.selected)
      if (node) traceView.openTraceDialog(node, openTrace.dataset.openTrace || "timeline")
      return
    }
    const copyOutput = target.closest<HTMLElement>("[data-copy-output]")
    if (copyOutput?.dataset.copyOutput) {
      const node = store.getNode(store.selected)
      if (node) traceView.copyOutputPin(node, copyOutput.dataset.copyOutput)
      return
    }
    const tab = target.closest<HTMLElement>("[data-tab]")
    if (tab?.dataset.tab) {
      store.inspectorTab = tab.dataset.tab as InspectorTab
      renderInspector()
      inspector.querySelector<HTMLElement>('[data-tab="' + store.inspectorTab + '"]')?.focus()
      return
    }
    if (target.closest("[data-collapse-selected]")) {
      canvas.collapseSelection()
      return
    }
    const enterSg = target.closest<HTMLElement>("[data-enter-subgraph-id]")
    if (enterSg) {
      callbacks.onEnterSubgraph?.(enterSg.dataset.enterSubgraphId)
      return
    }
    const editSg = target.closest<HTMLElement>("[data-edit-subgraph-id]")
    if (editSg?.dataset.editSubgraphId) {
      showLibrary("subgraphs")
      editSubgraph(editSg.dataset.editSubgraphId)
      return
    }
    const callSg = target.closest<HTMLElement>("[data-call-subgraph-id]")
    if (callSg?.dataset.callSubgraphId) {
      canvas.addSubgraphCall(callSg.dataset.callSubgraphId, canvas.centerPoint())
      return
    }
    const delSg = target.closest<HTMLElement>("[data-delete-subgraph]")
    if (delSg) {
      deleteSelectedSubgraph(delSg.dataset.deleteSubgraph)
      return
    }
    const delSgPin = target.closest<HTMLElement>("[data-sg-del-pin]")
    if (delSgPin?.dataset.sgDelPin && delSgPin.dataset.sgPinId && store.doc) {
      const sg = store.getSubgraph(delSgPin.dataset.sgId)
      if (!sg) return
      store.checkpoint()
      removeSubgraphPin(store.doc, sg, delSgPin.dataset.sgDelPin as PortSide, delSgPin.dataset.sgPinId)
      store.selectedEdge = -1
      canvas.resetConnection()
      store.saveGraph()
      callbacks.render()
      return
    }
    const resetPin = target.closest<HTMLElement>("[data-reset-pin-id]")
    if (resetPin?.dataset.resetPinSide && resetPin.dataset.resetPinId) {
      const node = store.getNode(store.selected)
      if (!node) return
      const before = store.snapshotDoc()
      if (store.renamePin(node, resetPin.dataset.resetPinSide as PortSide, resetPin.dataset.resetPinId, "")) {
        store.checkpoint(before)
        store.saveGraph()
        callbacks.render()
      }
      return
    }
    const removeOutBtn = target.closest<HTMLElement>("[data-remove-output-port]")
    if (removeOutBtn?.dataset.removeOutputPort && store.graph) {
      const node = store.getNode(store.selected)
      if (!node) return
      const id = removeOutBtn.dataset.removeOutputPort
      store.checkpoint()
      node.customOutputs = (node.customOutputs ?? []).filter((port) => port.id !== id)
      store.graph.edges = store.graph.edges.filter(({ from }) => from.nodeId !== node.id || from.pinId !== id)
      store.selectedEdge = -1
      canvas.resetConnection()
      store.saveGraph()
      callbacks.render()
      return
    }
    const button = target.closest<HTMLElement>("[data-remove-port]")
    if (!button?.dataset.removePort || !store.graph) return
    const node = store.getNode(store.selected)
    if (!node) return
    const id = button.dataset.removePort
    store.checkpoint()
    node.custom = (node.custom ?? []).filter((port) => port.id !== id)
    store.graph.edges = store.graph.edges.filter(({ to }) => to.nodeId !== node.id || to.pinId !== id)
    const bindings = node.config.bindings as Record<string, unknown> | undefined
    if (bindings && Object.hasOwn(bindings, id)) {
      const next = { ...bindings }
      delete next[id]
      node.config.bindings = next
    }
    delete node.config[id]
    store.selectedEdge = -1
    canvas.resetConnection()
    store.saveGraph()
    callbacks.render()
  })

  let propertyBefore: string | undefined
  inspector.addEventListener("focusin", (event) => {
    const target = event.target as FormControl | null
    if (target?.matches("[data-config], [data-sg-name], [data-pin-label], [data-sg-pin-label]")) {
      propertyBefore = store.snapshotDoc()
      if (target.matches("[data-pin-label], [data-sg-pin-label]")) {
        target.dataset.origLabel = target.value
      }
    }
  })
  inspector.addEventListener("input", (event) => {
    const input = event.target as FormControl
    if (input.dataset.pinLabel) {
      const node = store.getNode(store.selected)
      if (!node || !input.dataset.pinSide || !input.dataset.pinId) return
      if (store.renamePin(node, input.dataset.pinSide as PortSide, input.dataset.pinId, input.value)) {
        canvas.renderNodes()
        store.saveGraph()
      }
      return
    }
    if (input.dataset.sgPinLabel) {
      const sg = store.getSubgraph(input.dataset.sgId)
      if (!sg || !input.dataset.sgPinSide || !input.dataset.sgPinId) return
      if (store.renameSubgraphPin(sg, input.dataset.sgPinSide as PortSide, input.dataset.sgPinId, input.value)) {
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
    if (!input.dataset.config || input.tagName === "SELECT" || (input as HTMLInputElement).type === "checkbox") return
    const node = store.getNode(store.selected)
    if (!node || !store.canEditNodeConfig(node)) return
    node.config[input.dataset.config] = readControl(input)
    store.saveGraph()
    canvas.renderNodes()
  })
  inspector.addEventListener("change", (event) => {
    const input = event.target as FormControl
    if (input.dataset.pinLabel) {
      const node = store.getNode(store.selected)
      if (!node || !input.dataset.pinSide || !input.dataset.pinId) return
      store.renamePin(node, input.dataset.pinSide as PortSide, input.dataset.pinId, input.value)
      if (propertyBefore && propertyBefore !== store.snapshotDoc()) store.checkpoint(propertyBefore)
      propertyBefore = store.snapshotDoc()
      store.saveGraph()
      callbacks.render()
      return
    }
    if (input.dataset.sgPinLabel) {
      const sg = store.getSubgraph(input.dataset.sgId)
      if (!sg || !input.dataset.sgPinSide || !input.dataset.sgPinId) return
      const side = input.dataset.sgPinSide as PortSide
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
      const blocked = nextId ? store.blockedSubgraphReason(nextId) : null
      if (blocked) {
        store.toast(blocked)
        renderInspector()
        return
      }
      store.safe(async () => {
        const tab = store.activeTab
        const before = store.snapshotDoc()
        const proposed = JSON.parse(before) as BlueprintDoc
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
      const current = new Set(Array.isArray(node.config[key]) ? (node.config[key] as string[]) : [])
      if ((input as HTMLInputElement).checked) current.add(input.value)
      else current.delete(input.value)
      node.config[key] = [...current]
      store.saveGraph()
      canvas.renderNodes()
      return
    }
    if (input.id === "progress-iteration") {
      const record = store.selected ? store.nodeRun(store.selected) : null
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
    const immediateCommit = input.tagName === "SELECT" || (input as HTMLInputElement).type === "checkbox"
    if (immediateCommit) store.checkpoint()
    else if (propertyBefore && propertyBefore !== store.snapshotDoc()) store.checkpoint(propertyBefore)
    const value = readControl(input)
    const changed = value !== node.config[input.dataset.config]
    node.config[input.dataset.config] = value
    propertyBefore = store.snapshotDoc()
    if (!immediateCommit) {
      store.saveGraph()
      if (changed) canvas.renderNodes()
      return
    }
    store.saveGraph()
    callbacks.render()
  })
  inspector.addEventListener("focusout", (event) => {
    const target = event.target as FormControl | null
    if (target?.matches("[data-var-field]:not(select)")) store.safe(() => changeVariable(target))()
  })
  inspector.addEventListener("keydown", (event) => {
    const target = event.target as HTMLElement | null
    if (!target) return
    if (!store.locked && isDeleteShortcut(event) && !target.matches("input,textarea,select,[contenteditable]")) {
      const rowDel = target.closest(".port-row, .port-list-row, .sg-pin-row, .binding-row")
        ?.querySelector<HTMLButtonElement>("[data-sg-del-pin], [data-remove-port], [data-remove-output-port]")
      if (rowDel && !rowDel.disabled) {
        event.preventDefault()
        event.stopPropagation()
        rowDel.click()
        return
      }
    }
    if (event.key === "Enter" && target.matches("input[data-var-field], input[data-sg-name], input[data-pin-label], input[data-sg-pin-label]")) {
      event.preventDefault()
      target.blur()
    } else if (event.key === "Escape" && target.matches("input[data-pin-label], input[data-sg-pin-label]")) {
      event.preventDefault()
      const input = target as HTMLInputElement
      const orig = input.dataset.origLabel ?? ""
      if (input.dataset.pinLabel && input.dataset.pinSide && input.dataset.pinId) {
        const node = store.getNode(store.selected)
        if (node) store.renamePin(node, input.dataset.pinSide as PortSide, input.dataset.pinId, orig)
      } else if (input.dataset.sgPinLabel && input.dataset.sgPinSide && input.dataset.sgPinId) {
        const sg = store.getSubgraph(input.dataset.sgId)
        if (sg) store.renameSubgraphPin(sg, input.dataset.sgPinSide as PortSide, input.dataset.sgPinId, orig)
      }
      input.value = orig
      propertyBefore = store.snapshotDoc()
      store.saveGraph()
      callbacks.render()
    }
  })
  inspector.addEventListener("submit", (event) => {
    const formEl = event.target as HTMLFormElement | null
    if (!formEl) return
    if (formEl.matches(".sg-pin-form")) {
      event.preventDefault()
      const side = formEl.dataset.sgAddPin as PortSide | undefined
      const sg = store.getSubgraph(formEl.dataset.sgId)
      if (!sg || !side) return
      const form = new FormData(formEl)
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
      inspector.querySelector<HTMLInputElement>('.sg-pin-form[data-sg-add-pin="' + side + '"] [name="label"]')?.focus()
      return
    }
    if (!formEl.matches(".port-form")) return
    event.preventDefault()
    const form = new FormData(formEl)
    const label = String(form.get("label") ?? "").trim()
    const type = String(form.get("type") ?? "Any")
    if (!label) return
    const node = store.getNode(store.selected)
    if (!node) return
    const side = formEl.dataset.portSide === "out" ? "out" : "in"
    if (side === "out") {
      if (!/^[A-Za-z0-9_.-]+$/.test(label)) {
        store.toast("自定义输出引脚名需为英文/数字/下划线字段名（对应返回对象键）")
        return
      }
      if (type === "Exec" || store.pins(node, "out").some((p) => p.id === label)) {
        store.toast("输出引脚「" + label + "」已存在或类型为保留类型")
        return
      }
      store.checkpoint()
      node.customOutputs ??= []
      node.customOutputs.push(store.pin(label, label, type, false))
    } else {
      store.checkpoint()
      node.custom ??= []
      node.custom.push(store.pin("custom-" + crypto.randomUUID().slice(0, 8), label, type, form.has("multiple")))
    }
    store.saveGraph()
    callbacks.render()
    inspector.querySelector<HTMLInputElement>('.port-form[data-port-side="' + side + '"] [name="label"]')?.focus()
  })

  function syncConfigControl(node: NodeInstance, id: string): void {
    if (store.selected !== node.id) return
    const control = inspector.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('[data-config="' + CSS.escape(id) + '"]')
    if (control) control.value = String(node.config[id] ?? "")
  }

  return {
    showLibrary,
    renderCatalog,
    renderVariableList,
    renderSubgraphList,
    editVariable,
    editSubgraph,
    deleteSelectedVariable,
    deleteSelectedSubgraph,
    renderInspector,
    refreshGraphFields,
    refreshProgressPanel,
    appendNodeTrace,
    syncConfigControl,
  }
}
