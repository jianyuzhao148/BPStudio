import { $, icon, tile, escapeHtml } from "./icons"
import { createEmptySubgraph } from "./subgraphs"
import type { LibraryTab, StudioStore, VariableDef } from "./types"

export interface LibraryCanvasApi {
  viewport: HTMLElement
  screenToWorld: (x: number, y: number) => { x: number; y: number }
  centerPoint: () => { x: number; y: number }
  addNode: (typeId: string, point: { x: number; y: number }) => void
  addVariableNode: (variable: VariableDef | undefined, access: "get" | "set", point: { x: number; y: number }) => void
  addSubgraphCall: (sgId: string, point?: { x: number; y: number }) => boolean | void
}

export interface LibraryHooks {
  editVariable: (id: string) => void
  editSubgraph: (id: string) => void
  onEnterSubgraph?: (sgId: string | null | undefined) => void
}

export function createInspectorLibrary(
  store: StudioStore,
  canvas: LibraryCanvasApi,
  hooks: LibraryHooks,
) {
  const catalog = $("catalog")!

  function showLibrary(mode: LibraryTab): void {
    store.libraryTab = mode
    $("show-nodes")!.setAttribute("aria-selected", String(mode === "nodes"))
    $("show-variables")!.setAttribute("aria-selected", String(mode === "variables"))
    $("show-subgraphs")?.setAttribute("aria-selected", String(mode === "subgraphs"))
    $("catalog-search")!.hidden = $("catalog-hint")!.hidden = catalog.hidden = mode !== "nodes"
    $("variables-panel")!.hidden = mode !== "variables"
    const sgPanel = $("subgraphs-panel")
    if (sgPanel) sgPanel.hidden = mode !== "subgraphs"
  }

  function renderCatalog(): void {
    const search = ($("search") as HTMLInputElement).value.trim().toLowerCase()
    catalog.innerHTML = store.categories.map(([category, keys]) => {
      const matching = keys.filter((key) => (store.registry[key].label + " " + key + " " + category).toLowerCase().includes(search))
      if (!matching.length) return ""
      return '<details open><summary>' + icon("chevron") + escapeHtml(category) + '</summary><div class="catalog-list">'
        + matching.map((key) => {
          const def = store.registry[key]
          return '<button type="button" class="catalog-item" data-add="' + escapeHtml(key) + '" draggable="true">'
            + tile(def) + '<span>' + escapeHtml(def.label) + '</span><span class="add">' + icon("plus") + '</span></button>'
        }).join("") + '</div></details>'
    }).join("") || '<p class="empty">没有匹配的节点。</p>'
  }

  function renderVariableList(): void {
    $("variable-list")!.innerHTML = (store.graph?.variables ?? []).map((variable) => '<button type="button" draggable="true" class="variable-row" data-variable="'
      + escapeHtml(variable.id) + '" aria-pressed="' + (variable.id === store.selectedVariable) + '"><i class="variable-dot '
      + store.wireClass(variable.type) + '"></i><span class="variable-label">' + escapeHtml(variable.name)
      + '</span>' + store.tag(variable.type) + '</button>').join("") || '<p class="variable-hint">还没有变量。</p>'
    const available = Boolean(store.getVariable(store.selectedVariable))
    const getBtn = $("get-variable") as HTMLButtonElement
    const setBtn = $("set-variable") as HTMLButtonElement
    getBtn.disabled = setBtn.disabled = store.locked || !available
  }

  function renderSubgraphList(): void {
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
    const callBtn = $("call-subgraph") as HTMLButtonElement | null
    const enterBtn = $("enter-subgraph") as HTMLButtonElement | null
    if (callBtn) callBtn.disabled = store.locked || !available
    if (enterBtn) enterBtn.disabled = !available
  }

  $("show-nodes")!.onclick = () => showLibrary("nodes")
  $("show-variables")!.onclick = () => showLibrary("variables")
  const showSgBtn = $("show-subgraphs")
  if (showSgBtn) showSgBtn.onclick = () => showLibrary("subgraphs")
  $("search")!.addEventListener("input", renderCatalog)
  catalog.addEventListener("click", (event) => {
    const item = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-add]")
    if (item?.dataset.add) canvas.addNode(item.dataset.add, canvas.screenToWorld(canvas.viewport.clientWidth * .48, canvas.viewport.clientHeight * .47))
  })
  catalog.addEventListener("dragstart", (event) => {
    const item = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-add]")
    if (item?.dataset.add && event.dataTransfer) {
      event.dataTransfer.setData("text/blueprint-node", item.dataset.add)
      event.dataTransfer.effectAllowed = "copy"
    }
  })
  $("add-variable")!.onclick = () => {
    if (!store.graph) return
    store.checkpoint()
    store.graph.variables ??= []
    let name = "新变量"
    let suffix = 1
    while (store.graph.variables.some((item) => item.name === name)) name = "新变量 " + ++suffix
    const variable: VariableDef = { id: crypto.randomUUID(), name, type: "Text", defaultValue: "" }
    store.graph.variables.push(variable)
    hooks.editVariable(variable.id)
    store.saveGraph()
    ;($("variable-name") as HTMLInputElement | null)?.select()
  }
  $("variable-list")!.addEventListener("click", (event) => {
    const row = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-variable]")
    if (row?.dataset.variable) hooks.editVariable(row.dataset.variable)
  })
  $("variable-list")!.addEventListener("dragstart", (event) => {
    const row = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-variable]")
    if (!row?.dataset.variable || !event.dataTransfer) return
    event.dataTransfer.setData("text/blueprint-variable", row.dataset.variable)
    event.dataTransfer.effectAllowed = "copy"
  })
  $("get-variable")!.onclick = () => canvas.addVariableNode(store.getVariable(store.selectedVariable), "get", canvas.centerPoint())
  $("set-variable")!.onclick = () => canvas.addVariableNode(store.getVariable(store.selectedVariable), "set", canvas.centerPoint())

  const addSgBtn = $("add-subgraph")
  if (addSgBtn) {
    addSgBtn.onclick = () => {
      if (!store.doc) return
      store.checkpoint()
      const sg = createEmptySubgraph(store.doc)
      store.saveGraph()
      hooks.editSubgraph(sg.id)
      ;($("subgraph-name") as HTMLInputElement | null)?.select()
      store.toast("已创建子蓝图「" + sg.name + "」")
    }
  }
  $("subgraph-list")?.addEventListener("click", (event) => {
    const row = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-subgraph-item]")
    if (row?.dataset.subgraphItem) hooks.editSubgraph(row.dataset.subgraphItem)
  })
  $("subgraph-list")?.addEventListener("dblclick", (event) => {
    const row = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-subgraph-item]")
    if (row?.dataset.subgraphItem) hooks.onEnterSubgraph?.(row.dataset.subgraphItem)
  })
  $("subgraph-list")?.addEventListener("dragstart", (event) => {
    const row = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-subgraph-item]")
    if (!row?.dataset.subgraphItem || !event.dataTransfer) return
    event.dataTransfer.setData("text/blueprint-subgraph", row.dataset.subgraphItem)
    event.dataTransfer.effectAllowed = "copy"
  })
  const callSgBtn = $("call-subgraph")
  if (callSgBtn) callSgBtn.onclick = () => { if (store.selectedSubgraph) canvas.addSubgraphCall(store.selectedSubgraph, canvas.centerPoint()) }
  const enterSgBtn = $("enter-subgraph")
  if (enterSgBtn) enterSgBtn.onclick = () => hooks.onEnterSubgraph?.(store.selectedSubgraph)

  return { showLibrary, renderCatalog, renderVariableList, renderSubgraphList }
}
