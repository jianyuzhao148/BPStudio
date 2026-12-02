"use strict"
import { $, icon, tile, escapeHtml, edgeKey, phaseLabels } from "./icons.js"

export function createCanvas(store, callbacks) {
  const viewport = $("viewport")
  const { registry, wireTypes, portsSdk } = store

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
    return point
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
      + '" aria-label="' + escapeHtml(label) + '"></button><span>' + escapeHtml(port.label) + '</span>'
      + (multiple && count > 1 ? '<small class="pin-count">×' + count + '</small>' : "") + '</div>'
  }

  function progressRail(node, current) {
    const total = registry[node.typeId].steps.length
    const complete = current?.complete ?? 0
    if (!total) return ""
    const summary = complete + " / " + total + " 步完成"
    return '<div class="progress-rail" role="progressbar" aria-label="' + escapeHtml(store.nodeName(node))
      + '执行进度" aria-valuemin="0" aria-valuemax="' + total + '" aria-valuenow="' + complete
      + '" aria-valuetext="' + escapeHtml(summary) + '"><span style="--progress:' + 100 * complete / total + '%"></span></div>'
  }

  function nodeProgressMarkup(node) {
    const current = store.nodeRuns.get(node.id)?.latest
    const running = current?.phase === "running"
    const title = (running && current.steps[current.active]?.label) || phaseLabels[current?.phase ?? "idle"]
    const total = registry[node.typeId].steps.length
    return '<div class="node-progress-line"><span class="node-progress-label" title="' + escapeHtml(title) + '">' + escapeHtml(title) + '</span>'
      + (total ? '<span class="progress-count">' + (current?.complete ?? 0) + "/" + total + '</span>' : "")
      + '</div>' + progressRail(node, current)
  }

  function nodeRunClass(node) {
    return "phase-" + (store.nodeRuns.get(node.id)?.latest?.phase ?? "idle")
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
      const flow = store.edgeFlows.get(edgeKey(line.from, line.to))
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
    const bindings = store.getBindings()
    $("nodes").innerHTML = store.graph.nodes.map((node) => {
      const def = registry[node.typeId]
      const inputs = store.pins(node, "in", bindings)
      const outputs = store.pins(node, "out", bindings)
      const rows = Array.from({ length: Math.max(inputs.length, outputs.length) }, (_, index) =>
        '<div class="pinline">' + renderPin(inputs[index], "in", node) + renderPin(outputs[index], "out", node) + '</div>').join("")
      const foot = portsSdk.formatSummary(node, def)
      const visitCount = store.nodeRuns.get(node.id)?.latest?.visit ?? 0
      return '<article id="node-' + escapeHtml(node.id) + '" class="node ' + escapeHtml(def.style)
        + (node.id === store.selected ? " selected" : "")
        + (node.breakpoint ? " has-breakpoint" : "")
        + " " + nodeRunClass(node)
        + '" style="left:' + node.x + "px;top:" + node.y + "px;--node-width:" + def.width + 'px" data-card="' + escapeHtml(node.id) + '">'
        + (node.breakpoint ? '<span class="node-breakpoint-dot" title="已设断点：执行到达此节点前中断（F9 切换）"></span>' : "")
        + '<div class="node-head" tabindex="0" aria-label="' + escapeHtml(store.nodeName(node)) + '">'
        + tile(def) + '<div class="node-title"><span>' + escapeHtml(store.nodeName(node)) + '</span>'
        + (visitCount > 1 ? '<small class="node-visit-badge" title="循环执行次数">×' + visitCount + '</small>' : "")
        + '</div></div>'
        + '<div class="node-pins">' + rows + '</div>'
        + (foot ? '<div class="node-foot" title="' + escapeHtml(foot) + '">' + escapeHtml(foot) + '</div>' : "")
        + '<div class="node-progress">' + nodeProgressMarkup(node) + '</div></article>'
    }).join("")
    $("node-count").textContent = store.graph.nodes.length + " 个节点"
    const types = new Set(store.graph.nodes.flatMap((node) =>
      [...store.pins(node, "in", bindings), ...store.pins(node, "out", bindings)].map((port) => port.type)))
    const legend = $("type-legend")
    legend.hidden = !types.size
    legend.innerHTML = Object.entries(wireTypes).filter(([type]) => types.has(type)).map(([type, [, label]]) =>
      '<span class="' + store.wireClass(type) + '"><i></i>' + escapeHtml(label) + '</span>').join("")
    drawWires()
  }

  function refreshNodeProgress(node) {
    const card = $("node-" + node.id)
    if (card) {
      for (const phase of Object.keys(phaseLabels)) card.classList.remove("phase-" + phase)
      card.classList.add(nodeRunClass(node))
      card.querySelector(".node-progress").innerHTML = nodeProgressMarkup(node)
      const visitCount = store.nodeRuns.get(node.id)?.latest?.visit ?? 0
      const title = card.querySelector(".node-title")
      const existing = title?.querySelector(".node-visit-badge")
      if (visitCount > 1 && title) {
        if (existing) existing.textContent = "×" + visitCount
        else title.insertAdjacentHTML("beforeend", '<small class="node-visit-badge" title="循环执行次数">×' + visitCount + '</small>')
      } else if (existing) existing.remove()
    }
    callbacks.onProgressRefresh?.(node)
  }

  function fit() {
    const width = viewport.clientWidth
    const height = viewport.clientHeight
    if (!store.graph.nodes.length || !width || !height) return
    const box = store.graph.nodes.reduce((b, node) => {
      const el = $("node-" + node.id)
      return {
        left: Math.min(b.left, node.x), top: Math.min(b.top, node.y),
        right: Math.max(b.right, node.x + registry[node.typeId].width),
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

  function markDropTarget(port, valid) {
    if (store.dropTarget) store.dropTarget.classList.remove("can-drop", "invalid-drop")
    store.dropTarget = port
    if (port) port.classList.add(valid ? "can-drop" : "invalid-drop")
  }

  function closeWireMenu() {
    store.wireMenu = null
    $("wire-menu").hidden = true
  }

  function resetConnection() {
    store.pendingPort = null
    store.pointerWorld = null
    $("wire-tip").hidden = true
    closeWireMenu()
    markDropTarget(null)
  }

  function portRef(element) {
    return { nodeId: element.dataset.node, pinId: element.dataset.pin, side: element.dataset.side }
  }

  function edgeBetween(a, b) {
    const [from, to] = a.side === "out" ? [a, b] : [b, a]
    return store.connection(from.nodeId, from.pinId, to.nodeId, to.pinId)
  }

  function planConnections(changes) {
    const moved = new Set(changes.map(({ before }) => before))
    const priority = new Map(store.graph.edges.map((edge, index) => [edge, index]))
    let edges = store.graph.edges.filter((edge) => !moved.has(edge))
    const added = new Set()
    let replaced = 0
    for (const { edge, before } of changes) {
      if (edge.from.nodeId === edge.to.nodeId) return { error: "请选择另一个节点的引脚" }
      const rawOutput = store.getPort(edge.from, "out", new Map())
      const rawInput = store.getPort(edge.to, "in", new Map())
      if (!rawOutput || !rawInput) return { error: "类型不兼容，请连接相同类型的引脚" }
      const conflicts = edges.filter((existing) =>
        (!store.acceptsMultiple(rawInput, "in") && store.samePin(existing.to, edge.to))
        || (!store.acceptsMultiple(rawOutput, "out") && store.samePin(existing.from, edge.from)))
      if (conflicts.some((existing) => added.has(existing))) return { error: "目标是单线引脚，无法同时移动这些连线" }
      const candidateBase = edges.filter((existing) => !conflicts.includes(existing))
      const bindings = store.getBindings(candidateBase)
      const output = store.getPort(edge.from, "out", bindings)
      const input = store.getPort(edge.to, "in", bindings)
      if (!output || !input || !portsSdk.typesCompatible(output.type, input.type)) {
        return { error: "类型不兼容，请连接相同类型的引脚" }
      }
      if (edges.some((existing) => store.sameEdge(existing, edge))) continue
      replaced += conflicts.length
      edges = candidateBase
      edges.push(edge)
      added.add(edge)
      priority.set(edge, before ? priority.get(before) : store.graph.edges.length + added.size)
    }
    const finalBindings = store.getBindings(edges)
    for (const edge of edges) {
      const output = store.getPort(edge.from, "out", finalBindings)
      const input = store.getPort(edge.to, "in", finalBindings)
      if (!output || !input || !portsSdk.typesCompatible(output.type, input.type)) {
        return { error: "连线后泛型引脚类型冲突" }
      }
    }
    edges.sort((a, b) => priority.get(a) - priority.get(b))
    return {
      edges,
      replaced,
      changed: edges.length !== store.graph.edges.length
        || edges.some((edge, index) => !store.sameEdge(edge, store.graph.edges[index])),
    }
  }

  function evaluateDrop(origin, target, moving) {
    if (moving.length) {
      if (origin.side !== target.side) return { error: "改接时请选择同方向的引脚" }
      if (store.samePin(origin, target)) return { edges: store.graph.edges, changed: false, replaced: 0 }
      return planConnections(moving.map((before) => ({
        before,
        edge: origin.side === "in"
          ? store.connection(before.from.nodeId, before.from.pinId, target.nodeId, target.pinId)
          : store.connection(target.nodeId, target.pinId, before.to.nodeId, before.to.pinId),
      })))
    }
    if (origin.side === target.side) return { error: "请连接一个输入引脚和一个输出引脚" }
    return planConnections([{ edge: edgeBetween(origin, target) }])
  }

  function applyConnections(plan) {
    if (plan.changed) {
      store.checkpoint()
      store.graph.edges = plan.edges
      store.saveGraph()
    }
    store.selectedEdge = -1
    resetConnection()
    callbacks.render()
  }

  function showWireTip(message, state = "") {
    const tip = $("wire-tip")
    tip.textContent = message
    tip.className = "wire-tip" + (state ? " " + state : "")
    tip.hidden = false
  }

  function clickPort(ref) {
    if (!store.pendingPort) {
      store.pendingPort = ref
      const direction = ref.side === "out" ? "输入" : "输出"
      showWireTip("选择 " + store.getPort(ref).type + " " + direction + "引脚 · Esc 取消")
      pinElement(ref)?.classList.add("pending")
      return
    }
    if (store.samePin(store.pendingPort, ref) && store.pendingPort.side === ref.side) {
      resetConnection()
      renderNodes()
      return
    }
    const plan = evaluateDrop(store.pendingPort, ref, [])
    if (plan.error) showWireTip(plan.error, "invalid-drop")
    else applyConnections(plan)
  }

  function positionCanvasMenu(menu, x, y) {
    menu.hidden = false
    menu.style.left = Math.max(8, Math.min(x, viewport.clientWidth - menu.offsetWidth - 8)) + "px"
    menu.style.top = Math.max(8, Math.min(y, viewport.clientHeight - menu.offsetHeight - 8)) + "px"
    menu.querySelector("button")?.focus()
  }

  function openWireMenu(origin, x, y) {
    const opposite = origin.side === "in" ? "outputs" : "inputs"
    const { type } = store.getPort(origin)
    const choices = Object.entries(registry)
      .filter(([, spec]) => !spec.variableAccess && !spec.hidden)
      .flatMap(([key, def]) => def[opposite]
        .filter((port) => origin.side === "out"
          ? portsSdk.typesCompatible(type, port.type)
          : portsSdk.typesCompatible(port.type, type))
        .map((port) => ({ key, pinId: port.id, label: port.label })))
    if (!choices.length) {
      store.toast("节点库中没有兼容的 " + type + " 引脚")
      return
    }
    store.wireMenu = { origin, point: screenToWorld(x, y), choices }
    const menu = $("wire-menu")
    menu.innerHTML = '<div class="wire-menu-heading">添加兼容节点 · ' + escapeHtml(type) + '</div>' + choices.map((choice, index) => {
      const def = registry[choice.key]
      return '<button type="button" class="catalog-item" data-wire-choice="' + index + '">' + tile(def)
        + '<span>' + escapeHtml(def.label) + " · " + escapeHtml(choice.label) + '</span></button>'
    }).join("")
    positionCanvasMenu(menu, x, y)
  }

  function openVariableMenu(variable, x, y) {
    resetConnection()
    store.wireMenu = { variableId: variable.id, point: screenToWorld(x, y) }
    const menu = $("wire-menu")
    menu.innerHTML = '<div class="wire-menu-heading">' + escapeHtml(variable.name) + '</div>'
      + [["get", "取值"], ["set", "赋值"]].map(([key, label]) => '<button type="button" class="catalog-item" data-variable-choice="'
        + key + '">' + tile(registry["data.variable." + key]) + '<span>' + label + '</span></button>').join("")
    positionCanvasMenu(menu, x, y)
  }

  function addNode(typeId, point, origin, pinId, config, name) {
    const before = JSON.stringify(store.graph)
    const node = store.graphNode(crypto.randomUUID(), typeId, Math.round(point.x), Math.round(point.y), config, name)
    store.graph.nodes.push(node)
    if (origin) {
      const other = { nodeId: node.id, pinId, side: origin.side === "in" ? "out" : "in" }
      const plan = planConnections([{ edge: edgeBetween(origin, other) }])
      if (plan.error) {
        store.graph.nodes.pop()
        store.toast(plan.error)
        return
      }
      store.graph.edges = plan.edges
    }
    store.checkpoint(before)
    store.selected = node.id
    store.selectedVariable = null
    store.selectedEdge = -1
    store.inspectorTab = "properties"
    document.body.classList.remove("library-open")
    store.saveGraph()
    callbacks.render()
  }

  function addVariableNode(variable, mode, point) {
    if (!variable) return
    const config = { variableId: variable.id }
    if (mode === "set") config.value = structuredClone(variable.defaultValue)
    addNode("data.variable." + mode, point, null, null, config)
  }

  function disconnect(edges) {
    if (!edges.length) return
    store.checkpoint()
    store.graph.edges = store.graph.edges.filter((edge) => !edges.includes(edge))
    store.selectedEdge = -1
    resetConnection()
    store.saveGraph()
    callbacks.render()
  }

  function toggleBreakpoint(nodeId) {
    const node = store.getNode(nodeId)
    if (!node) return
    const spec = registry[node.typeId]
    if (!spec || spec.entry || spec.mode === "pure") {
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

  function updateWireDrag(event) {
    if (!store.drag.moved) {
      resetConnection()
      viewport.classList.add("wiring")
      renderNodes()
    }
    store.drag.moved = true
    const point = viewportPoint(event)
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest(".port")
    const plan = target && evaluateDrop(store.drag.origin, portRef(target), store.drag.moving)
    if (plan?.error) showWireTip(plan.error, "invalid-drop")
    else if (plan) {
      showWireTip(plan.replaced ? "松开以替换 " + plan.replaced + " 条已有连线"
        : plan.changed ? "松开以" + (store.drag.moving.length ? "改接" : "连接") : "连线已存在", "can-drop")
    } else {
      showWireTip(store.drag.moving.length ? "拖到兼容引脚改接 · Esc 取消" : "拖到兼容引脚，或在画布空白处松开添加节点")
    }
    markDropTarget(target, !plan?.error)
    store.pointerWorld = target && !plan?.error
      ? locatePort(target.dataset.node, target.dataset.pin, target.dataset.side)
      : screenToWorld(...point)
    drawWires()
  }

  function finishWireDrag(event, gesture) {
    viewport.classList.remove("wiring")
    if (event.type === "pointercancel" || event.type === "lostpointercapture") {
      resetConnection()
      renderNodes()
      return
    }
    if (!gesture.moved) {
      if (gesture.alt) disconnect(gesture.edge ? [gesture.edge] : store.edgesAt(gesture.origin))
      else if (gesture.edge) {
        store.selectedEdge = store.graph.edges.indexOf(gesture.edge)
        resetConnection()
        renderNodes()
        store.toast("连线已选中 · 拖动改接 · Delete 删除")
      } else clickPort(gesture.origin)
      return
    }
    const hit = document.elementFromPoint(event.clientX, event.clientY)
    const target = hit?.closest(".port")
    const plan = target ? evaluateDrop(gesture.origin, portRef(target), gesture.moving) : null
    if (plan && !plan.error) {
      applyConnections(plan)
      return
    }
    resetConnection()
    renderNodes()
    if (plan?.error) store.toast(plan.error)
    else if (!gesture.moving.length && hit && viewport.contains(hit) && !hit.closest(".node,.wire-hit")) {
      openWireMenu(gesture.origin, ...viewportPoint(event))
    }
  }

  $("wire-menu").addEventListener("click", (event) => {
    const variableChoice = event.target.closest("[data-variable-choice]")
    if (variableChoice && store.wireMenu?.variableId) {
      const variable = store.getVariable(store.wireMenu.variableId)
      const point = store.wireMenu.point
      closeWireMenu()
      addVariableNode(variable, variableChoice.dataset.variableChoice, point)
      return
    }
    const choiceButton = event.target.closest("[data-wire-choice]")
    if (!choiceButton || !store.wireMenu) return
    const { origin, point, choices } = store.wireMenu
    const choice = choices[Number(choiceButton.dataset.wireChoice)]
    closeWireMenu()
    addNode(choice.key, point, origin, choice.pinId)
  })

  viewport.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || store.drag) return
    closeWireMenu()
    const port = event.target.closest(".port")
    const wire = event.target.closest(".wire-hit")
    if (port || wire) {
      const edge = wire ? store.graph.edges[Number(wire.dataset.edge)] : null
      const origin = port ? portRef(port) : { ...edge.to, side: "in" }
      const moving = edge ? [edge] : (event.ctrlKey || event.metaKey) ? store.edgesAt(origin) : []
      store.drag = { kind: "wire", edge, origin, moving, alt: event.altKey, x: event.clientX, y: event.clientY, pointer: event.pointerId }
      event.preventDefault()
      viewport.setPointerCapture(event.pointerId)
      return
    }
    const card = event.target.closest("[data-card]")
    if (card) {
      const node = store.getNode(card.dataset.card)
      if (store.selected !== node.id && store.inspectorTab !== "progress") store.inspectorTab = "properties"
      store.selected = node.id
      store.selectedVariable = null
      store.selectedEdge = -1
      if (event.target.closest(".node-head")) {
        store.drag = { kind: "node", node, before: JSON.stringify(store.graph), x: event.clientX, y: event.clientY, baseX: node.x, baseY: node.y }
      }
      callbacks.render()
    } else {
      store.drag = { kind: "pan", x: event.clientX, y: event.clientY, baseX: store.view.x, baseY: store.view.y }
      viewport.classList.add("panning")
    }
    if (store.drag) viewport.setPointerCapture(event.pointerId)
  })

  viewport.addEventListener("pointermove", (event) => {
    if (store.drag?.kind === "wire") {
      if (store.drag.pointer === event.pointerId && !store.drag.alt && (store.drag.moved || Math.hypot(event.clientX - store.drag.x, event.clientY - store.drag.y) >= 4)) {
        updateWireDrag(event)
      }
      return
    }
    if (store.pendingPort) {
      store.pointerWorld = screenToWorld(...viewportPoint(event))
      drawWires()
    }
    if (!store.drag) return
    const dx = event.clientX - store.drag.x
    const dy = event.clientY - store.drag.y
    if (!store.drag.moved && Math.hypot(dx, dy) < 3) return
    store.drag.moved = true
    if (store.drag.kind === "pan") {
      store.view.x = store.drag.baseX + dx
      store.view.y = store.drag.baseY + dy
      setView()
      return
    }
    store.drag.node.x = Math.round(store.drag.baseX + dx / store.view.scale)
    store.drag.node.y = Math.round(store.drag.baseY + dy / store.view.scale)
    const el = $("node-" + store.drag.node.id)
    el.style.left = store.drag.node.x + "px"
    el.style.top = store.drag.node.y + "px"
    drawWires()
  })

  function endDrag(event) {
    if (!store.drag) return
    if (store.drag.kind === "wire") {
      if (event.pointerId !== store.drag.pointer) return
      const gesture = store.drag
      store.drag = null
      finishWireDrag(event, gesture)
      return
    }
    if (store.drag.kind === "node" && store.drag.moved) {
      store.checkpoint(store.drag.before)
      store.saveGraph()
    } else if (store.drag.kind === "pan" && !store.drag.moved) {
      store.selectedEdge = -1
      resetConnection()
      renderNodes()
    }
    store.drag = null
    viewport.classList.remove("panning")
  }

  viewport.addEventListener("pointerup", endDrag)
  viewport.addEventListener("pointercancel", endDrag)
  viewport.addEventListener("lostpointercapture", endDrag)
  viewport.addEventListener("click", (event) => {
    const port = event.target.closest(".port")
    if (port && event.detail === 0) clickPort(portRef(port))
  })
  viewport.addEventListener("wheel", (event) => {
    event.preventDefault()
    zoomAt(store.view.scale * Math.exp(-event.deltaY * .0016), ...viewportPoint(event))
  }, { passive: false })

  const zoomCenter = (factor) => zoomAt(store.view.scale * factor, viewport.clientWidth / 2, viewport.clientHeight / 2)
  $("zoom-in").onclick = () => zoomCenter(1.2)
  $("zoom-out").onclick = () => zoomCenter(1 / 1.2)
  $("fit").onclick = $("zoom-label").onclick = fit

  let previousWidth = window.innerWidth
  let resizeTimer
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => {
      if (previousWidth !== window.innerWidth) {
        if ((previousWidth < 580) !== (window.innerWidth < 580)) {
          store.adaptExampleLayout(store.graph)
          renderNodes()
        }
        fit()
      }
      previousWidth = window.innerWidth
    }, 120)
  })

  return {
    viewport,
    curve,
    setView,
    screenToWorld,
    viewportPoint,
    zoomAt,
    fit,
    centerPoint,
    renderNodes,
    drawWires,
    refreshNodeProgress,
    resetConnection,
    closeWireMenu,
    openVariableMenu,
    addNode,
    addVariableNode,
    planConnections,
    evaluateDrop,
    applyConnections,
    disconnect,
    toggleBreakpoint,
  }
}
