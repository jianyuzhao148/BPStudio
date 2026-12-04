"use strict"
import { $, icon, tile, escapeHtml, phaseLabels } from "./icons.js"

export function createCanvasRenderer(store, viewport, nodeContent, callbacks) {
  const { wireTypes, portsSdk } = store
  const snapCoord = (v) => store.snapGrid ? Math.round(v / 10) * 10 : Math.round(v)

  function setView() {
    $("world").style.transform = "translate(" + store.view.x + "px," + store.view.y + "px) scale(" + store.view.scale + ")"
    const spacing = 22 * store.view.scale
    viewport.style.backgroundSize = spacing + "px " + spacing + "px"
    viewport.style.backgroundPosition = (store.view.x % spacing) + "px " + (store.view.y % spacing) + "px"
    $("zoom-label").textContent = Math.round(store.view.scale * 100) + "%"
  }

  function screenToWorld(x, y) {
    return { x: (x - store.view.x) / store.view.scale, y: (y - store.view.y) / store.view.scale }
  }

  function worldToScreen(x, y) {
    return { x: x * store.view.scale + store.view.x, y: y * store.view.scale + store.view.y }
  }

  function viewportPoint(event) {
    const rect = viewport.getBoundingClientRect()
    return [event.clientX - rect.left, event.clientY - rect.top]
  }

  function zoomAt(scale, x, y) {
    const point = screenToWorld(x, y)
    store.view.scale = Math.min(2, Math.max(.25, scale))
    store.view.x = x - point.x * store.view.scale
    store.view.y = y - point.y * store.view.scale
    setView()
  }

  function centerPoint() {
    const point = screenToWorld(viewport.clientWidth * .48, viewport.clientHeight * .46)
    while (store.graph.nodes.some((node) => Math.abs(node.x - point.x) < 36 && Math.abs(node.y - point.y) < 58)) point.y += 128
    return { x: snapCoord(point.x), y: snapCoord(point.y) }
  }

  function measureNodeSizes() {
    const sizes = new Map()
    for (const node of store.graph.nodes) {
      const el = $("node-" + node.id)
      if (el) sizes.set(node.id, { width: el.offsetWidth, height: el.offsetHeight })
    }
    return sizes
  }

  function pinElement(ref) {
    const selector = '[data-side="' + ref.side + '"][data-pin="' + ref.pinId + '"]'
    return $("node-" + ref.nodeId)?.querySelector(selector)
  }

  function locatePort(nodeId, pinId, side) {
    const element = pinElement({ nodeId, pinId, side })
    if (!element) return null
    const rect = element.getBoundingClientRect()
    const frame = viewport.getBoundingClientRect()
    return screenToWorld(rect.left + rect.width / 2 - frame.left, rect.top + rect.height / 2 - frame.top)
  }

  function curve(start, end) {
    const handle = Math.max(31, Math.abs(end.x - start.x) * .44)
    return "M" + start.x + "," + start.y + " C" + (start.x + handle) + "," + start.y
      + " " + (end.x - handle) + "," + end.y + " " + end.x + "," + end.y
  }

  function midpoint(start, end) {
    const handle = Math.max(31, Math.abs(end.x - start.x) * .44)
    const c1x = start.x + handle
    const c2x = end.x - handle
    return {
      x: 0.125 * start.x + 0.375 * c1x + 0.375 * c2x + 0.125 * end.x,
      y: 0.5 * (start.y + end.y),
    }
  }

  function renderPin(port, side, node) {
    if (!port) return "<span></span>"
    const kind = port.type === "Exec" ? "exec" : "data"
    const ref = { nodeId: node.id, pinId: port.id, side }
    const isPending = store.pendingPort?.side === side && store.samePin(store.pendingPort, ref)
    const count = store.edgesAt(ref).length
    const multiple = store.acceptsMultiple(port, side)
    const style = store.wireClass(port.type)
    const label = (side === "in" ? "输入 " : "输出 ") + port.label + " · " + port.type
    return '<div class="pin ' + side + ' ' + kind + ' ' + style + '"><button class="port ' + kind
      + (isPending ? " pending" : "") + (count ? " connected" : "")
      + (portsSdk.isArrayType(port.type) ? " array" : "")
      + (portsSdk.isGenericType(port.type) ? " generic" : "")
      + '" type="button" data-node="' + escapeHtml(node.id) + '" data-pin="' + escapeHtml(port.id) + '" data-side="' + side
      + '" title="' + escapeHtml(label + " · " + (multiple ? "可接多线" : "单线") + (count ? " · 已连接 " + count + " 条" : "") + " · 可拖动")
      + '" aria-label="' + escapeHtml(label) + '"></button><span class="pin-label" data-pin-label-node="' + escapeHtml(node.id)
      + '" data-pin-label-side="' + side + '" data-pin-label-pin="' + escapeHtml(port.id)
      + '" title="双击重命名引脚">' + escapeHtml(port.label) + '</span>'
      + (multiple && count > 1 ? '<small class="pin-count">×' + count + '</small>' : "") + '</div>'
  }

  function progressRail(node, current) {
    const total = store.specOf(node).steps.length
    const complete = current?.complete ?? 0
    if (!total) return ""
    const summary = complete + " / " + total + " 步完成"
    return '<div class="progress-rail" role="progressbar" aria-label="' + escapeHtml(store.nodeName(node))
      + '执行进度" aria-valuemin="0" aria-valuemax="' + total + '" aria-valuenow="' + complete
      + '" aria-valuetext="' + escapeHtml(summary) + '"><span style="--progress:' + 100 * complete / total + '%"></span></div>'
  }

  function nodeProgressMarkup(node) {
    const def = store.specOf(node)
    if (def.missing) return '<div class="node-progress-line"><span class="node-progress-label">需安装缺失扩展后运行</span></div>'
    const current = store.nodeRun(node.id)?.latest
    const running = current?.phase === "running"
    const title = (running && current.steps[current.active]?.label) || phaseLabels[current?.phase ?? "idle"]
    const total = def.steps.length
    return '<div class="node-progress-line"><span class="node-progress-label" title="' + escapeHtml(title) + '">' + escapeHtml(title) + '</span>'
      + (total ? '<span class="progress-count">' + (current?.complete ?? 0) + "/" + total + '</span>' : "")
      + '</div>' + progressRail(node, current)
  }

  function nodeRunClass(node) {
    return "phase-" + (store.nodeRun(node.id)?.latest?.phase ?? "idle")
  }

  function renderBreadcrumb() {
    const nav = $("canvas-breadcrumb")
    const panel = $("canvas-panel")
    if (!nav) return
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

  $("canvas-breadcrumb")?.addEventListener("click", (event) => {
    const btn = event.target.closest("[data-crumb-depth]")
    if (!btn) return
    callbacks.onExitSubgraph?.(Number(btn.dataset.crumbDepth))
  })

  function renderComments() {
    const container = $("comments")
    if (!container) return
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

  function drawWires() {
    const bindings = store.getBindings()
    const wireDrag = store.drag?.kind === "wire" && store.drag.moved ? store.drag : null
    const now = Date.now()
    const lines = []
    const badges = []
    store.graph.edges.forEach((line, index) => {
      const start = locatePort(line.from.nodeId, line.from.pinId, "out")
      const end = locatePort(line.to.nodeId, line.to.pinId, "in")
      if (!start || !end) return
      const type = store.getPort(line.from, "out", bindings)?.type
      const flow = store.edgeFlow(line.from, line.to)
      const traversed = Boolean(flow)
      const active = Boolean(flow && flow.activeUntil > now)
      const classes = store.wireClass(type)
        + (index === store.selectedEdge ? " active" : "")
        + (wireDrag?.moving.includes(line) ? " reconnecting" : "")
        + (traversed ? " flow-traversed" : "")
      const path = curve(start, end)
      lines.push(
        '<path d="' + path + '" class="wire-texture"/>'
        + '<path d="' + path + '" class="wire-hit" data-edge="' + index + '"/>'
        + '<path d="' + path + '" class="wire-line ' + classes + '"/>'
        + (active ? '<path d="' + path + '" class="wire-pulse ' + store.wireClass(type) + '"/>' : "")
      )
      if (flow?.kind === "data" && flow.preview && Math.hypot(end.x - start.x, end.y - start.y) >= 75) {
        const mid = midpoint(start, end)
        let text = ""
        let units = 0
        for (const ch of Array.from(flow.preview)) {
          const w = ch.charCodeAt(0) > 127 ? 1.7 : 1
          if (units + w > 18) { text += "…"; units += 1.2; break }
          text += ch
          units += w
        }
        const width = Math.min(180, Math.max(44, units * 7 + 18))
        badges.push(
          '<g class="wire-badge ' + store.wireClass(type) + '" transform="translate(' + mid.x.toFixed(1) + " " + mid.y.toFixed(1) + ')">'
          + '<rect x="' + (-width / 2).toFixed(1) + '" y="-10" width="' + width.toFixed(1) + '" height="20" rx="10"/>'
          + '<text y="0.5">' + escapeHtml(text) + '</text></g>'
        )
      }
    })
    const anchors = wireDrag?.moving.length
      ? wireDrag.moving.map((edge) => wireDrag.origin.side === "in" ? { ...edge.from, side: "out" } : { ...edge.to, side: "in" })
      : [wireDrag?.origin ?? store.pendingPort].filter(Boolean)
    if (store.pointerWorld) {
      for (const anchor of anchors) {
        const point = locatePort(anchor.nodeId, anchor.pinId, anchor.side)
        if (!point) continue
        const path = anchor.side === "out" ? curve(point, store.pointerWorld) : curve(store.pointerWorld, point)
        lines.push('<path d="' + path + '" class="wire-line preview ' + store.wireClass(store.getPort(anchor, anchor.side, bindings)?.type) + '"/>')
      }
    }
    $("wires").innerHTML = lines.join("") + badges.join("")
  }

  function renderNodes() {
    renderBreadcrumb()
    renderComments()
    const bindings = store.getBindings()
    $("nodes").innerHTML = store.graph.nodes.map((node) => {
      const def = store.specOf(node)
      const inputs = store.pins(node, "in", bindings)
      const outputs = store.pins(node, "out", bindings)
      const rows = Array.from({ length: Math.max(inputs.length, outputs.length) }, (_, index) =>
        '<div class="pinline">' + renderPin(inputs[index], "in", node) + renderPin(outputs[index], "out", node) + '</div>').join("")
      const { controls, showsSummary } = nodeContent.markup(node, bindings)
      const targetSg = def.subgraphRole === "call" ? store.getSubgraph(node.config.subgraphId) : null
      const foot = showsSummary ? "" : (targetSg
        ? ("子蓝图 · " + (targetSg.nodes?.length ?? 0) + " 节点 · 双击进入编辑")
        : portsSdk.formatSummary(node, def))
      const visitCount = store.nodeRun(node.id)?.latest?.visit ?? 0
      const isSelected = node.id === store.selected || store.selectedNodes.has(node.id)
      const isPinned = store.isNodePinned(node.id)
      const canViewSubgraph = def.subgraphRole === "call"
      return '<article id="node-' + escapeHtml(node.id) + '" class="node ' + escapeHtml(def.style)
        + (def.missing ? " missing" : "")
        + (isSelected ? " selected" : "")
        + (isPinned ? " is-pinned" : "")
        + (node.breakpoint ? " has-breakpoint" : "")
        + " " + nodeRunClass(node)
        + '" style="left:' + node.x + "px;top:" + node.y + "px;--node-width:" + def.width + 'px" data-card="' + escapeHtml(node.id) + '">'
        + (node.breakpoint ? '<span class="node-breakpoint-dot" title="已设断点：执行到达此节点前中断（F9 切换）"></span>' : "")
        + '<div class="node-head" tabindex="0" aria-label="' + escapeHtml(store.nodeName(node)) + '"'
        + (canViewSubgraph ? ' title="双击进入编辑子蓝图，Alt+双击重命名"' : "") + '>'
        + tile(def) + '<div class="node-title"><span>' + escapeHtml(store.nodeName(node)) + '</span>'
        + (isPinned ? '<small class="node-pin-badge" title="已锁定输出缓存：运行时跳过执行直接复用">锁定</small>' : "")
        + (visitCount > 1 ? '<small class="node-visit-badge" title="循环执行次数">×' + visitCount + '</small>' : "")
        + '</div>'
        + (canViewSubgraph ? '<button type="button" class="icon-btn node-subgraph-button" data-view-subgraph aria-label="进入编辑子蓝图" title="进入编辑子蓝图">' + icon("layout") + '</button>' : "")
        + '</div>'
        + '<div class="node-pins">' + rows + '</div>'
        + controls
        + nodeContent.previewMarkup(node)
        + (foot ? '<div class="node-foot" title="' + escapeHtml(foot) + '">' + escapeHtml(foot) + '</div>' : "")
        + '<div class="node-run-output" hidden></div>'
        + '<div class="node-progress">' + nodeProgressMarkup(node) + '</div></article>'
    }).join("")
    nodeContent.hydrateImages($("nodes"))
    nodeContent.mountPreviews($("nodes"))
    for (const control of $("nodes").querySelectorAll("[data-preview-edit]")) control.disabled = store.locked
    if (store.locked) {
      for (const control of $("nodes").querySelectorAll("[data-node-config], [data-node-file], .port")) control.disabled = true
    }
    store.graph.nodes.forEach(nodeContent.refreshOutput)
    const selCount = store.selectedNodes.size > 1 ? " · 已选 " + store.selectedNodes.size : ""
    $("node-count").textContent = store.graph.nodes.length + " 个节点" + selCount
    const types = new Set(store.graph.nodes.flatMap((node) =>
      [...store.pins(node, "in", bindings), ...store.pins(node, "out", bindings)].map((port) => port.type)))
    const legend = $("type-legend")
    legend.hidden = !types.size
    legend.innerHTML = Object.entries(wireTypes).filter(([type]) => types.has(type)).map(([type, [, label]]) =>
      '<span class="' + store.wireClass(type) + '"><i></i>' + escapeHtml(label) + '</span>').join("")
    drawWires()
  }

  function syncSelectionVisuals() {
    for (const node of store.graph.nodes) {
      const card = $("node-" + node.id)
      if (!card) continue
      const isSelected = node.id === store.selected || store.selectedNodes.has(node.id)
      card.classList.toggle("selected", isSelected)
    }
    const selCount = store.selectedNodes.size > 1 ? " · 已选 " + store.selectedNodes.size : ""
    $("node-count").textContent = store.graph.nodes.length + " 个节点" + selCount
    drawWires()
  }

  function refreshNodeProgress(node) {
    const card = $("node-" + node.id)
    if (card) {
      for (const phase of Object.keys(phaseLabels)) card.classList.remove("phase-" + phase)
      card.classList.add(nodeRunClass(node))
      card.querySelector(".node-progress").innerHTML = nodeProgressMarkup(node)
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

  function focusNode(nodeId) {
    const node = store.getNode(nodeId)
    if (!node) return
    const width = viewport.clientWidth
    const height = viewport.clientHeight
    const cardW = store.specOf(node).width ?? 180
    store.setSelection([node.id])
    store.selectedVariable = null
    store.selectedEdge = -1
    if (width && height) {
      store.view.x = width / 2 - (node.x + cardW / 2) * store.view.scale
      store.view.y = height / 2 - (node.y + 60) * store.view.scale
      setView()
    }
    callbacks.render()
  }

  function fit() {
    const width = viewport.clientWidth
    const height = viewport.clientHeight
    if (!store.graph.nodes.length || !width || !height) return
    const box = store.graph.nodes.reduce((b, node) => {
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
    syncSelectionVisuals,
    refreshNodeProgress,
    focusNode,
    fit,
  }
}
