import { $, tile, escapeHtml, deleteShortcutLabel } from "./icons"
import { createCanvasRenamer } from "./canvas-rename"
import type { CanvasRendererApi } from "./canvas-render"
import type {
  BlueprintDoc,
  CaptureGraphEdit,
  ConnectionPlan,
  Edge,
  NodeInstance,
  PinRef,
  PortSide,
  StudioStore,
  VariableDef,
} from "./types"

export interface CanvasPointerState {
  lastPointerWorld: { x: number; y: number } | null
  pointerInsideViewport: boolean
}

export interface CanvasActionsCallbacks {
  render: () => void
  onSelectChange?: () => void
  onRunNode?: (nodeId: string | null, mode?: string) => void
  onTogglePin?: (nodeId: string | null) => void
}

export interface CanvasActionsApi {
  markDropTarget: (port: HTMLElement | null, valid?: boolean) => void
  closeWireMenu: () => void
  closeContextMenu: () => void
  resetConnection: () => void
  portRef: (element: HTMLElement) => PinRef & { side: PortSide }
  evaluateDrop: (
    origin: PinRef & { side: PortSide },
    target: PinRef & { side: PortSide },
    moving: Edge[],
    edit: CaptureGraphEdit,
  ) => Promise<ConnectionPlan>
  applyConnections: (plan: ConnectionPlan) => void
  showWireTip: (message: string, state?: string) => void
  clickPort: (ref: PinRef & { side: PortSide }) => Promise<void>
  openWireMenu: (origin: PinRef & { side: PortSide }, x: number, y: number) => Promise<void>
  openVariableMenu: (variable: VariableDef, x: number, y: number) => void
  openContextMenu: (x: number, y: number, cardId: string | null) => void
  addNode: (
    typeId: string,
    point: { x: number; y: number },
    origin?: (PinRef & { side: PortSide }) | null,
    pinId?: string | null,
    config?: Record<string, unknown>,
    name?: string,
  ) => Promise<void>
  addVariableNode: (variable: VariableDef | undefined, mode: string, point: { x: number; y: number }) => void
  addSubgraphCall: (sgId: string, point?: { x: number; y: number }) => boolean
  collapseSelection: () => Promise<boolean>
  disconnect: (edges: Edge[]) => void
  toggleBreakpoint: (nodeId: string) => void
  runAutoLayout: () => Promise<void>
  addCommentBox: () => void
  selectAll: () => boolean
  copySelected: (options?: { silent?: boolean }) => boolean
  cutSelected: () => boolean
  pasteClipboard: (targetWorld?: { x: number; y: number } | null) => boolean
  duplicateSelected: () => boolean
  deleteSelection: () => void
  startInlineRename: (nodeId: string) => void
  startPinRename: (nodeId: string, side: PortSide, pinId: string) => void
  startCommentRename: (commentId: string) => void
}

