import { $, escapeHtml, curve } from "./icons"
import type { NodeInstance, PortSide, StudioStore } from "./types"

const subNodeWidth = 165
const subNodeHeader = 46
const subPinHeight = 18
const subPinY = (index: number) => subNodeHeader + subPinHeight * (index + .5)

interface SubViewPin {
  id?: string
  name: string
  suggestedType?: string
  linked?: boolean
  value?: unknown
}

interface SubViewNode {
  id: string
  title: string
  classType?: string
  x: number
  y: number
  inputs: SubViewPin[]
  outputs: SubViewPin[]
  parameters: Array<{ name: string; value: unknown }>
}

interface SubViewEdge {
  from: string
  to: string
  fromPin?: string
  toPin?: string
  type?: string
}

export interface SubgraphPreviewModel {
  title?: string
  format?: string
  bindable?: boolean
  readonlyHint?: string
  nodes: SubViewNode[]
  edges: SubViewEdge[]
}

interface ViewBox {
  x: number
  y: number
  w: number
  h: number
}

interface SubState {
  node: NodeInstance | null
  view: SubgraphPreviewModel
  initialBox: ViewBox
  box: ViewBox
  selectedId: string | null
}

interface SubPan {
  x: number
  y: number
  box: ViewBox
  pointer: number
}

function subNodeHeight(node: SubViewNode, showPins: boolean): number {
  return subNodeHeader + (showPins ? Math.max(node.inputs.length, node.outputs.length) * subPinHeight : 0)
}

