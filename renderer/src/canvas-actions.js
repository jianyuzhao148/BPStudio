"use strict"
import { $, tile, escapeHtml, deleteShortcutLabel } from "./icons.js"
import { collapseNodesToSubgraph, wouldCreateCycle } from "./subgraphs.js"

export function createCanvasActions(store, renderer, pointerState, callbacks) {
  const { registry, portsSdk } = store
  const { viewport, snapCoord, screenToWorld, centerPoint, measureNodeSizes, pinElement, renderNodes, renderComments, syncSelectionVisuals, fit } = renderer

  function markDropTarget(port, valid) {
    if (store.dropTarget) store.dropTarget.classList.remove("can-drop", "invalid-drop")
    store.dropTarget = port
    if (port) port.classList.add(valid ? "can-drop" : "invalid-drop")
  }

  function closeWireMenu() {
    store.wireMenu = null
    $("wire-menu").hidden = true
  }

  function closeContextMenu() {
    const menu = $("context-menu")
    if (menu) menu.hidden = true
  }

  function resetConnection() {
    store.pendingPort = null
    store.pointerWorld = null
    $("wire-tip").hidden = true
    closeWireMenu()
    closeContextMenu()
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
  }

  function renderWireList(query = "") {
    const list = $("wire-menu")?.querySelector(".wire-menu-list")
    const choices = store.wireMenu?.choices
    if (!list || !choices) return
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    const items = []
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

  function openWireMenu(origin, x, y) {
    const opposite = origin.side === "in" ? "outputs" : "inputs"
    const { type } = store.getPort(origin)
    const categoryByKey = new Map()
    for (const [cat, keys] of store.categories) {
      for (const key of keys) categoryByKey.set(key, cat)
    }
    const choices = Object.entries(registry)
      .filter(([, spec]) => !spec.variableAccess && !spec.hidden && !(store.activeSubgraph && spec.entry))
      .flatMap(([key, def]) => {
        const aliases = [def.script?.alias, ...(def.script?.aliases ?? [])].filter(Boolean).join(" ")
        const cat = categoryByKey.get(key) ?? ""
        return def[opposite]
          .filter((port) => origin.side === "out"
            ? portsSdk.typesCompatible(type, port.type)
            : portsSdk.typesCompatible(port.type, type))
          .map((port) => ({
            key,
            pinId: port.id,
            label: port.label,
            searchText: [def.label, key, cat, aliases, port.label, port.id].join(" ").toLowerCase(),
          }))
      })
    if (!choices.length) {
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

  function openVariableMenu(variable, x, y) {
    resetConnection()
    store.wireMenu = { variableId: variable.id, point: screenToWorld(x, y) }
    const menu = $("wire-menu")
    menu.innerHTML = '<div class="wire-menu-heading">' + escapeHtml(variable.name) + '</div><div class="wire-menu-list">'
      + [["get", "取值"], ["set", "赋值"]].map(([key, label]) => '<button type="button" class="catalog-item" data-variable-choice="'
        + key + '">' + tile(registry["data.variable." + key]) + '<span>' + label + '</span></button>').join("") + '</div>'
    positionCanvasMenu(menu, x, y)
    menu.querySelector("button")?.focus()
  }

  let contextWorld = { x: 0, y: 0 }
  function renderContextList(query = "") {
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

  function openContextMenu(x, y, cardId) {
    resetConnection()
    contextWorld = screenToWorld(x, y)
    const hasSelection = store.selectedNodes.size > 0 || Boolean(store.selected)
    const hasClipboard = Boolean(store.clipboard?.nodes?.length)
    const hasNodes = store.graph.nodes.length > 0
    const menu = $("context-menu")
    menu.innerHTML = '<div class="context-menu-actions">'
      + (cardId && store.selectedNodes.size === 1 && store.canRunNode(store.getNode(cardId))
        ? '<button type="button" class="button secondary small" data-ctx-op="run-node">仅运行此节点</button>' : "")
      + (cardId && store.selectedNodes.size === 1 && store.getNodeActivation(cardId)?.replaySnapshot?.continuation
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

  function addNode(typeId, point, origin, pinId, config, name) {
    if (store.locked) return
    if (store.activeSubgraph && store.registry[typeId]?.entry) {
      store.toast("子蓝图内请使用「子蓝图输入」作为入口，不可添加主蓝图入口或触发器节点")
      return
    }
    const before = store.snapshotDoc()
    const node = store.graphNode(crypto.randomUUID(), typeId, snapCoord(point.x), snapCoord(point.y), config, name)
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
    store.setSelection([node.id])
    store.selectedVariable = null
    store.selectedSubgraph = null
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

  function addSubgraphCall(sgId, point = centerPoint()) {
    const sg = store.getSubgraph(sgId)
    if (!sg) return false
    if (wouldCreateCycle(store.doc, store.activeSubgraph?.id ?? null, sg.id)) {
      store.toast("不能递归调用当前子蓝图或其祖先子蓝图")
      return false
    }
    addNode("flow.subgraph", point, null, null, { subgraphId: sg.id }, sg.name)
    return true
  }

  function selectedNodeIds() {
    return store.selectedNodes.size ? [...store.selectedNodes] : (store.selected ? [store.selected] : [])
  }

  function collapseSelection() {
    const ids = selectedNodeIds()
    if (!ids.length) {
      store.toast("请先框选或选中至少 1 个节点")
      return false
    }
    const before = store.snapshotDoc()
    try {
      const { subgraph, callNode } = collapseNodesToSubgraph(
        store.doc,
        store.graph,
        store.activeSubgraph,
        ids,
        store.registry,
        portsSdk,
      )
      store.checkpoint(before)
      store.setSelection([callNode.id])
      store.selectedVariable = null
      store.selectedSubgraph = null
      store.selectedEdge = -1
      store.inspectorTab = "properties"
      resetConnection()
      store.saveGraph()
      callbacks.render()
      store.toast("已折叠 " + ids.length + " 个节点为子蓝图「" + subgraph.name + "」（双击进入编辑）")
      return true
    } catch (error) {
      store.toast(error.message)
      return false
    }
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

  function runAutoLayout() {
    if (!store.graph.nodes.length || !window.blueprintLayout) return
    const sizes = measureNodeSizes()
    const partial = store.selectedNodes.size >= 2
    const { positions } = window.blueprintLayout.autoLayout(store.graph, registry, {
      selectedIds: partial ? store.selectedNodes : null,
      sizes,
    })
    if (!positions.size) return
    store.checkpoint()
    for (const node of store.graph.nodes) {
      const next = positions.get(node.id)
      if (next) { node.x = next.x; node.y = next.y }
    }
    store.saveGraph()
    callbacks.render()
    if (!partial) fit()
    store.toast(partial ? "已整理选中节点布局（可 Ctrl+Z 撤销）" : "已一键整理全图布局（可 Ctrl+Z 撤销）")
  }

  function addCommentBox() {
    const selectedList = [...store.selectedNodes].map(store.getNode).filter(Boolean)
    const sizes = measureNodeSizes()
    let box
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

  function selectAll() {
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

  function captureSubgraph(ids) {
    const nodes = ids.map(store.getNode).filter(Boolean)
    if (!nodes.length) return null
    const idSet = new Set(nodes.map((n) => n.id))
    const edges = store.graph.edges.filter((e) => idSet.has(e.from.nodeId) && idSet.has(e.to.nodeId))
    return { nodes: structuredClone(nodes), edges: structuredClone(edges) }
  }

  function insertCopiedSubgraph(srcNodes, srcEdges, dx, dy) {
    const idMap = new Map()
    const created = srcNodes.map((src) => {
      const nextId = crypto.randomUUID()
      idMap.set(src.id, nextId)
      return { ...structuredClone(src), id: nextId, x: snapCoord(src.x + dx), y: snapCoord(src.y + dy) }
    })
    const createdEdges = srcEdges.map((e) => ({
      from: { nodeId: idMap.get(e.from.nodeId), pinId: e.from.pinId },
      to: { nodeId: idMap.get(e.to.nodeId), pinId: e.to.pinId },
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

  function copySelected(options = {}) {
    const payload = captureSubgraph(selectedNodeIds())
    if (!payload) return false
    store.clipboard = { ...payload, pasteCount: 0, lastPasteAnchor: null }
    if (!options.silent) store.toast("已复制 " + payload.nodes.length + " 个节点")
    return true
  }

  function isProtectedSubgraphBoundary(node) {
    if (!store.activeSubgraph || !node) return false
    if (node.typeId === "subgraph.input") return true
    if (node.typeId === "subgraph.output") {
      const outputs = store.graph.nodes.filter((n) => n.typeId === "subgraph.output")
      return outputs.length <= 1
    }
    return false
  }

  function cutSelected() {
    const ids = selectedNodeIds().filter((id) => !isProtectedSubgraphBoundary(store.getNode(id)))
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

  function pasteClipboard(targetWorld) {
    if (!store.clipboard?.nodes?.length) return false
    const clip = store.clipboard
    const allowedNodes = clip.nodes.filter((n) => {
      if (store.activeSubgraph) return !store.registry[n.typeId]?.entry && n.typeId !== "subgraph.input" && !wouldCreateCycle(store.doc, store.activeSubgraph.id, n.config?.subgraphId)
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
    let dx
    let dy
    if (targetWorld) {
      dx = snapCoord(targetWorld.x - minX)
      dy = snapCoord(targetWorld.y - minY)
      clip.pasteCount = 1
      clip.lastPasteAnchor = { x: targetWorld.x, y: targetWorld.y }
    } else if (pointerState.pointerInsideViewport && pointerState.lastPointerWorld) {
      const lp = pointerState.lastPointerWorld
      const sameSpot = clip.lastPasteAnchor
        && Math.hypot(lp.x - clip.lastPasteAnchor.x, lp.y - clip.lastPasteAnchor.y) < 16
      const step = sameSpot ? clip.pasteCount : 0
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

  function duplicateSelected() {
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

  function deleteSelection() {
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
    const deletable = rawIds.filter((id) => !isProtectedSubgraphBoundary(store.getNode(id)))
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

  function startInlineRename(nodeId) {
    const node = store.getNode(nodeId)
    const span = $("node-" + nodeId)?.querySelector(".node-title-text > span")
    if (!node || !span || store.specOf(node).variableAccess) return
    const input = document.createElement("input")
    input.className = "node-title-input"
    input.value = store.nodeName(node)
    span.replaceWith(input)
    input.focus()
    input.select()
    let finished = false
    const finish = (commit) => {
      if (finished) return
      finished = true
      const next = input.value.trim()
      if (commit && next !== store.nodeName(node)) {
        store.checkpoint()
        const spec = store.specOf(node)
        if (spec.subgraphRole === "call") {
          const sg = store.getSubgraph(node.config?.subgraphId)
          if (sg && next) store.renameSubgraph(sg, next)
        } else if (next && next !== spec.label) {
          node.name = next
        } else {
          delete node.name
        }
        store.saveGraph()
      }
      callbacks.render()
    }
    input.addEventListener("blur", () => finish(true))
    input.addEventListener("keydown", (event) => {
      event.stopPropagation()
      if (event.key === "Enter") finish(true)
      else if (event.key === "Escape") finish(false)
    })
  }

  function startPinRename(nodeId, side, pinId) {
    const node = store.getNode(nodeId)
    const card = $("node-" + nodeId)
    if (!node || !card) return
    const span = [...card.querySelectorAll(".pin-label")].find((el) =>
      el.dataset.pinLabelSide === side && el.dataset.pinLabelPin === pinId)
    if (!span) return
    const port = store.pins(node, side).find((item) => item.id === pinId)
    if (!port) return
    const input = document.createElement("input")
    input.className = "pin-label-input"
    input.maxLength = 40
    input.value = port.label
    input.placeholder = store.defaultPinLabel(node, side, pinId) || port.label
    span.replaceWith(input)
    input.focus()
    input.select()
    let finished = false
    const finish = (commit) => {
      if (finished) return
      finished = true
      if (commit) {
        const before = store.snapshotDoc()
        if (store.renamePin(node, side, pinId, input.value)) {
          store.checkpoint(before)
          store.saveGraph()
        }
      }
      callbacks.render()
    }
    input.addEventListener("blur", () => finish(true))
    input.addEventListener("keydown", (event) => {
      event.stopPropagation()
      if (event.key === "Enter") finish(true)
      else if (event.key === "Escape") finish(false)
    })
  }

  function startCommentRename(commentId) {
    const comment = (store.graph.comments ?? []).find((c) => c.id === commentId)
    const span = $("comment-" + commentId)?.querySelector("[data-comment-title]")
    if (!comment || !span) return
    const input = document.createElement("input")
    input.className = "node-title-input"
    input.value = comment.title || ""
    span.replaceWith(input)
    input.focus()
    input.select()
    let finished = false
    const finish = (commit) => {
      if (finished) return
      finished = true
      if (commit) {
        store.checkpoint()
        comment.title = input.value.trim() || "分组注释"
        store.saveGraph()
      }
      renderComments()
    }
    input.addEventListener("blur", () => finish(true))
    input.addEventListener("keydown", (event) => {
      event.stopPropagation()
      if (event.key === "Enter") finish(true)
      else if (event.key === "Escape") finish(false)
    })
  }

  $("context-menu").addEventListener("input", (event) => {
    if (event.target.id === "ctx-search") renderContextList(event.target.value)
  })
  $("context-menu").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && event.target.id === "ctx-search") {
      event.preventDefault()
      $("context-menu").querySelector("[data-ctx-add]")?.click()
    } else if (event.key === "Escape") {
      closeContextMenu()
    }
  })
  $("context-menu").addEventListener("click", (event) => {
    const addBtn = event.target.closest("[data-ctx-add]")
    if (addBtn) {
      const key = addBtn.dataset.ctxAdd
      closeContextMenu()
      addNode(key, contextWorld)
      return
    }
    const op = event.target.closest("[data-ctx-op]")?.dataset.ctxOp
    if (!op) return
    closeContextMenu()
    if (op === "run-from") callbacks.onRunNode(store.selected, "from")
    else if (op === "run-node") callbacks.onRunNode(store.selected)
    else if (op === "toggle-pin") callbacks.onTogglePin?.(store.selected)
    else if (op === "layout") runAutoLayout()
    else if (op === "comment") addCommentBox()
    else if (op === "collapse") collapseSelection()
    else if (op === "copy") copySelected()
    else if (op === "cut") cutSelected()
    else if (op === "duplicate") duplicateSelected()
    else if (op === "paste") pasteClipboard(contextWorld)
    else if (op === "delete") deleteSelection()
    else if (op === "select-all") selectAll()
  })

  $("wire-menu").addEventListener("input", (event) => {
    if (event.target.id === "wire-search") renderWireList(event.target.value)
  })
  $("wire-menu").addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault()
      event.stopPropagation()
      closeWireMenu()
      viewport.focus()
      return
    }
    if (event.key === "Enter" && event.target.id === "wire-search") {
      event.preventDefault()
      $("wire-menu").querySelector("[data-wire-choice]")?.click()
      return
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const buttons = [...$("wire-menu").querySelectorAll("button[data-wire-choice], button[data-variable-choice]")]
      if (!buttons.length) return
      event.preventDefault()
      const currentIdx = buttons.indexOf(document.activeElement)
      if (event.target.id === "wire-search") {
        (event.key === "ArrowDown" ? buttons[0] : buttons.at(-1)).focus()
      } else if (currentIdx >= 0) {
        const nextIdx = currentIdx + (event.key === "ArrowDown" ? 1 : -1)
        const search = $("wire-search")
        if (search && (nextIdx < 0 || nextIdx >= buttons.length)) search.focus()
        else buttons[(nextIdx + buttons.length) % buttons.length].focus()
      }
    }
  })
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

  return {
    markDropTarget,
    closeWireMenu,
    closeContextMenu,
    resetConnection,
    portRef,
    planConnections,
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
