import { $, icon, tile, escapeHtml, phaseLabels, curve, validHexColor } from "./icons"
import {
  TIER_META,
  resolveNodeAudit,
  summarizeGraphAudit,
  computeAuditProjection,
  filterAuditPins,
  computeTransitiveDeps,
  type AuditProjection,
  type ResolvedNodeAudit,
  type TransitiveDeps,
} from "./audit"
import { formatSummary } from "./graph-view"
import { renderChildRunBreadcrumbHtml, renderChildRunBannerHtml } from "./child-runs"
import type { NodeContentApi } from "./node-content"
import type { AuditTier, EditorPin, NodeActivation, NodeInstance, PinRef, PortSide, StudioStore } from "./types"

export interface CanvasRendererCallbacks {
  render: () => void
  onExitSubgraph?: (depth: number) => void
  onExitChildRun?: (depth: number) => void
  onEnterChildRun?: (callId: string) => void
  onOpenChildSource?: (callId: string) => void
  onProgressRefresh?: (node: NodeInstance) => void
}

export interface CanvasRendererApi {
  viewport: HTMLElement
  snapCoord: (v: number) => number
  setView: () => void
  screenToWorld: (x: number, y: number) => { x: number; y: number }
  worldToScreen: (x: number, y: number) => { x: number; y: number }
  viewportPoint: (event: MouseEvent | PointerEvent | WheelEvent) => [number, number]
  zoomAt: (scale: number, x: number, y: number) => void
  centerPoint: () => { x: number; y: number }
  measureNodeSizes: () => Map<string, { width: number; height: number }>
  pinElement: (ref: PinRef & { side: PortSide }) => HTMLElement | null
  locatePort: (nodeId: string, pinId: string, side: PortSide) => { x: number; y: number } | null
  curve: typeof curve
  renderBreadcrumb: () => void
  renderComments: () => void
  drawWires: (depsOverride?: TransitiveDeps | null) => void
  renderNodes: () => void
  refreshGraphFields: () => void
  syncSelectionVisuals: () => void
  syncHoverVisuals: () => void
  refreshNodeProgress: (node: NodeInstance) => void
  focusNode: (nodeId: string) => void
  fit: () => void
}