export function createSubgraphDialog(store: StudioStore, callbacks: { render: () => void }): {
  showSubgraph: (node: NodeInstance | null, view: SubgraphPreviewModel | null | undefined) => void
} {
  let subState: SubState | null = null
  let subPan: SubPan | null = null

  function currentBoundPin(node: NodeInstance | null, internalNodeId: string, inputName: string): string | null {
    const bindings = (node?.config?.bindings ?? {}) as Record<string, { nodeId?: string; input?: string }>
    for (const [pinId, target] of Object.entries(bindings)) {
      if (target?.nodeId === internalNodeId && target?.input === inputName) return pinId
    }
    return null
  }

  function applySubViewBox(): void {
    if (!subState) return
    const svg = $("subgraph-canvas").querySelector("svg")
    if (!svg) return
    const { x, y, w, h } = subState.box
    svg.setAttribute("viewBox", [x, y, w, h].map((n) => n.toFixed(1)).join(" "))
  }

  function renderSubgraphSidebar(): void {
    const sidebar = $("subgraph-inspector")
    if (!subState) return
    const { node, view, selectedId } = subState
    const internal = view.nodes.find((item) => item.id === selectedId)
    const heading = internal ? '<h3>' + escapeHtml(internal.title) + '</h3>'
      + '<p class="type-id">#' + escapeHtml(internal.id) + (internal.classType ? " · " + escapeHtml(internal.classType) : "") + '</p>' : ""
    if (view.format === "blueprint") {
      if (!internal) {
        sidebar.innerHTML = '<p class="empty">这个子蓝图没有节点。</p>'
        return
      }
      const pins = (label: string, entries: SubViewPin[]) => entries.length ? '<section class="subgraph-detail"><h4>' + label + '</h4>'
        + entries.map((pin) => '<div class="subgraph-param-head"><span>' + escapeHtml(pin.name) + '</span>' + store.tag(pin.suggestedType ?? "Any") + '</div>').join("")
        + '</section>' : ""
      const parameters = (internal.parameters ?? []).map(({ name, value }) => '<div class="subgraph-param"><strong>'
        + escapeHtml(name) + '</strong><code>' + escapeHtml(typeof value === "string" ? value : JSON.stringify(value, null, 2)) + '</code></div>').join("")
      sidebar.innerHTML = heading + pins("输入引脚", internal.inputs) + pins("输出引脚", internal.outputs)
        + (parameters ? '<section class="subgraph-detail"><h4>参数</h4>' + parameters + '</section>' : "")
      return
    }
    if (!internal) {
      sidebar.innerHTML = '<p class="empty">点击左侧子图中的节点，查看其内部参数'
        + (view.bindable && !store.locked ? "并一键绑定为外层蓝图的输入引脚。" : "。") + '</p>'
        + (!view.bindable
          ? '<p class="hint">' + escapeHtml(view.readonlyHint || "当前子图为只读预览，不支持参数绑定。") + '</p>'
          : store.locked ? '<p class="hint">白盒审阅视图已锁定结构，按 Shift+A 切换至完整编辑视图后可绑定引脚。</p>' : "")
      return
    }
    const inputs = internal.inputs ?? []
    const bindable = Boolean(view.bindable && !store.locked && node && store.registry[node.typeId]?.dynamicInputs)
    sidebar.innerHTML = heading + '<div style="margin-top:12px">'
      + (inputs.length ? inputs.map((inp) => {
        const boundPinId = bindable ? currentBoundPin(node, internal.id, inp.name) : null
        const preview = inp.linked ? "来自内部连线" : JSON.stringify(inp.value)
        return '<div class="subgraph-param"><div class="subgraph-param-head"><strong>' + escapeHtml(inp.name) + '</strong>'
          + store.tag(inp.suggestedType ?? "Text") + '</div>'
          + '<code title="' + escapeHtml(preview) + '">' + escapeHtml(preview) + '</code>'
          + (bindable && !inp.linked
            ? (boundPinId
              ? '<button type="button" class="button secondary small" data-sub-unbind="' + escapeHtml(boundPinId) + '">已绑定 · 解除引脚</button>'
              : '<button type="button" class="button secondary small" data-sub-bind="' + escapeHtml(inp.name)
                + '" data-sub-type="' + escapeHtml(inp.suggestedType ?? "Text") + '">暴露为输入引脚</button>')
            : "")
          + '</div>'
      }).join("") : '<p class="empty">此内部节点没有可配置参数。</p>')
      + '</div>'
  }

  function renderSubgraphSvg(): void {
    if (!subState) return
    const { view, selectedId } = subState
    const showPins = view.format === "blueprint"
    const byId = new Map(view.nodes.map((node) => [node.id, node]))
    const pinPoint = (node: SubViewNode, pinId: string | undefined, side: PortSide) => {
      const pins = side === "out" ? node.outputs : node.inputs
      const index = showPins ? pins.findIndex((pin) => pin.id === pinId) : -1
      return { x: node.x + (side === "out" ? subNodeWidth : 0), y: node.y + (index < 0 ? subNodeHeader / 2 : subPinY(index)) }
    }
    const edges = view.edges.map(({ from, to, fromPin, toPin, type }) => {
      const start = byId.get(from)
      const end = byId.get(to)
      if (!start || !end) return ""
      const kind = type ? " sub-edge-typed " + store.wireClass(type) : ""
      return '<path class="sub-edge' + kind + '" d="' + curve(pinPoint(start, fromPin, "out"), pinPoint(end, toPin, "in")) + '"/>'
    })
    const renderPins = (pins: SubViewPin[], outgoing: boolean) => pins.map((pin, index) => {
      const y = subPinY(index)
      const x = outgoing ? subNodeWidth : 0
      const chars = Array.from(pin.name)
      const label = chars.length > 6 ? chars.slice(0, 5).join("") + "…" : pin.name
      const pinType = pin.suggestedType ?? "Any"
      return '<g class="sub-node-pin ' + store.wireClass(pinType) + '"><title>' + escapeHtml(pin.name + " · " + pinType) + '</title>'
        + '<circle cx="' + x + '" cy="' + y + '" r="3"/><text x="' + (outgoing ? x - 8 : 8) + '" y="' + (y + 4)
        + '" text-anchor="' + (outgoing ? "end" : "start") + '">' + escapeHtml(label) + '</text></g>'
    }).join("")
    const cards = view.nodes.map((node) => {
      const chars = Array.from(node.title)
      const title = chars.slice(0, 19).join("") + (chars.length > 19 ? "…" : "")
      const selected = node.id === selectedId
      return '<g class="sub-node-group' + (selected ? " selected" : "") + '" data-sub-node="' + escapeHtml(node.id)
        + '" transform="translate(' + node.x + " " + node.y + ')"><title>' + escapeHtml(node.title) + '</title>'
        + '<rect class="sub-node" width="' + subNodeWidth + '" height="' + subNodeHeight(node, showPins) + '" rx="9"/>'
        + '<circle class="sub-node-accent" cx="13" cy="23" r="3"/>'
        + '<text x="25" y="28">' + escapeHtml(title) + '</text>'
        + (showPins ? renderPins(node.inputs, false) + renderPins(node.outputs, true) : "") + '</g>'
    })
    const { x, y, w, h } = subState.box
    $("subgraph-canvas").innerHTML = '<svg viewBox="' + [x, y, w, h].join(" ") + '" role="img" aria-label="子图节点与连线">'
      + edges.join("") + cards.join("") + '</svg>'
  }

  function showSubgraph(node: NodeInstance | null, view: SubgraphPreviewModel | null | undefined): void {
    if (!view) return
    const showPins = view.format === "blueprint"
    const bounds = view.nodes.reduce((box, item) => ({
      minX: Math.min(box.minX, item.x), minY: Math.min(box.minY, item.y),
      maxX: Math.max(box.maxX, item.x + subNodeWidth), maxY: Math.max(box.maxY, item.y + subNodeHeight(item, showPins)),
    }), { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity })
    const initialBox: ViewBox = view.nodes.length ? {
      x: bounds.minX - 36,
      y: bounds.minY - 28,
      w: Math.max(240, bounds.maxX - bounds.minX + 72),
      h: Math.max(160, bounds.maxY - bounds.minY + 56),
    } : { x: 0, y: 0, w: 240, h: 160 }
    subState = { node, view, initialBox, box: { ...initialBox }, selectedId: view.nodes[0]?.id ?? null }
    $("subgraph-title").textContent = view.title || "子图预览"
    $("subgraph-count").textContent = view.nodes.length + " 个节点 · " + view.edges.length + " 条连线 · "
      + (showPins ? "内嵌子蓝图（只读）" : view.format === "api" ? "API Format（支持参数绑定）" : "编辑器格式（只读）")
    renderSubgraphSvg()
    renderSubgraphSidebar()
    const dialog = $<HTMLDialogElement>("subgraph-dialog")
    if (!dialog.open) dialog.showModal()
  }

  const subCanvas = $("subgraph-canvas")
  subCanvas.addEventListener("pointerdown", (event) => {
    if (!subState || event.button !== 0) return
    const card = (event.target as Element | null)?.closest<SVGElement>("[data-sub-node]")
    if (card) {
      subState.selectedId = card.dataset.subNode ?? null
      renderSubgraphSvg()
      renderSubgraphSidebar()
      return
    }
    subPan = { x: event.clientX, y: event.clientY, box: { ...subState.box }, pointer: event.pointerId }
    subCanvas.classList.add("panning")
    subCanvas.setPointerCapture(event.pointerId)
  })
  subCanvas.addEventListener("pointermove", (event) => {
    if (!subPan || !subState) return
    const rect = subCanvas.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    const dx = (event.clientX - subPan.x) * (subPan.box.w / rect.width)
    const dy = (event.clientY - subPan.y) * (subPan.box.h / rect.height)
    subState.box.x = subPan.box.x - dx
    subState.box.y = subPan.box.y - dy
    applySubViewBox()
  })
  const stopSubPan = () => { subPan = null; subCanvas.classList.remove("panning") }
  subCanvas.addEventListener("pointerup", stopSubPan)
  subCanvas.addEventListener("pointercancel", stopSubPan)
  subCanvas.addEventListener("wheel", (event) => {
    if (!subState) return
    event.preventDefault()
    const factor = Math.exp(event.deltaY * .0014)
    const rect = subCanvas.getBoundingClientRect()
    const rx = (event.clientX - rect.left) / Math.max(1, rect.width)
    const ry = (event.clientY - rect.top) / Math.max(1, rect.height)
    const nextW = Math.min(subState.initialBox.w * 4, Math.max(160, subState.box.w * factor))
    const nextH = nextW * (subState.box.h / subState.box.w)
    subState.box.x += (subState.box.w - nextW) * rx
    subState.box.y += (subState.box.h - nextH) * ry
    subState.box.w = nextW
    subState.box.h = nextH
    applySubViewBox()
  }, { passive: false })

  $("subgraph-reset").onclick = () => {
    if (!subState) return
    subState.box = { ...subState.initialBox }
    applySubViewBox()
  }
  $("close-subgraph").onclick = () => $<HTMLDialogElement>("subgraph-dialog").close()
  $<HTMLDialogElement>("subgraph-dialog")?.addEventListener("click", (event) => {
    const dialog = $<HTMLDialogElement>("subgraph-dialog")
    if (event.target === dialog) dialog.close()
  })

  $("subgraph-inspector").addEventListener("click", (event) => {
    if (store.locked || !subState?.node || !store.graph) return
    const target = event.target as HTMLElement | null
    const bindBtn = target?.closest<HTMLElement>("[data-sub-bind]")
    const unbindBtn = target?.closest<HTMLElement>("[data-sub-unbind]")
    const node = store.getNode(subState.node.id)
    if (!node) return
    node.custom ??= []
    if (bindBtn) {
      const internal = subState.view.nodes.find((item) => item.id === subState!.selectedId)
      if (!internal) return
      const inputName = bindBtn.dataset.subBind ?? ""
      const pinType = bindBtn.dataset.subType || "Text"
      const pinId = "bind-" + crypto.randomUUID().slice(0, 8)
      store.checkpoint()
      node.custom.push(store.pin(pinId, internal.title + "." + inputName, pinType, false))
      const prevBindings = (node.config.bindings ?? {}) as Record<string, unknown>
      node.config.bindings = { ...prevBindings, [pinId]: { nodeId: internal.id, input: inputName } }
      store.saveGraph()
      callbacks.render()
      renderSubgraphSidebar()
      store.toast("已将 #" + internal.id + "." + inputName + " 绑定为输入引脚")
    } else if (unbindBtn) {
      const pinId = unbindBtn.dataset.subUnbind ?? ""
      store.checkpoint()
      node.custom = node.custom.filter((port) => port.id !== pinId)
      store.graph.edges = store.graph.edges.filter(({ to }) => to.nodeId !== node.id || to.pinId !== pinId)
      if (node.config.bindings && typeof node.config.bindings === "object") {
        const next = { ...(node.config.bindings as Record<string, unknown>) }
        delete next[pinId]
        node.config.bindings = next
      }
      delete node.config[pinId]
      store.saveGraph()
      callbacks.render()
      renderSubgraphSidebar()
      store.toast("已解除子图参数绑定")
    }
  })

  return { showSubgraph }
}