export function createCanvasActions(
  store: StudioStore,
  renderer: CanvasRendererApi,
  pointerState: CanvasPointerState,
  callbacks: CanvasActionsCallbacks,
): CanvasActionsApi {
  const { registry } = store
  const { viewport, snapCoord, screenToWorld, centerPoint, measureNodeSizes, pinElement, renderNodes, renderComments, syncSelectionVisuals, fit } = renderer

  function markDropTarget(port: HTMLElement | null, valid = false): void {
    if (store.dropTarget) store.dropTarget.classList.remove("can-drop", "invalid-drop")
    store.dropTarget = port
    if (port) port.classList.add(valid ? "can-drop" : "invalid-drop")
  }

  function closeWireMenu(): void {
    store.wireMenu = null
    $("wire-menu").hidden = true
  }

  function closeContextMenu(): void {
    const menu = $("context-menu")
    if (menu) menu.hidden = true
  }

  function resetConnection(): void {
    store.pendingPort = null
    store.pointerWorld = null
    $("wire-tip").hidden = true
    closeWireMenu()
    closeContextMenu()
    markDropTarget(null)
  }

  function portRef(element: HTMLElement): PinRef & { side: PortSide } {
    return {
      nodeId: element.dataset.node ?? "",
      pinId: element.dataset.pin ?? "",
      side: (element.dataset.side === "out" ? "out" : "in"),
    }
  }

  function edgeBetween(a: PinRef & { side: PortSide }, b: PinRef & { side: PortSide }): Edge {
    const [from, to] = a.side === "out" ? [a, b] : [b, a]
    return store.connection(from.nodeId, from.pinId, to.nodeId, to.pinId)
  }

  async function planConnections(
    changes: Array<{ before?: Edge | null; edge: Edge }>,
    edit: CaptureGraphEdit,
    doc: BlueprintDoc | null = store.doc,
  ): Promise<ConnectionPlan> {
    if (!doc || !store.graph) return { edges: [], changed: false, replaced: 0, error: "无活动画布" }
    const request = changes.map(({ before, edge }) => ({
      edge,
      before: before ? store.graph!.edges.indexOf(before) : null,
    }))
    try {
      return await store.bridge.planConnections(doc, edit.subgraphId, request)
    } catch (error) {
      return { edges: [], changed: false, replaced: 0, error: error?.message ?? String(error) }
    }
  }

  async function evaluateDrop(
    origin: PinRef & { side: PortSide },
    target: PinRef & { side: PortSide },
    moving: Edge[],
    edit: CaptureGraphEdit,
  ): Promise<ConnectionPlan> {
    if (moving.length) {
      if (origin.side !== target.side) return { edges: [], changed: false, replaced: 0, error: "改接时请选择同方向的引脚" }
      if (store.samePin(origin, target)) return { edges: store.graph?.edges ?? [], changed: false, replaced: 0 }
      return planConnections(moving.map((before) => ({
        before,
        edge: origin.side === "in"
          ? store.connection(before.from.nodeId, before.from.pinId, target.nodeId, target.pinId)
          : store.connection(target.nodeId, target.pinId, before.to.nodeId, before.to.pinId),
      })), edit)
    }
    if (origin.side === target.side) return { edges: [], changed: false, replaced: 0, error: "请连接一个输入引脚和一个输出引脚" }
    return planConnections([{ edge: edgeBetween(origin, target) }], edit)
  }

  function applyConnections(plan: ConnectionPlan): void {
    if (plan.changed && store.graph) {
      store.checkpoint()
      store.graph.edges = plan.edges
      store.saveGraph()
    }
    store.selectedEdge = -1
    resetConnection()
    callbacks.render()
  }

  function showWireTip(message: string, state = ""): void {
    const tip = $("wire-tip")
    tip.textContent = message
    tip.className = "wire-tip" + (state ? " " + state : "")
    tip.hidden = false
  }

  async function clickPort(ref: PinRef & { side: PortSide }): Promise<void> {
    if (!store.pendingPort) {
      const port = store.getPort(ref)
      if (!port) return
      store.pendingPort = ref
      const direction = ref.side === "out" ? "输入" : "输出"
      showWireTip("选择 " + port.type + " " + direction + "引脚 · Esc 取消")
      pinElement(ref)?.classList.add("pending")
      return
    }
    if (store.samePin(store.pendingPort, ref) && store.pendingPort.side === ref.side) {
      resetConnection()
      renderNodes()
      return
    }
    const origin = store.pendingPort
    const edit = store.captureGraphEdit()
    const plan = await evaluateDrop(origin, ref, [], edit)
    if (!edit.isCurrent() || store.pendingPort !== origin) return
    if (plan.error) showWireTip(plan.error, "invalid-drop")
    else applyConnections(plan)
  }

  function positionCanvasMenu(menu: HTMLElement, x: number, y: number): void {
    menu.hidden = false
    menu.style.left = Math.max(8, Math.min(x, viewport.clientWidth - menu.offsetWidth - 8)) + "px"
    menu.style.top = Math.max(8, Math.min(y, viewport.clientHeight - menu.offsetHeight - 8)) + "px"
  }

  function renderWireList(query = ""): void {
    const list = $("wire-menu")?.querySelector(".wire-menu-list")
    const choices = store.wireMenu?.choices
    if (!list || !choices) return
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    const items: string[] = []
    for (let index = 0; index < choices.length; index++) {
      const choice = choices[index]
      if (tokens.length && !tokens.every((token) => choice.searchText.includes(token))) continue
      const def = registry[choice.key]
      items.push(
        '<button type="button" class="catalog-item" data-wire-choice="' + index + '">' + tile(def)
        + '<span>' + escapeHtml(def.label) + " · " + escapeHtml(choice.label) + '</span></button>'
      )
    }
    list.innerHTML = items.length ? items.join("") : '<p class="empty" style="padding:6px">无匹配兼容节点</p>'
  }

  async function openWireMenu(origin: PinRef & { side: PortSide }, x: number, y: number): Promise<void> {
    if (!store.doc) return
    const opposite = origin.side === "in" ? "outputs" : "inputs"
    const type = store.getPort(origin)?.type
    if (!type) return
    const edit = store.captureGraphEdit()
    const pending = { origin }
    store.wireMenu = pending
    let matches
    try {
      matches = await store.bridge.compatiblePins(store.doc, edit.subgraphId, origin)
    } catch (error) {
      if (store.wireMenu === pending) {
        closeWireMenu()
        store.toast(error?.message ?? String(error))
      }
      return
    }
    if (store.wireMenu !== pending) return
    if (!edit.isCurrent()) {
      closeWireMenu()
      return
    }
    const pinsByType = new Map<string, Set<string>>()
    for (const { typeId, pinId } of matches) {
      if (!pinsByType.has(typeId)) pinsByType.set(typeId, new Set())
      pinsByType.get(typeId)!.add(pinId)
    }
    const categoryByKey = new Map<string, string>()
    for (const [cat, keys] of store.categories) {
      for (const key of keys) categoryByKey.set(key, cat)
    }
    const choices = Object.entries(registry)
      .filter(([key]) => pinsByType.has(key))
      .flatMap(([key, def]) => {
        const aliases = [def.script?.alias, ...(def.script?.aliases ?? [])].filter(Boolean).join(" ")
        const cat = categoryByKey.get(key) ?? ""
        return def[opposite]
          .filter((port) => pinsByType.get(key)!.has(port.id))
          .map((port) => ({
            key,
            pinId: port.id,
            label: port.label,
            searchText: [def.label, key, cat, aliases, port.label, port.id].join(" ").toLowerCase(),
          }))
      })
    if (!choices.length) {
      closeWireMenu()
      store.toast("节点库中没有兼容的 " + type + " 引脚")
      return
    }
    store.wireMenu = { origin, point: screenToWorld(x, y), choices }
    const menu = $("wire-menu")
    menu.innerHTML = '<div class="wire-menu-heading">添加兼容节点 · ' + escapeHtml(type) + '</div>'
      + '<input id="wire-search" placeholder="搜索兼容节点或引脚…" autocomplete="off">'
      + '<div class="wire-menu-list"></div>'
    renderWireList("")
    positionCanvasMenu(menu, x, y)
    $("wire-search")?.focus()
  }

  function openVariableMenu(variable: VariableDef, x: number, y: number): void {
    resetConnection()
    store.wireMenu = { variableId: variable.id, point: screenToWorld(x, y) }
    const menu = $("wire-menu")
    menu.innerHTML = '<div class="wire-menu-heading">' + escapeHtml(variable.name) + '</div><div class="wire-menu-list">'
      + [["get", "取值"], ["set", "赋值"]].map(([key, label]) => '<button type="button" class="catalog-item" data-variable-choice="'
        + key + '">' + tile(registry["data.variable." + key]) + '<span>' + label + '</span></button>').join("") + '</div>'
    positionCanvasMenu(menu, x, y)
    menu.querySelector<HTMLButtonElement>("button")?.focus()
  }

  let contextWorld = { x: 0, y: 0 }
  function renderContextList(query = ""): void {
    const list = $("context-menu")?.querySelector(".context-menu-list")
    if (!list) return
    const q = query.trim().toLowerCase()
    const items = store.categories.flatMap(([cat, keys]) =>
      keys.filter((key) => !q || (registry[key].label + " " + key + " " + cat).toLowerCase().includes(q))
        .map((key) => ({ key, cat, def: registry[key] })))
    list.innerHTML = items.length
      ? items.map(({ key, def }) =>
        '<button type="button" class="catalog-item" data-ctx-add="' + escapeHtml(key) + '">' + tile(def)
        + '<span>' + escapeHtml(def.label) + '</span></button>'
      ).join("")
      : '<p class="empty" style="padding:6px">无匹配节点</p>'
  }

  function openContextMenu(x: number, y: number, cardId: string | null): void {
    if (!store.graph) return
    resetConnection()
    contextWorld = screenToWorld(x, y)
    const hasSelection = store.selectedNodes.size > 0 || Boolean(store.selected)
    const hasClipboard = Boolean(store.clipboard?.nodes?.length)
    const hasNodes = store.graph.nodes.length > 0
    const menu = $("context-menu")
    menu.innerHTML = '<div class="context-menu-actions">'
      + (cardId && store.selectedNodes.size === 1 && store.canRunNode(store.getNode(cardId))
        ? '<button type="button" class="button secondary small" data-ctx-op="run-node">仅运行此节点</button>' : "")
      + (cardId && store.selectedNodes.size === 1 && (store.getNodeActivation(cardId)?.replaySnapshot as Record<string, unknown> | null)?.continuation
        ? '<button type="button" class="button secondary small" data-ctx-op="run-from">从此节点运行</button>' : "")
      + (cardId && store.selectedNodes.size === 1 && store.canPinNode(store.getNode(cardId))
          && (store.isNodePinned(cardId) || store.getNodeActivation(cardId)?.replaySnapshot?.outputValues)
        ? '<button type="button" class="button secondary small" data-ctx-op="toggle-pin">'
          + (store.isNodePinned(cardId) ? "解除锁定" : "锁定输出") + '</button>' : "")
      + (hasSelection ? '<button type="button" class="button secondary small" data-ctx-op="collapse" title="Ctrl+G">折叠为子图</button>' : "")
      + (hasSelection ? '<button type="button" class="button secondary small" data-ctx-op="copy" title="Ctrl+C">复制</button>' : "")
      + (hasSelection ? '<button type="button" class="button secondary small" data-ctx-op="cut" title="Ctrl+X">剪切</button>' : "")
      + (hasSelection ? '<button type="button" class="button secondary small" data-ctx-op="duplicate" title="Ctrl+D">副本</button>' : "")
      + (hasClipboard ? '<button type="button" class="button secondary small" data-ctx-op="paste" title="Ctrl+V">粘贴</button>' : "")
      + (hasSelection ? '<button type="button" class="button secondary small" data-ctx-op="delete" title="' + escapeHtml(deleteShortcutLabel) + '">删除</button>' : "")
      + (hasNodes ? '<button type="button" class="button secondary small" data-ctx-op="select-all" title="Ctrl+A">全选</button>' : "")
      + '<button type="button" class="button secondary small" data-ctx-op="comment" title="C">添加注释</button>'
      + '<button type="button" class="button secondary small" data-ctx-op="layout" title="Ctrl+Shift+L">整理布局</button>'
      + '</div><input id="ctx-search" placeholder="搜索并添加节点…" autocomplete="off">'
      + '<div class="context-menu-list"></div>'
    renderContextList("")
    positionCanvasMenu(menu, x, y)
    $("ctx-search")?.focus()
  }

  async function addNode(
    typeId: string,
    point: { x: number; y: number },
    origin?: (PinRef & { side: PortSide }) | null,
    pinId?: string | null,
    config?: Record<string, unknown>,
    name?: string,
  ): Promise<void> {
    if (store.locked || !store.graph) return
    if (store.activeSubgraph && store.registry[typeId]?.entry) {
      store.toast("子蓝图内请使用「子蓝图输入」作为入口，不可添加主蓝图入口或触发器节点")
      return
    }
    const edit = store.captureGraphEdit()
    const node = store.graphNode(crypto.randomUUID(), typeId, snapCoord(point.x), snapCoord(point.y), config, name)
    if (origin && pinId) {
      const doc = JSON.parse(edit.before) as BlueprintDoc
      const graph = edit.subgraphId ? doc.subgraphs?.find(({ id }) => id === edit.subgraphId) : doc
      graph?.nodes.push(node)
      const other: PinRef & { side: PortSide } = { nodeId: node.id, pinId, side: origin.side === "in" ? "out" : "in" }
      const plan = await planConnections([{ edge: edgeBetween(origin, other) }], edit, doc)
      if (!edit.isCurrent()) return
      if (plan.error) {
        store.toast(plan.error)
        return
      }
      store.graph.edges = plan.edges
    }
    store.graph.nodes.push(node)
    store.checkpoint(edit.before)
    store.setSelection([node.id])
    store.selectedVariable = null
    store.selectedSubgraph = null
    store.selectedEdge = -1
    store.inspectorTab = "properties"
    document.body.classList.remove("library-open")
    store.saveGraph()
    callbacks.render()
  }

  function addVariableNode(variable: VariableDef | undefined, mode: string, point: { x: number; y: number }): void {
    if (!variable) return
    const config: Record<string, unknown> = { variableId: variable.id }
    if (mode === "set") config.value = structuredClone(variable.defaultValue)
    void addNode("data.variable." + mode, point, null, null, config)
  }

  function addSubgraphCall(sgId: string, point = centerPoint()): boolean {
    const sg = store.getSubgraph(sgId)
    if (!sg) return false
    const blocked = store.blockedSubgraphReason(sg.id)
    if (blocked) {
      store.toast(blocked)
      return false
    }
    void addNode("flow.subgraph", point, null, null, { subgraphId: sg.id }, sg.name)
    return true
  }

  function selectedNodeIds(): string[] {
    return store.selectedNodes.size ? [...store.selectedNodes] : (store.selected ? [store.selected] : [])
  }

  async function collapseSelection(): Promise<boolean> {
    if (!store.doc) return false
    const ids = selectedNodeIds()
    if (!ids.length) {
      store.toast("请先框选或选中至少 1 个节点")
      return false
    }
    const edit = store.captureGraphEdit()
    try {
      const result = await store.bridge.collapseSubgraph(store.doc, edit.subgraphId, ids)
      if (!edit.isCurrent()) return false
      store.checkpoint(edit.before)
      store.doc = result.doc
      store.syncScope()
      store.setSelection([result.callNodeId])
      store.selectedVariable = null
      store.selectedSubgraph = null
      store.selectedEdge = -1
      store.inspectorTab = "properties"
      resetConnection()
      store.saveGraph()
      callbacks.render()
      store.toast("已折叠 " + ids.length + " 个节点为子蓝图「" + result.subgraphName + "」（双击进入编辑）")
      return true
    } catch (error) {
      if (edit.isCurrent()) store.toast(error?.message ?? String(error))
      return false
    }
  }

  function disconnect(edges: Edge[]): void {
    if (!edges.length || !store.graph) return
    store.checkpoint()
    store.graph.edges = store.graph.edges.filter((edge) => !edges.includes(edge))
    store.selectedEdge = -1
    resetConnection()
    store.saveGraph()
    callbacks.render()
  }

  function toggleBreakpoint(nodeId: string): void {
    const node = store.getNode(nodeId)
    if (!node) return
    const spec = store.specOf(node)
    if (!spec || spec.missing || spec.entry || spec.mode === "pure") {
      store.toast("仅支持在非「开始」的执行节点上设置断点")
      return
    }
    store.checkpoint()
    if (node.breakpoint) delete node.breakpoint
    else node.breakpoint = true
    store.saveGraph()
    callbacks.render()
    store.toast(node.breakpoint ? "已设置节点断点 · 执行到达前将中断核查" : "已取消节点断点")
  }

  async function runAutoLayout(): Promise<void> {
    if (store.locked || !store.doc || !store.graph?.nodes.length) return
    const edit = store.captureGraphEdit()
    const selected = [...store.selectedNodes]
    const partial = selected.length >= 2
    try {
      const result = await store.bridge.layoutGraph(
        store.doc, edit.subgraphId, selected, Object.fromEntries(measureNodeSizes()),
      )
      const positions = new Map(Object.entries(result))
      if (!edit.isCurrent() || !store.graph.nodes.some((node) => {
        const point = positions.get(node.id)
        return point && (point[0] !== node.x || point[1] !== node.y)
      })) return
      store.checkpoint(edit.before)
      for (const node of store.graph.nodes) {
        const point = positions.get(node.id)
        if (point) [node.x, node.y] = point
      }
      store.saveGraph()
      callbacks.render()
      if (!partial) fit()
      store.toast(partial ? "已整理选中节点布局（可 Ctrl+Z 撤销）" : "已一键整理全图布局（可 Ctrl+Z 撤销）")
    } catch (error) {
      if (edit.isCurrent()) store.toast(error?.message ?? String(error))
    }
  }

  function addCommentBox(): void {
    if (!store.graph) return
    const selectedList = [...store.selectedNodes].map((id) => store.getNode(id)).filter((n): n is NodeInstance => Boolean(n))
    const sizes = measureNodeSizes()
    let box: { x: number; y: number; width: number; height: number }
    if (selectedList.length) {
      const left = Math.min(...selectedList.map((n) => n.x)) - 26
      const top = Math.min(...selectedList.map((n) => n.y)) - 48
      const right = Math.max(...selectedList.map((n) => n.x + (sizes.get(n.id)?.width ?? store.specOf(n).width))) + 26
      const bottom = Math.max(...selectedList.map((n) => n.y + (sizes.get(n.id)?.height ?? 140))) + 26
      box = { x: snapCoord(left), y: snapCoord(top), width: Math.max(220, snapCoord(right - left)), height: Math.max(140, snapCoord(bottom - top)) }
    } else {
      const pt = centerPoint()
      box = { x: pt.x - 160, y: pt.y - 90, width: 340, height: 220 }
    }
    store.checkpoint()
    store.graph.comments ??= []
    store.graph.comments.push({ id: crypto.randomUUID(), title: "功能分组", ...box })
    store.saveGraph()
    renderComments()
    store.toast("已添加注释分组框 · 双击标题可编辑")
  }

  function selectAll(): boolean {
    if (!store.graph) return false
    const ids = store.graph.nodes.map((n) => n.id)
    if (!ids.length) return false
    store.setSelection(ids)
    store.selectedVariable = null
    store.selectedEdge = -1
    syncSelectionVisuals()
    callbacks.onSelectChange ? callbacks.onSelectChange() : callbacks.render()
    store.toast("已全选 " + ids.length + " 个节点")
    return true
  }

  function captureSubgraph(ids: string[]): { nodes: NodeInstance[]; edges: Edge[] } | null {
    if (!store.graph) return null
    const nodes = ids.map((id) => store.getNode(id)).filter((n): n is NodeInstance => Boolean(n))
    if (!nodes.length) return null
    const idSet = new Set(nodes.map((n) => n.id))
    const edges = store.graph.edges.filter((e) => idSet.has(e.from.nodeId) && idSet.has(e.to.nodeId))
    return { nodes: structuredClone(nodes), edges: structuredClone(edges) }
  }

  function insertCopiedSubgraph(srcNodes: NodeInstance[], srcEdges: Edge[], dx: number, dy: number): NodeInstance[] {
    if (!store.graph) return []
    const idMap = new Map<string, string>()
    const created = srcNodes.map((src) => {
      const nextId = crypto.randomUUID()
      idMap.set(src.id, nextId)
      return { ...structuredClone(src), id: nextId, x: snapCoord(src.x + dx), y: snapCoord(src.y + dy) }
    })
    const createdEdges: Edge[] = srcEdges.map((e) => ({
      from: { nodeId: idMap.get(e.from.nodeId)!, pinId: e.from.pinId },
      to: { nodeId: idMap.get(e.to.nodeId)!, pinId: e.to.pinId },
    }))
    store.checkpoint()
    store.graph.nodes.push(...created)
    store.graph.edges.push(...createdEdges)
    store.setSelection(created.map((n) => n.id))
    store.selectedVariable = null
    store.selectedEdge = -1
    store.saveGraph()
    callbacks.render()
    return created
  }

  function copySelected(options: { silent?: boolean } = {}): boolean {
    const payload = captureSubgraph(selectedNodeIds())
    if (!payload) return false
    store.clipboard = { ...payload, pasteCount: 0, lastPasteAnchor: null }
    if (!options.silent) store.toast("已复制 " + payload.nodes.length + " 个节点")
    return true
  }

  function filterRemovableIds(rawIds: string[]): string[] {
    if (!store.activeSubgraph || !store.graph) return rawIds
    let remainingOutputs = store.graph.nodes.filter((n) => n.typeId === "subgraph.output").length
    const removable: string[] = []
    for (const id of rawIds) {
      const node = store.getNode(id)
      if (!node || node.typeId === "subgraph.input") continue
      if (node.typeId === "subgraph.output") {
        if (remainingOutputs <= 1) continue
        remainingOutputs -= 1
      }
      removable.push(id)
    }
    return removable
  }

  function cutSelected(): boolean {
    if (!store.graph) return false
    const ids = filterRemovableIds(selectedNodeIds())
    const payload = captureSubgraph(ids)
    if (!payload) {
      if (selectedNodeIds().length) store.toast("不能剪切子蓝图的入口/出口节点")
      return false
    }
    store.clipboard = { ...payload, pasteCount: 0, lastPasteAnchor: null }
    const idSet = new Set(payload.nodes.map((n) => n.id))
    store.checkpoint()
    store.graph.nodes = store.graph.nodes.filter((n) => !idSet.has(n.id))
    store.graph.edges = store.graph.edges.filter((e) => !idSet.has(e.from.nodeId) && !idSet.has(e.to.nodeId))
    store.setSelection([])
    store.selectedVariable = null
    store.selectedSubgraph = null
    store.selectedEdge = -1
    store.saveGraph()
    callbacks.render()
    store.toast("已剪切 " + payload.nodes.length + " 个节点")
    return true
  }

  function pasteClipboard(targetWorld?: { x: number; y: number } | null): boolean {
    if (!store.clipboard?.nodes?.length) return false
    const clip = store.clipboard
    const allowedNodes = clip.nodes.filter((n) => {
      if (store.activeSubgraph) {
        const sgTarget = typeof n.config?.subgraphId === "string" ? n.config.subgraphId : null
        return !store.registry[n.typeId]?.entry && n.typeId !== "subgraph.input" && !store.blockedSubgraphReason(sgTarget)
      }
      return n.typeId !== "subgraph.input" && n.typeId !== "subgraph.output"
    })
    if (!allowedNodes.length) {
      store.toast("剪贴板中的节点不能粘贴到当前层级")
      return false
    }
    const allowedIds = new Set(allowedNodes.map((n) => n.id))
    const srcNodes = allowedNodes
    const srcEdges = clip.edges.filter((e) => allowedIds.has(e.from.nodeId) && allowedIds.has(e.to.nodeId))
    const minX = Math.min(...srcNodes.map((n) => n.x))
    const minY = Math.min(...srcNodes.map((n) => n.y))
    let dx: number
    let dy: number
    if (targetWorld) {
      dx = snapCoord(targetWorld.x - minX)
      dy = snapCoord(targetWorld.y - minY)
      clip.pasteCount = 1
      clip.lastPasteAnchor = { x: targetWorld.x, y: targetWorld.y }
    } else if (pointerState.pointerInsideViewport && pointerState.lastPointerWorld) {
      const lp = pointerState.lastPointerWorld
      const sameSpot = Boolean(clip.lastPasteAnchor
        && Math.hypot(lp.x - clip.lastPasteAnchor.x, lp.y - clip.lastPasteAnchor.y) < 16)
      const step = sameSpot ? (clip.pasteCount ?? 0) : 0
      const cascade = step * 30
      dx = snapCoord(lp.x - minX + cascade)
      dy = snapCoord(lp.y - minY + cascade)
      clip.pasteCount = step + 1
      clip.lastPasteAnchor = { x: lp.x, y: lp.y }
    } else {
      clip.pasteCount = (clip.pasteCount ?? 0) + 1
      dx = 40 * clip.pasteCount
      dy = 40 * clip.pasteCount
      clip.lastPasteAnchor = null
    }
    const created = insertCopiedSubgraph(srcNodes, srcEdges, dx, dy)
    store.toast("已粘贴 " + created.length + " 个节点")
    return true
  }

  function duplicateSelected(): boolean {
    const ids = selectedNodeIds().filter((id) => {
      const n = store.getNode(id)
      return n && n.typeId !== "subgraph.input" && n.typeId !== "subgraph.output"
    })
    const payload = captureSubgraph(ids)
    if (!payload) return false
    const created = insertCopiedSubgraph(payload.nodes, payload.edges, 40, 40)
    store.toast("已复制副本（" + created.length + " 个节点）")
    return true
  }

  function deleteSelection(): void {
    if (!store.graph) return
    if (store.selectedEdge >= 0) {
      store.checkpoint()
      store.graph.edges.splice(store.selectedEdge, 1)
      store.selectedEdge = -1
      resetConnection()
      store.saveGraph()
      callbacks.render()
      return
    }
    const rawIds = selectedNodeIds()
    if (!rawIds.length) return
    const deletable = filterRemovableIds(rawIds)
    if (!deletable.length) {
      store.toast("不能删除子蓝图的入口/出口节点")
      return
    }
    const ids = new Set(deletable)
    store.checkpoint()
    store.graph.nodes = store.graph.nodes.filter((node) => !ids.has(node.id))
    store.graph.edges = store.graph.edges.filter(({ from, to }) => !ids.has(from.nodeId) && !ids.has(to.nodeId))
    store.setSelection([])
    store.selectedEdge = -1
    resetConnection()
    store.saveGraph()
    callbacks.render()
  }

  const { startInlineRename, startPinRename, startCommentRename } = createCanvasRenamer(store, {
    render: () => callbacks.render(),
    renderComments,
  })

  $("context-menu").addEventListener("input", (event) => {
    const target = event.target as HTMLInputElement | null
    if (target?.id === "ctx-search") renderContextList(target.value)
  })
  $("context-menu").addEventListener("keydown", (event) => {
    const target = event.target as HTMLElement | null
    if (event.key === "Enter" && target?.id === "ctx-search") {
      event.preventDefault()
      $("context-menu").querySelector<HTMLButtonElement>("[data-ctx-add]")?.click()
    } else if (event.key === "Escape") {
      closeContextMenu()
    }
  })
  $("context-menu").addEventListener("click", (event) => {
    const target = event.target as HTMLElement | null
    const addBtn = target?.closest<HTMLElement>("[data-ctx-add]")
    if (addBtn?.dataset.ctxAdd) {
      const key = addBtn.dataset.ctxAdd
      closeContextMenu()
      void addNode(key, contextWorld)
      return
    }
    const op = target?.closest<HTMLElement>("[data-ctx-op]")?.dataset.ctxOp
    if (!op) return
    closeContextMenu()
    if (op === "run-from") callbacks.onRunNode?.(store.selected, "from")
    else if (op === "run-node") callbacks.onRunNode?.(store.selected)
    else if (op === "toggle-pin") callbacks.onTogglePin?.(store.selected)
    else if (op === "layout") void runAutoLayout()
    else if (op === "comment") addCommentBox()
    else if (op === "collapse") void collapseSelection()
    else if (op === "copy") copySelected()
    else if (op === "cut") cutSelected()
    else if (op === "duplicate") duplicateSelected()
    else if (op === "paste") pasteClipboard(contextWorld)
    else if (op === "delete") deleteSelection()
    else if (op === "select-all") selectAll()
  })

  $("wire-menu").addEventListener("input", (event) => {
    const target = event.target as HTMLInputElement | null
    if (target?.id === "wire-search") renderWireList(target.value)
  })
  $("wire-menu").addEventListener("keydown", (event) => {
    const target = event.target as HTMLElement | null
    if (event.key === "Escape") {
      event.preventDefault()
      event.stopPropagation()
      closeWireMenu()
      viewport.focus()
      return
    }
    if (event.key === "Enter" && target?.id === "wire-search") {
      event.preventDefault()
      $("wire-menu").querySelector<HTMLButtonElement>("[data-wire-choice]")?.click()
      return
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const buttons = [...$("wire-menu").querySelectorAll<HTMLButtonElement>("button[data-wire-choice], button[data-variable-choice]")]
      if (!buttons.length) return
      event.preventDefault()
      const currentIdx = buttons.indexOf(document.activeElement as HTMLButtonElement)
      if (target?.id === "wire-search") {
        (event.key === "ArrowDown" ? buttons[0] : buttons.at(-1))?.focus()
      } else if (currentIdx >= 0) {
        const nextIdx = currentIdx + (event.key === "ArrowDown" ? 1 : -1)
        const search = $("wire-search")
        if (search && (nextIdx < 0 || nextIdx >= buttons.length)) search.focus()
        else buttons[(nextIdx + buttons.length) % buttons.length]?.focus()
      }
    }
  })
  $("wire-menu").addEventListener("click", (event) => {
    const target = event.target as HTMLElement | null
    const variableChoice = target?.closest<HTMLElement>("[data-variable-choice]")
    if (variableChoice?.dataset.variableChoice && store.wireMenu?.variableId && store.wireMenu.point) {
      const variable = store.getVariable(store.wireMenu.variableId)
      const point = store.wireMenu.point
      closeWireMenu()
      addVariableNode(variable, variableChoice.dataset.variableChoice, point)
      return
    }
    const choiceButton = target?.closest<HTMLElement>("[data-wire-choice]")
    if (!choiceButton || !store.wireMenu?.choices || !store.wireMenu.point) return
    const { origin, point, choices } = store.wireMenu
    const choice = choices[Number(choiceButton.dataset.wireChoice)]
    if (!choice) return
    closeWireMenu()
    void addNode(choice.key, point, origin, choice.pinId)
  })

  return {
    markDropTarget,
    closeWireMenu,
    closeContextMenu,
    resetConnection,
    portRef,
    evaluateDrop,
    applyConnections,
    showWireTip,
    clickPort,
    openWireMenu,
    openVariableMenu,
    openContextMenu,
    addNode,
    addVariableNode,
    addSubgraphCall,
    collapseSelection,
    disconnect,
    toggleBreakpoint,
    runAutoLayout,
    addCommentBox,
    selectAll,
    copySelected,
    cutSelected,
    pasteClipboard,
    duplicateSelected,
    deleteSelection,
    startInlineRename,
    startPinRename,
    startCommentRename,
  }
}