export function createCanvasRenderer(
  store: StudioStore,
  viewport: HTMLElement,
  nodeContent: NodeContentApi,
  callbacks: CanvasRendererCallbacks,
): CanvasRendererApi {
  const { wireTypes } = store
  const snapCoord = (v: number) => store.snapGrid ? Math.round(v / 10) * 10 : Math.round(v)
  let lastProjection: AuditProjection | null = null

  function setView(): void {
    $("world").style.transform = "translate(" + store.view.x + "px," + store.view.y + "px) scale(" + store.view.scale + ")"
    const spacing = 22 * store.view.scale
    viewport.style.backgroundSize = spacing + "px " + spacing + "px"
    viewport.style.backgroundPosition = (store.view.x % spacing) + "px " + (store.view.y % spacing) + "px"
    $("zoom-label").textContent = Math.round(store.view.scale * 100) + "%"
  }

  function screenToWorld(x: number, y: number) {
    return { x: (x - store.view.x) / store.view.scale, y: (y - store.view.y) / store.view.scale }
  }

  function worldToScreen(x: number, y: number) {
    return { x: x * store.view.scale + store.view.x, y: y * store.view.scale + store.view.y }
  }

  function viewportPoint(event: MouseEvent | PointerEvent | WheelEvent): [number, number] {
    const rect = viewport.getBoundingClientRect()
    return [event.clientX - rect.left, event.clientY - rect.top]
  }

  function zoomAt(scale: number, x: number, y: number): void {
    const point = screenToWorld(x, y)
    store.view.scale = Math.min(2, Math.max(.25, scale))
    store.view.x = x - point.x * store.view.scale
    store.view.y = y - point.y * store.view.scale
    setView()
  }

  function centerPoint(): { x: number; y: number } {
    const point = screenToWorld(viewport.clientWidth * .48, viewport.clientHeight * .46)
    const nodes = store.graph?.nodes ?? []
    while (nodes.some((node) => Math.abs(node.x - point.x) < 36 && Math.abs(node.y - point.y) < 58)) point.y += 128
    return { x: snapCoord(point.x), y: snapCoord(point.y) }
  }

  function measureNodeSizes(): Map<string, { width: number; height: number }> {
    const sizes = new Map<string, { width: number; height: number }>()
    for (const node of store.graph?.nodes ?? []) {
      const el = $("node-" + node.id)
      if (el) sizes.set(node.id, { width: el.offsetWidth, height: el.offsetHeight })
    }
    return sizes
  }

  function pinElement(ref: PinRef & { side: PortSide }): HTMLElement | null {
    const selector = '[data-side="' + ref.side + '"][data-pin="' + ref.pinId + '"]'
    return $("node-" + ref.nodeId)?.querySelector<HTMLElement>(selector) ?? null
  }

  function locatePort(nodeId: string, pinId: string, side: PortSide): { x: number; y: number } | null {
    const element = pinElement({ nodeId, pinId, side })
    if (!element) return null
    const rect = element.getBoundingClientRect()
    const frame = viewport.getBoundingClientRect()
    return screenToWorld(rect.left + rect.width / 2 - frame.left, rect.top + rect.height / 2 - frame.top)
  }

  function midpoint(start: { x: number; y: number }, end: { x: number; y: number }) {
    const handle = Math.max(31, Math.abs(end.x - start.x) * .44)
    const c1x = start.x + handle
    const c2x = end.x - handle
    return {
      x: 0.125 * start.x + 0.375 * c1x + 0.375 * c2x + 0.125 * end.x,
      y: 0.5 * (start.y + end.y),
    }
  }

  function renderPin(port: EditorPin | undefined, side: PortSide, node: NodeInstance): string {
    if (!port) return "<span></span>"
    const kind = port.type === "Exec" ? "exec" : "data"
    const ref = { nodeId: node.id, pinId: port.id, side }
    const isPending = store.pendingPort?.side === side && store.samePin(store.pendingPort, ref)
    const count = store.edgesAt(ref).length
    const multiple = port.multiple
    const style = store.wireClass(port.type)
    const label = (side === "in" ? "输入 " : "输出 ") + port.label + " · " + port.type
    return '<div class="pin ' + side + ' ' + kind + ' ' + style + '"><button class="port ' + kind
      + (isPending ? " pending" : "") + (count ? " connected" : "")
      + (port.array ? " array" : "")
      + (port.generic ? " generic" : "")
      + '" type="button" data-node="' + escapeHtml(node.id) + '" data-pin="' + escapeHtml(port.id) + '" data-side="' + side
      + '" title="' + escapeHtml(label + " · " + (multiple ? "可接多线" : "单线") + (count ? " · 已连接 " + count + " 条" : "") + " · 可拖动")
      + '" aria-label="' + escapeHtml(label) + '"></button><span class="pin-label" data-pin-label-node="' + escapeHtml(node.id)
      + '" data-pin-label-side="' + side + '" data-pin-label-pin="' + escapeHtml(port.id)
      + '" title="双击重命名引脚">' + escapeHtml(port.label) + '</span>'
      + (multiple && count > 1 ? '<small class="pin-count">×' + count + '</small>' : "") + '</div>'
  }

  function progressRail(node: NodeInstance, current: NodeActivation | undefined): string {
    const total = store.specOf(node).steps.length
    const complete = current?.complete ?? 0
    if (!total) return ""
    const summary = complete + " / " + total + " 步完成"
    return '<div class="progress-rail" role="progressbar" aria-label="' + escapeHtml(store.nodeName(node))
      + '执行进度" aria-valuemin="0" aria-valuemax="' + total + '" aria-valuenow="' + complete
      + '" aria-valuetext="' + escapeHtml(summary) + '"><span style="--progress:' + 100 * complete / total + '%"></span></div>'
  }

  function nodeProgressMarkup(node: NodeInstance): string {
    const def = store.specOf(node)
    if (def.missing) return '<div class="node-progress-line"><span class="node-progress-label">需安装缺失扩展后运行</span></div>'
    const current = store.nodeRun(node.id)?.latest
    const activePhase = current?.phase === "running" || current?.phase === "paused"
    const activeStep = activePhase && typeof current?.active === "number" ? current.steps?.[current.active] : null
    const title = (activeStep && (activeStep.detail || activeStep.label)) || phaseLabels[current?.phase ?? "idle"]
    const total = def.steps.length
    return '<div class="node-progress-line"><span class="node-progress-label" title="' + escapeHtml(title) + '">' + escapeHtml(title) + '</span>'
      + (total ? '<span class="progress-count">' + (current?.complete ?? 0) + "/" + total + '</span>' : "")
      + '</div>' + progressRail(node, current)
  }

  function nodeRunClass(node: NodeInstance): string {
    return "phase-" + (store.nodeRun(node.id)?.latest?.phase ?? "idle")
  }

  function renderBreadcrumb(): void {
    const nav = $("canvas-breadcrumb")
    const panel = $("canvas-panel")
    const banner = $("child-run-banner")
    if (!nav) return
    if (store.isChildRunView) {
      panel?.classList.add("in-subgraph", "in-child-run")
      nav.innerHTML = renderChildRunBreadcrumbHtml(store)
      if (banner) {
        banner.innerHTML = renderChildRunBannerHtml(store)
        banner.hidden = false
      }
      return
    }
    panel?.classList.remove("in-child-run")
    if (banner) {
      banner.hidden = true
      banner.innerHTML = ""
    }
    const stack = store.subgraphStack ?? []
    panel?.classList.toggle("in-subgraph", stack.length > 0)
    if (!stack.length) {
      nav.innerHTML = '<strong>蓝图画布</strong>'
      return
    }
    const crumbs = [
      '<button type="button" class="crumb-back" data-crumb-depth="' + (stack.length - 1) + '" title="返回上一级 (Alt+←)">← 返回</button>',
      '<button type="button" class="crumb-link" data-crumb-depth="0">' + escapeHtml(store.doc?.name || "主蓝图") + '</button>',
    ]
    stack.forEach((sgId, index) => {
      const sg = store.getSubgraph(sgId)
      const label = escapeHtml(sg?.name || sgId)
      const isLast = index === stack.length - 1
      crumbs.push('<span class="crumb-sep">/</span>')
      crumbs.push(isLast
        ? '<strong class="crumb-current">' + label + '</strong>'
        : '<button type="button" class="crumb-link" data-crumb-depth="' + (index + 1) + '">' + label + '</button>')
    })
    nav.innerHTML = crumbs.join("")
  }

  function handleChildNavClick(event: Event): boolean {
    const target = event.target as HTMLElement | null
    const childBack = target?.closest<HTMLElement>("[data-child-crumb-depth]")
    if (childBack) {
      callbacks.onExitChildRun?.(Number(childBack.dataset.childCrumbDepth))
      return true
    }
    const switcher = target?.closest<HTMLElement>("[data-switch-child-call]")
    if (switcher?.dataset.switchChildCall) {
      callbacks.onEnterChildRun?.(switcher.dataset.switchChildCall)
      return true
    }
    const openSrc = target?.closest<HTMLElement>("[data-open-child-source]")
    if (openSrc?.dataset.openChildSource) {
      callbacks.onOpenChildSource?.(openSrc.dataset.openChildSource)
      return true
    }
    return false
  }

  $("canvas-breadcrumb")?.addEventListener("click", (event) => {
    if (handleChildNavClick(event)) return
    const btn = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-crumb-depth]")
    if (!btn) return
    callbacks.onExitSubgraph?.(Number(btn.dataset.crumbDepth))
  })
  $("child-run-banner")?.addEventListener("click", (event) => {
    handleChildNavClick(event)
  })

  function renderComments(): void {
    const container = $("comments")
    if (!container || !store.graph) return
    const comments = store.graph.comments ?? []
    container.innerHTML = comments.map((c) =>
      '<section id="comment-' + escapeHtml(c.id) + '" class="comment-box" data-comment="' + escapeHtml(c.id)
      + '" style="left:' + c.x + "px;top:" + c.y + "px;width:" + c.width + "px;height:" + c.height + 'px">'
      + '<div class="comment-head" data-comment-drag="' + escapeHtml(c.id) + '"><span data-comment-title="' + escapeHtml(c.id) + '">'
      + escapeHtml(c.title || "分组注释") + '</span>'
      + '<button type="button" class="icon-btn" data-del-comment="' + escapeHtml(c.id) + '" title="移除注释框" aria-label="移除注释框">' + icon("close") + '</button></div>'
      + '<div class="comment-resize" data-comment-resize="' + escapeHtml(c.id) + '"></div></section>'
    ).join("")
  }

  function renderAuditSummary(counts = summarizeGraphAudit(store)): void {
    const host = $("audit-summary")
    if (!host) return
    const items = [
      { tier: "side-effect" as AuditTier, count: counts["side-effect"], label: TIER_META["side-effect"].short, cls: "tier-side-effect" },
      { tier: "cost" as AuditTier, count: counts.cost, label: TIER_META.cost.short, cls: "tier-cost" },
      { tier: "unknown" as AuditTier, count: counts.unknown, label: TIER_META.unknown.short, cls: "tier-unknown" },
      { tier: "gate" as AuditTier, count: counts.gate, label: TIER_META.gate.short, cls: "tier-gate" },
    ].filter((item) => item.count > 0)
    if (!items.length) {
      host.innerHTML = '<span class="audit-pill tier-pure" title="当前画布仅包含无副作用的纯确定性节点"><i></i>' + TIER_META.pure.label + '</span>'
      return
    }
    host.innerHTML = items.map((item) => {
      const active = store.auditFilterTier === item.tier
      const sources = store.graphAuditSummary()?.riskSources?.[item.tier] ?? []
      const hint = ["点击高亮全部「" + item.label + "」节点（再次点击取消筛选）", ...sources].join("\n")
      return '<button type="button" class="audit-pill ' + item.cls + (active ? " active" : "")
        + '" data-audit-filter="' + item.tier + '" aria-pressed="' + String(active)
        + '" title="' + escapeHtml(hint) + '"><i></i>'
        + item.count + " " + item.label + '</button>'
    }).join("")
  }

  function syncHoverVisuals(): void {
    if (!store.graph) return
    const hoverId = (store.auditMode || store.autoHideWires) && !store.auditFilterTier ? store.hoveredNodeId : null
    const deps = store.auditMode && hoverId ? computeTransitiveDeps(store.graph.edges, hoverId) : null
    for (const node of store.graph.nodes) {
      const card = $("node-" + node.id)
      if (!card) continue
      const inChain = deps ? deps.nodes.has(node.id) : false
      card.classList.toggle("audit-hover-dimmed", Boolean(deps && !inChain))
      card.classList.toggle("audit-hover-focus", Boolean(deps && inChain))
    }
    drawWires(deps)
  }

  function formatBadgeText(raw: unknown, maxUnits = 18): { text: string; width: number } {
    let text = ""
    let units = 0
    for (const ch of Array.from(String(raw ?? ""))) {
      const w = ch.charCodeAt(0) > 127 ? 1.7 : 1
      if (units + w > maxUnits) { text += "…"; units += 1.2; break }
      text += ch
      units += w
    }
    return { text, width: Math.min(200, Math.max(44, units * 7 + 18)) }
  }

  function drawWires(depsOverride?: TransitiveDeps | null): void {
    if (!store.graph) return
    const wiring = viewport.classList.contains("wiring")
    const proj = lastProjection ?? computeAuditProjection(store, { wiring })
    const wireDrag = store.drag?.kind === "wire" && store.drag.moved ? store.drag : null
    const hoverId = (store.auditMode || store.autoHideWires) && !store.auditFilterTier ? store.hoveredNodeId : null
    const deps = depsOverride !== undefined
      ? depsOverride
      : (store.auditMode && hoverId ? computeTransitiveDeps(store.graph.edges, hoverId) : null)
    const filterTier = store.auditFilterTier
    const now = Date.now()
    const lines: string[] = []
    const badges: string[] = []
    store.graph.edges.forEach((line, index) => {
      if (proj.inlinedEdgeIndices.has(index)) return
      const pairKey = line.from.nodeId + "->" + line.to.nodeId
      const isBundled = proj.bundledEdgeIndices.has(index)
      const bundleExpanded = store.expandedBundles?.has(pairKey) === true
      const hoverMatch = Boolean(deps ? deps.edgeIndices.has(index) : (hoverId && (line.from.nodeId === hoverId || line.to.nodeId === hoverId)))
      if (isBundled && !hoverMatch && !bundleExpanded) return
      const start = locatePort(line.from.nodeId, line.from.pinId, "out")
      const end = locatePort(line.to.nodeId, line.to.pinId, "in")
      if (!start || !end) return
      const type = store.getPort(line.from, "out")?.type
      const isExec = type === "Exec"
      const flow = store.edgeFlow(line.from, line.to)
      const traversed = Boolean(flow)
      const active = Boolean(flow && (flow.activeUntil ?? 0) > now)
      const bundleLabels = proj.execBundleLabels.get(index)
      const bundleInfo = proj.execBundleEdges?.get(index)
      let auditWireClass = ""
      if (filterTier) {
        const fromNode = proj.byId.get(line.from.nodeId)
        const toNode = proj.byId.get(line.to.nodeId)
        const matchTier = Boolean(
          (fromNode && resolveNodeAudit(store, fromNode).tiers.includes(filterTier))
          || (toNode && resolveNodeAudit(store, toNode).tiers.includes(filterTier)),
        )
        auditWireClass = matchTier ? " audit-focus" : " audit-dimmed"
      } else if (store.auditMode && hoverId) {
        auditWireClass = hoverMatch ? " audit-focus" : " audit-dimmed"
      } else if (store.autoHideWires && !isExec && !traversed && index !== store.selectedEdge && !bundleExpanded && !(hoverId && hoverMatch)) {
        auditWireClass = " audit-soft"
      }
      const classes = store.wireClass(type)
        + (index === store.selectedEdge ? " active" : "")
        + (wireDrag?.moving.includes(line) ? " reconnecting" : "")
        + (traversed ? " flow-traversed" : "")
        + (bundleLabels?.length ? " audit-bundled" : "")
        + auditWireClass
      const path = curve(start, end)
      lines.push(
        '<path d="' + path + '" class="wire-texture' + (auditWireClass === " audit-dimmed" ? " audit-dimmed" : "") + '"/>'
        + '<path d="' + path + '" class="wire-hit" data-edge="' + index + '"/>'
        + '<path d="' + path + '" class="wire-line ' + classes + '"/>'
        + (active ? '<path d="' + path + '" class="wire-pulse ' + store.wireClass(type) + '"/>' : "")
      )
      const dist = Math.hypot(end.x - start.x, end.y - start.y)
      if (flow?.kind === "data" && flow.preview && dist >= 75) {
        const mid = midpoint(start, end)
        const { text, width } = formatBadgeText(flow.preview, 18)
        badges.push(
          '<g class="wire-badge ' + store.wireClass(type) + '" transform="translate(' + mid.x.toFixed(1) + " " + mid.y.toFixed(1) + ')">'
          + '<rect x="' + (-width / 2).toFixed(1) + '" y="-10" width="' + width.toFixed(1) + '" height="20" rx="10"/>'
          + '<text y="0.5">' + escapeHtml(text) + '</text></g>'
        )
      } else if (bundleLabels?.length && dist >= 58) {
        const mid = midpoint(start, end)
        const expanded = Boolean(bundleInfo && store.expandedBundles?.has(bundleInfo.pairKey))
        let livePreview = ""
        if (bundleInfo && !expanded) {
          for (const bIdx of bundleInfo.edgeIndices) {
            const bEdge = store.graph!.edges[bIdx]
            const bFlow = bEdge && store.edgeFlow(bEdge.from, bEdge.to)
            if (bFlow?.preview) { livePreview = bFlow.preview; break }
          }
        }
        const summary = livePreview
          ? (bundleLabels[0] + ": " + livePreview)
          : (bundleLabels.length <= 2 ? bundleLabels.join(" · ") : (bundleLabels[0] + " +" + (bundleLabels.length - 1)))
        const { text, width } = formatBadgeText(summary, 22)
        const pairAttr = bundleInfo ? ' data-bundle-pair="' + escapeHtml(bundleInfo.pairKey) + '"' : ""
        badges.push(
          '<g class="wire-badge wire-bundle-badge' + (expanded ? " is-expanded" : "") + (livePreview ? " has-live" : "") + auditWireClass
          + '"' + pairAttr + ' transform="translate(' + mid.x.toFixed(1) + " " + mid.y.toFixed(1) + ')">'
          + '<title>' + escapeHtml(expanded ? "点击收起合并的数据连线" : ("已合并 " + bundleLabels.length + " 条数据连线（" + bundleLabels.join("、") + "）· 点击展开编辑")) + '</title>'
          + '<rect x="' + (-width / 2).toFixed(1) + '" y="-10" width="' + width.toFixed(1) + '" height="20" rx="10"/>'
          + '<text y="0.5">' + escapeHtml(text) + '</text></g>'
        )
      }
    })
    const anchors: Array<PinRef & { side: PortSide }> = wireDrag?.moving.length
      ? wireDrag.moving.map((edge) => wireDrag.origin.side === "in" ? { ...edge.from, side: "out" as const } : { ...edge.to, side: "in" as const })
      : [wireDrag?.origin ?? store.pendingPort].filter((a): a is PinRef & { side: PortSide } => Boolean(a))
    if (store.pointerWorld) {
      for (const anchor of anchors) {
        const point = locatePort(anchor.nodeId, anchor.pinId, anchor.side)
        if (!point) continue
        const path = anchor.side === "out" ? curve(point, store.pointerWorld) : curve(store.pointerWorld, point)
        lines.push('<path d="' + path + '" class="wire-line preview ' + store.wireClass(store.getPort(anchor, anchor.side)?.type) + '"/>')
      }
    }
    $("wires").innerHTML = lines.join("") + badges.join("")
  }

  function auditBadge(audit: ResolvedNodeAudit): string {
    const title = (audit.pinned
      ? (audit.label + " · 已锁定输出缓存（运行时跳过执行）")
      : ("审计分类：" + audit.label)) + (audit.sources.length ? "\n" + audit.sources.join("\n") : "")
    const label = audit.pinned ? "已锁缓存 · " + audit.label : audit.label
    return '<small class="node-audit-badge tier-' + escapeHtml(audit.pinned ? "pinned" : audit.tier)
      + '" title="' + escapeHtml(title) + '">' + escapeHtml(label) + '</small>'
  }

  function refreshGraphFields(): void {
    if (!store.graph) return
    if (!$("nodes").contains(document.activeElement) || !document.activeElement?.matches("input,textarea")) {
      renderNodes()
      return
    }
    const filter = refreshAuditSummary()
    for (const node of store.graph.nodes) {
      const card = $("node-" + node.id)
      const badge = card?.querySelector(".node-audit-badge")
      if (!card || !badge) continue
      const audit = resolveNodeAudit(store, node)
      badge.outerHTML = auditBadge(audit)
      for (const tier of Object.keys(TIER_META)) {
        card.classList.toggle("audit-tier-" + tier, audit.tier === tier)
      }
      card.classList.toggle("audit-filter-dimmed", !!filter && !audit.tiers.includes(filter))
      card.classList.toggle("audit-filter-match", !!filter && audit.tiers.includes(filter))
    }
    drawWires()
  }

  function refreshAuditSummary(): AuditTier | null {
    const counts = summarizeGraphAudit(store)
    if (store.graphAudit() && store.auditFilterTier && !counts[store.auditFilterTier]) {
      store.auditFilterTier = null
    }
    renderAuditSummary(counts)
    return store.auditFilterTier
  }

  function renderNodes(): void {
    if (!store.graph) return
    store.refreshGraphPorts()
    renderBreadcrumb()
    renderComments()
    const wiring = viewport.classList.contains("wiring")
    const proj = computeAuditProjection(store, { wiring })
    lastProjection = proj
    const filterTier = refreshAuditSummary()
    const visibleNodes = store.graph.nodes.filter((node) => !proj.hiddenNodes.has(node.id))
    const hoverDeps = store.auditMode && store.hoveredNodeId && !filterTier
      ? computeTransitiveDeps(store.graph.edges, store.hoveredNodeId)
      : null

    $("nodes").innerHTML = visibleNodes.map((node) => {
      const def = store.specOf(node)
      const audit = resolveNodeAudit(store, node)
      const inlinedChips = proj.inlinedByTarget.get(node.id) ?? []
      const rawInputs = store.pins(node, "in")
      const rawOutputs = store.pins(node, "out")
      const filteredIn = filterAuditPins(store, node, rawInputs, "in", { wiring, inlinedEdgeIndices: proj.inlinedEdgeIndices })
      const filteredOut = filterAuditPins(store, node, rawOutputs, "out", { wiring })
      const inputs = filteredIn.visible
      const outputs = filteredOut.visible
      const hiddenPinCount = filteredIn.hiddenCount + filteredOut.hiddenCount
      const isExpandedPins = Boolean(store.auditMode && store.expandedPinNodes?.has(node.id))
      const rows = Array.from({ length: Math.max(inputs.length, outputs.length) }, (_, index) =>
        '<div class="pinline">' + renderPin(inputs[index], "in", node) + renderPin(outputs[index], "out", node) + '</div>').join("")
      const pinToggleMarkup = (hiddenPinCount > 0 || isExpandedPins)
        ? '<button type="button" class="node-pins-toggle" data-toggle-pins="' + escapeHtml(node.id) + '">'
          + (isExpandedPins ? "收起未连引脚" : ("+" + hiddenPinCount + " 个未连引脚")) + '</button>'
        : ""
      const inlinedMarkup = inlinedChips.length
        ? '<div class="node-inlined-list">' + inlinedChips.map((chip) => {
          const chipSelected = store.selected === chip.sourceId || store.selectedNodes.has(chip.sourceId)
          return '<button type="button" class="node-inlined-chip ' + chip.wireClass + (chipSelected ? " selected" : "")
            + '" data-inlined-node="' + escapeHtml(chip.sourceId)
            + '" title="来自折叠常量「' + escapeHtml(chip.sourceName) + '」（点击选中并编辑）">'
            + '<span class="inlined-key">' + escapeHtml(chip.targetPinLabel) + '</span>'
            + '<span class="inlined-val">' + escapeHtml(chip.valuePreview) + '</span></button>'
        }).join("") + '</div>'
        : ""
      const { controls, showsSummary } = nodeContent.markup(node)
      const targetSg = def.subgraphRole === "call" ? store.getSubgraph(String(node.config.subgraphId ?? "")) : null
      const foot = showsSummary ? "" : (targetSg
        ? ("子蓝图 · " + (targetSg.nodes?.length ?? 0) + " 节点 · 双击进入编辑")
        : formatSummary(node, def))
      const visitCount = store.nodeRun(node.id)?.latest?.visit ?? 0
      const isSelected = node.id === store.selected || store.selectedNodes.has(node.id)
      const isPinned = audit.pinned
      const canViewSubgraph = def.subgraphRole === "call"
      const displayName = store.nodeName(node)
      const hasIntentTitle = Boolean(node.name && node.name.trim() && node.name.trim() !== def.label && !def.variableAccess && !canViewSubgraph)
      const filterDimmed = Boolean(filterTier && !audit.tiers.includes(filterTier))
      const filterMatched = Boolean(filterTier && audit.tiers.includes(filterTier))
      const hoverDimmed = Boolean(hoverDeps && !hoverDeps.nodes.has(node.id))
      const hoverMatched = Boolean(hoverDeps && hoverDeps.nodes.has(node.id))
      const customTint = validHexColor(def.color)
      return '<article id="node-' + escapeHtml(node.id) + '" class="node ' + escapeHtml(def.style)
        + " audit-tier-" + escapeHtml(audit.tier)
        + (def.missing ? " missing" : "")
        + (isSelected ? " selected" : "")
        + (isPinned ? " is-pinned" : "")
        + (filterDimmed ? " audit-filter-dimmed" : "")
        + (filterMatched ? " audit-filter-match" : "")
        + (hoverDimmed ? " audit-hover-dimmed" : "")
        + (hoverMatched ? " audit-hover-focus" : "")
        + " " + nodeRunClass(node)
        + '" style="left:' + node.x + "px;top:" + node.y + "px;--node-width:" + def.width + 'px' + (customTint ? ";--tint:" + customTint : "")
        + '" data-card="' + escapeHtml(node.id) + '">'
        + (node.breakpoint ? '<span class="node-breakpoint-dot" title="已设断点：执行到达此节点前中断（F9 切换）"></span>' : "")
        + '<div class="node-head" tabindex="0" aria-label="' + escapeHtml(displayName) + '"'
        + (canViewSubgraph ? ' title="双击进入编辑子蓝图，Alt+双击重命名"' : "") + '>'
        + tile(def) + '<div class="node-title"><div class="node-title-text"><span>' + escapeHtml(displayName) + '</span>'
        + (hasIntentTitle ? '<small class="node-type-sub">' + escapeHtml(def.label) + '</small>' : "")
        + '</div>'
        + auditBadge(audit)
        + (visitCount > 1 ? '<small class="node-visit-badge" title="循环执行次数">×' + visitCount + '</small>' : "")
        + '</div>'
        + (canViewSubgraph ? '<button type="button" class="icon-btn node-subgraph-button" data-view-subgraph aria-label="进入编辑子蓝图" title="进入编辑子蓝图">' + icon("layout") + '</button>' : "")
        + '</div>'
        + (rows || pinToggleMarkup ? '<div class="node-pins">' + rows + pinToggleMarkup + '</div>' : "")
        + inlinedMarkup
        + controls
        + nodeContent.previewMarkup(node)
        + (foot ? '<div class="node-foot" title="' + escapeHtml(foot) + '">' + escapeHtml(foot) + '</div>' : "")
        + '<div class="node-run-output" hidden></div>'
        + '<div class="node-progress">' + nodeProgressMarkup(node) + '</div></article>'
    }).join("")
    nodeContent.hydrateImages($("nodes"))
    nodeContent.mountPreviews($("nodes"))
    if (store.locked) {
      for (const control of $("nodes").querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("[data-node-config], [data-node-file], .port")) {
        if (control.matches(".port")) {
          control.disabled = true
          continue
        }
        const cardId = control.closest<HTMLElement>("[data-card]")?.dataset.card
        const node = cardId ? store.getNode(cardId) : null
        control.disabled = !store.canEditNodeConfig(node)
      }
    }
    visibleNodes.forEach(nodeContent.refreshOutput)
    const selCount = store.selectedNodes.size > 1 ? " · 已选 " + store.selectedNodes.size : ""
    const foldedNote = proj.hiddenNodes.size ? "（折叠 " + proj.hiddenNodes.size + " 常量）" : ""
    $("node-count").textContent = store.graph.nodes.length + " 个节点" + foldedNote + selCount
    const types = new Set(visibleNodes.flatMap((node) =>
      [...store.pins(node, "in"), ...store.pins(node, "out")].map((port) => port.type)))
    const legend = $("type-legend")
    legend.hidden = !types.size
    legend.innerHTML = Object.entries(wireTypes).filter(([type]) => types.has(type)).map(([type, [, label]]) =>
      '<span class="' + store.wireClass(type) + '"><i></i>' + escapeHtml(label) + '</span>').join("")
    drawWires(hoverDeps)
  }

  function syncSelectionVisuals(): void {
    if (!store.graph) return
    for (const node of store.graph.nodes) {
      const card = $("node-" + node.id)
      if (!card) continue
      const isSelected = node.id === store.selected || store.selectedNodes.has(node.id)
      card.classList.toggle("selected", isSelected)
    }
    for (const chip of $("nodes").querySelectorAll<HTMLElement>("[data-inlined-node]")) {
      const srcId = chip.dataset.inlinedNode ?? ""
      chip.classList.toggle("selected", srcId === store.selected || store.selectedNodes.has(srcId))
    }
    const selCount = store.selectedNodes.size > 1 ? " · 已选 " + store.selectedNodes.size : ""
    const foldedNote = lastProjection?.hiddenNodes?.size ? "（折叠 " + lastProjection.hiddenNodes.size + " 常量）" : ""
    $("node-count").textContent = store.graph.nodes.length + " 个节点" + foldedNote + selCount
    drawWires()
  }

  function refreshNodeProgress(node: NodeInstance): void {
    const card = $("node-" + node.id)
    if (card) {
      for (const phase of Object.keys(phaseLabels)) card.classList.remove("phase-" + phase)
      card.classList.add(nodeRunClass(node))
      const prog = card.querySelector(".node-progress")
      if (prog) prog.innerHTML = nodeProgressMarkup(node)
      const visitCount = store.nodeRun(node.id)?.latest?.visit ?? 0
      const title = card.querySelector(".node-title")
      const existing = title?.querySelector(".node-visit-badge")
      if (visitCount > 1 && title) {
        if (existing) existing.textContent = "×" + visitCount
        else title.insertAdjacentHTML("beforeend", '<small class="node-visit-badge" title="循环执行次数">×' + visitCount + '</small>')
      } else if (existing) existing.remove()
      nodeContent.refreshOutput(node)
    }
    callbacks.onProgressRefresh?.(node)
  }

  function focusNode(nodeId: string): void {
    if (!store.graph) return
    const node = store.getNode(nodeId)
    if (!node) return
    let focusTarget = node
    if (lastProjection?.hiddenNodes?.has(node.id)) {
      const edge = store.graph.edges.find((e) => e.from.nodeId === node.id)
      const consumer = edge && store.getNode(edge.to.nodeId)
      if (consumer) focusTarget = consumer
    }
    const width = viewport.clientWidth
    const height = viewport.clientHeight
    const cardW = store.specOf(focusTarget).width ?? 180
    store.setSelection([node.id])
    store.selectedVariable = null
    store.selectedEdge = -1
    if (width && height) {
      store.view.x = width / 2 - (focusTarget.x + cardW / 2) * store.view.scale
      store.view.y = height / 2 - (focusTarget.y + 60) * store.view.scale
      setView()
    }
    callbacks.render()
  }

  function fit(): void {
    if (!store.graph) return
    const width = viewport.clientWidth
    const height = viewport.clientHeight
    const targets = store.graph.nodes.filter((n) => !lastProjection?.hiddenNodes?.has(n.id))
    const list = targets.length ? targets : store.graph.nodes
    if (!list.length || !width || !height) return
    const box = list.reduce((b, node) => {
      const el = $("node-" + node.id)
      return {
        left: Math.min(b.left, node.x), top: Math.min(b.top, node.y),
        right: Math.max(b.right, node.x + store.specOf(node).width),
        bottom: Math.max(b.bottom, node.y + (el?.offsetHeight ?? 130)),
      }
    }, { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity })
    const padding = width > 650 ? 44 : 18
    const graphWidth = box.right - box.left
    const graphHeight = box.bottom - box.top
    const scale = Math.max(.25, Math.min(1.15, (width - padding * 2) / graphWidth, (height - 124) / graphHeight))
    store.view = {
      scale,
      x: (width - graphWidth * scale) / 2 - box.left * scale,
      y: (height - graphHeight * scale) / 2 - box.top * scale,
    }
    setView()
    drawWires()
  }

  return {
    viewport,
    snapCoord,
    setView,
    screenToWorld,
    worldToScreen,
    viewportPoint,
    zoomAt,
    centerPoint,
    measureNodeSizes,
    pinElement,
    locatePort,
    curve,
    renderBreadcrumb,
    renderComments,
    drawWires,
    renderNodes,
    refreshGraphFields,
    syncSelectionVisuals,
    syncHoverVisuals,
    refreshNodeProgress,
    focusNode,
    fit,
  }
}
