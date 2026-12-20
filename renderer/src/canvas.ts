import { $, deleteShortcutLabel } from "./icons"
import { createNodeContent, type NodeContentCallbacks } from "./node-content"
import { createCanvasRenderer, type CanvasRendererCallbacks } from "./canvas-render"
import { createCanvasActions, type CanvasActionsCallbacks, type CanvasPointerState } from "./canvas-actions"
import type { CanvasDragState, NodeInstance, PortSide, StudioStore } from "./types"

export interface CanvasCallbacks extends NodeContentCallbacks, CanvasRendererCallbacks, CanvasActionsCallbacks {
  onOpenSubgraph: (node: NodeInstance) => void
}

export function createCanvas(store: StudioStore, callbacks: CanvasCallbacks) {
  const viewport = $("viewport")
  const nodeContent = createNodeContent(store, $("nodes"), callbacks)
  const { registry } = store
  const renderer = createCanvasRenderer(store, viewport, nodeContent, callbacks)
  const pointerState: CanvasPointerState = { lastPointerWorld: null, pointerInsideViewport: false }
  const actions = createCanvasActions(store, renderer, pointerState, callbacks)

  const {
    snapCoord,
    setView,
    screenToWorld,
    worldToScreen,
    viewportPoint,
    zoomAt,
    centerPoint,
    measureNodeSizes,
    locatePort,
    curve,
    renderBreadcrumb,
    renderComments,
    drawWires,
    renderNodes,
    syncSelectionVisuals,
    syncHoverVisuals,
    refreshNodeProgress,
    focusNode,
    fit,
  } = renderer

  const {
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
  } = actions

  type WireDrag = Extract<CanvasDragState, { kind: "wire" }>
  type NodesDrag = Extract<CanvasDragState, { kind: "nodes" }>
  type MarqueeDrag = Extract<CanvasDragState, { kind: "marquee" }>

  function paintWireDrop(gesture: WireDrag): void {
    const { dropPlan: plan, hoverPort: target, lastVx, lastVy } = gesture
    if (plan?.error) showWireTip(plan.error, "invalid-drop")
    else if (plan) {
      showWireTip(plan.replaced ? "松开以替换 " + plan.replaced + " 条已有连线"
        : plan.changed ? "松开以" + (gesture.moving.length ? "改接" : "连接") : "连线已存在", "can-drop")
    } else {
      showWireTip(gesture.moving.length ? "拖到兼容引脚改接 · Esc 取消" : "拖到兼容引脚，或在画布空白处松开添加节点")
    }
    markDropTarget(plan && target ? target : null, !plan?.error)
    store.pointerWorld = (plan && !plan.error && target
      ? locatePort(target.dataset.node ?? "", target.dataset.pin ?? "", target.dataset.side === "out" ? "out" : "in")
      : null) ?? screenToWorld(lastVx, lastVy)
    drawWires()
  }

  function updateWireDrag(event: PointerEvent): void {
    const gesture = store.drag
    if (!gesture || gesture.kind !== "wire") return
    if (!gesture.moved) {
      resetConnection()
      viewport.classList.add("wiring")
      renderNodes()
    }
    gesture.moved = true
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>(".port") ?? null
    if (target !== gesture.hoverPort) {
      gesture.hoverPort = target
      gesture.dropPlan = null
      if (target) {
        const edit = store.captureGraphEdit()
        void evaluateDrop(gesture.origin, portRef(target), gesture.moving, edit).then((plan) => {
          if (gesture === store.drag && gesture.hoverPort === target && edit.isCurrent()) {
            gesture.dropPlan = plan
            paintWireDrop(gesture)
          }
        })
      }
    }
    paintWireDrop(gesture)
  }

  async function finishWireDrag(event: PointerEvent, gesture: WireDrag): Promise<void> {
    viewport.classList.remove("wiring")
    if (event.type === "pointercancel" || event.type === "lostpointercapture") {
      resetConnection()
      renderNodes()
      return
    }
    if (!gesture.moved) {
      if (gesture.alt) disconnect(gesture.edge ? [gesture.edge] : store.edgesAt(gesture.origin))
      else if (gesture.edge && store.graph) {
        store.selectedEdge = store.graph.edges.indexOf(gesture.edge)
        resetConnection()
        renderNodes()
        store.toast("连线已选中 · 拖动改接 · " + deleteShortcutLabel + " 删除")
      } else void clickPort(gesture.origin)
      return
    }
    const hit = document.elementFromPoint(event.clientX, event.clientY)
    const target = hit?.closest<HTMLElement>(".port")
    const edit = store.captureGraphEdit()
    const plan = target ? await evaluateDrop(gesture.origin, portRef(target), gesture.moving, edit) : null
    if (!edit.isCurrent() || store.drag) return
    if (plan && !plan.error) {
      applyConnections(plan)
      return
    }
    resetConnection()
    renderNodes()
    if (plan?.error) store.toast(plan.error)
    else if (!gesture.moving.length && hit && viewport.contains(hit) && !hit.closest(".node,.wire-hit")) {
      const [vx, vy] = viewportPoint(event)
      void openWireMenu(gesture.origin, vx, vy)
    }
  }

  viewport.addEventListener("contextmenu", (event) => {
    if (!(event.target as HTMLElement | null)?.closest("input[data-node-config], textarea[data-node-config]")) event.preventDefault()
  })
  viewport.addEventListener("dblclick", (event) => {
    const target = event.target as HTMLElement | null
    const head = target?.closest(".node-head")
    if (head) {
      const card = head.closest<HTMLElement>("[data-card]")
      const node = card && store.getNode(card.dataset.card)
      if (!node || target?.closest("[data-view-subgraph]")) return
      if (store.specOf(node).subgraphRole === "call" && !event.altKey) {
        callbacks.onOpenSubgraph(node)
        return
      }
      if (!store.locked) startInlineRename(node.id)
      return
    }
    if (store.locked) return
    const pinLabel = target?.closest<HTMLElement>(".pin-label")
    if (pinLabel?.dataset.pinLabelNode && pinLabel.dataset.pinLabelPin) {
      const side: PortSide = pinLabel.dataset.pinLabelSide === "out" ? "out" : "in"
      startPinRename(pinLabel.dataset.pinLabelNode, side, pinLabel.dataset.pinLabelPin)
      return
    }
    const cHead = target?.closest<HTMLElement>("[data-comment-drag]")
    if (cHead?.dataset.commentDrag) startCommentRename(cHead.dataset.commentDrag)
  })

  let spacePan = false
  let edgePanFrame = 0

  function setSpacePan(active: boolean): void {
    if (spacePan === active) return
    spacePan = active
    viewport.classList.toggle("space-pan", active)
  }

  function stopEdgePan(): void {
    if (!edgePanFrame) return
    cancelAnimationFrame(edgePanFrame)
    edgePanFrame = 0
  }

  function applyNodeDragPositions(drag: NodesDrag): void {
    const curWorld = screenToWorld(drag.lastVx, drag.lastVy)
    const wdx = curWorld.x - drag.startWorld.x
    const wdy = curWorld.y - drag.startWorld.y
    for (const item of drag.targets) {
      item.node.x = snapCoord(item.baseX + wdx)
      item.node.y = snapCoord(item.baseY + wdy)
      const el = $("node-" + item.node.id)
      if (el) { el.style.left = item.node.x + "px"; el.style.top = item.node.y + "px" }
    }
    drawWires()
  }

  function updateMarquee(drag: MarqueeDrag): void {
    if (!store.graph) return
    const anchorScreen = worldToScreen(drag.anchorWorld.x, drag.anchorWorld.y)
    const rawLeft = Math.min(anchorScreen.x, drag.lastVx)
    const rawTop = Math.min(anchorScreen.y, drag.lastVy)
    const rawRight = Math.max(anchorScreen.x, drag.lastVx)
    const rawBottom = Math.max(anchorScreen.y, drag.lastVy)
    const left = Math.max(0, Math.min(viewport.clientWidth, rawLeft))
    const top = Math.max(0, Math.min(viewport.clientHeight, rawTop))
    const right = Math.max(0, Math.min(viewport.clientWidth, rawRight))
    const bottom = Math.max(0, Math.min(viewport.clientHeight, rawBottom))
    const box = $("marquee")
    box.style.left = left + "px"
    box.style.top = top + "px"
    box.style.width = Math.max(0, right - left) + "px"
    box.style.height = Math.max(0, bottom - top) + "px"
    box.dataset.mode = drag.mode
    box.hidden = false

    const tl = screenToWorld(rawLeft, rawTop)
    const br = screenToWorld(rawRight, rawBottom)
    const hitIds = store.graph.nodes.filter((n) => {
      if (!drag.sizes.has(n.id)) return false
      const w = drag.sizes.get(n.id)?.width ?? registry[n.typeId]?.width ?? 180
      const h = drag.sizes.get(n.id)?.height ?? 130
      return n.x + w >= tl.x && n.x <= br.x && n.y + h >= tl.y && n.y <= br.y
    }).map((n) => n.id)

    let nextIds: string[]
    if (drag.mode === "add") {
      nextIds = [...new Set([...drag.baseSelection, ...hitIds])]
    } else if (drag.mode === "toggle") {
      const next = new Set(drag.baseSelection)
      for (const id of hitIds) {
        if (next.has(id)) next.delete(id)
        else next.add(id)
      }
      nextIds = [...next]
    } else {
      nextIds = hitIds
    }

    const changed = nextIds.length !== store.selectedNodes.size || nextIds.some((id) => !store.selectedNodes.has(id))
    if (changed) {
      store.setSelection(nextIds)
      store.selectedVariable = null
      store.selectedEdge = -1
      syncSelectionVisuals()
    }
  }

  function edgePanVelocity(pos: number, size: number): number {
    const margin = 38
    const maxSpeed = 14
    if (pos < margin) return Math.min(maxSpeed, Math.ceil(((margin - pos) / margin) * maxSpeed))
    if (pos > size - margin) return -Math.min(maxSpeed, Math.ceil(((pos - (size - margin)) / margin) * maxSpeed))
    return 0
  }

  function ensureEdgePan(): void {
    if (edgePanFrame) return
    const tick = () => {
      edgePanFrame = 0
      const drag = store.drag
      if (!drag || !drag.moved || (drag.kind !== "marquee" && drag.kind !== "nodes" && drag.kind !== "wire")) return
      const sx = edgePanVelocity(drag.lastVx, viewport.clientWidth)
      const sy = edgePanVelocity(drag.lastVy, viewport.clientHeight)
      if (!sx && !sy) return
      store.view.x += sx
      store.view.y += sy
      setView()
      if (drag.kind === "marquee") updateMarquee(drag)
      else if (drag.kind === "nodes") applyNodeDragPositions(drag)
      else if (drag.kind === "wire") {
        store.pointerWorld = screenToWorld(drag.lastVx, drag.lastVy)
        drawWires()
      }
      edgePanFrame = requestAnimationFrame(tick)
    }
    edgePanFrame = requestAnimationFrame(tick)
  }

  function cancelActiveMarquee(): boolean {
    if (store.drag?.kind !== "marquee") return false
    const current = store.drag
    stopEdgePan()
    store.drag = null
    $("marquee").hidden = true
    if (viewport.hasPointerCapture(current.pointer)) {
      try { viewport.releasePointerCapture(current.pointer) } catch {}
    }
    store.setSelection([...current.baseSelection])
    syncSelectionVisuals()
    callbacks.onSelectChange ? callbacks.onSelectChange() : callbacks.render()
    return true
  }

  window.addEventListener("keydown", (event) => {
    if (event.code !== "Space" || event.ctrlKey || event.metaKey || event.altKey) return
    const target = event.target as HTMLElement | null
    if (target?.closest?.("dialog[open]") || target?.matches?.("input,textarea,select,[contenteditable],button")) return
    event.preventDefault()
    setSpacePan(true)
  })
  window.addEventListener("keyup", (event) => {
    if (event.code === "Space") setSpacePan(false)
  })
  window.addEventListener("blur", () => {
    setSpacePan(false)
    stopEdgePan()
  })

  viewport.addEventListener("pointerleave", () => {
    pointerState.pointerInsideViewport = false
    if (store.hoveredNodeId) {
      store.hoveredNodeId = null
      syncHoverVisuals()
    }
  })

  viewport.addEventListener("pointerover", (event) => {
    if ((!store.auditMode && !store.autoHideWires) || store.drag) return
    const card = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-card]")
    const nextHover = card?.dataset.card ?? null
    if (nextHover !== store.hoveredNodeId) {
      store.hoveredNodeId = nextHover
      syncHoverVisuals()
    }
  })

  viewport.addEventListener("pointerdown", (event) => {
    if (store.drag || !store.graph) return
    const target = event.target as HTMLElement | null
    if (!target) return
    if (event.button === 0 && target.closest("[data-view-subgraph], [data-toggle-pins], [data-inlined-node], [data-bundle-pair]")) return
    if (target.closest(".node-title-input, .pin-label-input") || (event.button === 2 && target.closest("input[data-node-config], textarea[data-node-config]"))) return
    closeWireMenu()
    closeContextMenu()
    const [vx, vy] = viewportPoint(event)
    pointerState.lastPointerWorld = screenToWorld(vx, vy)
    pointerState.pointerInsideViewport = true

    const delComment = target.closest<HTMLElement>("[data-del-comment]")
    if (!store.locked && delComment && event.button === 0) {
      store.checkpoint()
      store.graph.comments = (store.graph.comments ?? []).filter((c) => c.id !== delComment.dataset.delComment)
      store.saveGraph()
      renderComments()
      return
    }

    if (event.button === 2) {
      const rightClickCardId = target.closest<HTMLElement>("[data-card]")?.dataset.card ?? null
      store.drag = { kind: "pan", rightClick: true, rightClickCardId, x: event.clientX, y: event.clientY, baseX: store.view.x, baseY: store.view.y, pointer: event.pointerId }
      viewport.setPointerCapture(event.pointerId)
      return
    }
    if (event.button === 1 || (event.button === 0 && spacePan)) {
      store.drag = { kind: "pan", x: event.clientX, y: event.clientY, baseX: store.view.x, baseY: store.view.y, pointer: event.pointerId }
      viewport.classList.add("panning")
      viewport.setPointerCapture(event.pointerId)
      return
    }
    if (event.button !== 0) return

    if (store.locked) {
      const card = target.closest<HTMLElement>("[data-card]")
      if (card) {
        const alreadySelected = store.selected === card.dataset.card && store.selectedNodes.size === 1
          && !store.selectedVariable && !store.selectedSubgraph && store.selectedEdge === -1
        if (!alreadySelected) {
          store.setSelection([card.dataset.card])
          store.selectedVariable = store.selectedSubgraph = null
          store.selectedEdge = -1
          syncSelectionVisuals()
          callbacks.onSelectChange?.()
        }
      }
      return
    }
    const resizeHandle = target.closest<HTMLElement>("[data-comment-resize]")
    if (resizeHandle) {
      const comment = (store.graph.comments ?? []).find((c) => c.id === resizeHandle.dataset.commentResize)
      if (!comment) return
      store.drag = { kind: "comment-resize", comment, before: store.snapshotDoc(), x: event.clientX, y: event.clientY, baseW: comment.width, baseH: comment.height, pointer: event.pointerId }
      viewport.setPointerCapture(event.pointerId)
      return
    }

    const commentHead = target.closest<HTMLElement>("[data-comment-drag]")
    if (commentHead) {
      if (event.detail >= 2) return
      const comment = (store.graph.comments ?? []).find((c) => c.id === commentHead.dataset.commentDrag)
      if (!comment) return
      const insideNodes = store.graph.nodes
        .filter((n) => n.x >= comment.x - 10 && n.x <= comment.x + comment.width && n.y >= comment.y - 10 && n.y <= comment.y + comment.height)
        .map((n) => ({ node: n, baseX: n.x, baseY: n.y }))
      store.drag = { kind: "comment-move", comment, insideNodes, before: store.snapshotDoc(), x: event.clientX, y: event.clientY, baseX: comment.x, baseY: comment.y, pointer: event.pointerId }
      return
    }

    const port = target.closest<HTMLElement>(".port")
    const wire = target.closest<HTMLElement>(".wire-hit")
    if (port || wire) {
      const edge = wire ? (store.graph.edges[Number(wire.dataset.edge)] ?? null) : null
      if (!port && !edge) return
      const origin = port ? portRef(port) : { ...edge!.to, side: "in" as const }
      const moving = edge ? [edge] : (event.ctrlKey || event.metaKey) ? store.edgesAt(origin) : []
      store.drag = { kind: "wire", edge, origin, moving, alt: event.altKey, lastVx: vx, lastVy: vy, x: event.clientX, y: event.clientY, pointer: event.pointerId }
      event.preventDefault()
      viewport.setPointerCapture(event.pointerId)
      return
    }

    const card = target.closest<HTMLElement>("[data-card]")
    if (card) {
      const node = store.getNode(card.dataset.card)
      if (!node) return
      let collapseToNodeId: string | null = null
      if (event.ctrlKey || event.metaKey) {
        const next = new Set(store.selectedNodes)
        if (next.has(node.id)) next.delete(node.id)
        else next.add(node.id)
        store.setSelection([...next])
      } else if (event.shiftKey) {
        const next = new Set(store.selectedNodes)
        next.add(node.id)
        store.setSelection([...next])
      } else if (!store.selectedNodes.has(node.id)) {
        if (store.selected !== node.id && store.inspectorTab !== "progress") store.inspectorTab = "properties"
        store.setSelection([node.id])
      } else {
        store.selected = node.id
        if (store.selectedNodes.size > 1) collapseToNodeId = node.id
      }
      store.selectedVariable = null
      store.selectedSubgraph = null
      store.selectedEdge = -1
      const canDragNode = event.detail < 2 && !target.closest("input,textarea,select,button,.port,[data-node-config],[data-view-subgraph],.plugin-view")
      if (canDragNode && store.selectedNodes.has(node.id)) {
        const targets = [...store.selectedNodes]
          .map((id) => store.getNode(id))
          .filter((n): n is NodeInstance => Boolean(n))
          .map((n) => ({ node: n, baseX: n.x, baseY: n.y }))
        store.drag = {
          kind: "nodes",
          targets,
          collapseToNodeId,
          startWorld: screenToWorld(vx, vy),
          lastVx: vx,
          lastVy: vy,
          before: store.snapshotDoc(),
          x: event.clientX,
          y: event.clientY,
          pointer: event.pointerId,
        }
      }
      syncSelectionVisuals()
      callbacks.onSelectChange ? callbacks.onSelectChange() : callbacks.render()
      return
    }

    if (event.pointerType === "touch") {
      store.drag = { kind: "pan", x: event.clientX, y: event.clientY, baseX: store.view.x, baseY: store.view.y, pointer: event.pointerId }
      viewport.classList.add("panning")
    } else {
      const mode = event.shiftKey ? "add" : (event.ctrlKey || event.metaKey) ? "toggle" : "replace"
      store.drag = {
        kind: "marquee",
        mode,
        baseSelection: new Set(store.selectedNodes),
        anchorWorld: screenToWorld(vx, vy),
        sizes: measureNodeSizes(),
        lastVx: vx,
        lastVy: vy,
        x: event.clientX,
        y: event.clientY,
        pointer: event.pointerId,
      }
    }
    if (store.drag) viewport.setPointerCapture(event.pointerId)
  })

  viewport.addEventListener("pointermove", (event) => {
    const [vx, vy] = viewportPoint(event)
    pointerState.lastPointerWorld = screenToWorld(vx, vy)
    pointerState.pointerInsideViewport = true

    if (store.drag?.kind === "wire") {
      store.drag.lastVx = vx
      store.drag.lastVy = vy
      if (store.drag.pointer === event.pointerId && !store.drag.alt && (store.drag.moved || Math.hypot(event.clientX - store.drag.x, event.clientY - store.drag.y) >= 4)) {
        updateWireDrag(event)
        ensureEdgePan()
      }
      return
    }
    if (store.pendingPort) {
      store.pointerWorld = pointerState.lastPointerWorld
      drawWires()
    }
    if (!store.drag) return
    const dx = event.clientX - store.drag.x
    const dy = event.clientY - store.drag.y
    const moveThreshold = store.drag.kind === "pan" && store.drag.rightClick ? 6 : 4
    if (!store.drag.moved && Math.hypot(dx, dy) < moveThreshold) return
    if (!store.drag.moved && (store.drag.kind === "nodes" || store.drag.kind === "comment-move")) {
      try { viewport.setPointerCapture(event.pointerId) } catch {}
    }
    store.drag.moved = true

    if (store.drag.kind === "pan") {
      viewport.classList.add("panning")
      store.view.x = store.drag.baseX + dx
      store.view.y = store.drag.baseY + dy
      setView()
      return
    }
    if (store.drag.kind === "marquee") {
      store.drag.lastVx = vx
      store.drag.lastVy = vy
      updateMarquee(store.drag)
      ensureEdgePan()
      return
    }
    if (store.drag.kind === "comment-move") {
      const wdx = snapCoord(dx / store.view.scale)
      const wdy = snapCoord(dy / store.view.scale)
      store.drag.comment.x = store.drag.baseX + wdx
      store.drag.comment.y = store.drag.baseY + wdy
      const cel = $("comment-" + store.drag.comment.id)
      if (cel) { cel.style.left = store.drag.comment.x + "px"; cel.style.top = store.drag.comment.y + "px" }
      for (const item of store.drag.insideNodes) {
        item.node.x = item.baseX + wdx
        item.node.y = item.baseY + wdy
        const nel = $("node-" + item.node.id)
        if (nel) { nel.style.left = item.node.x + "px"; nel.style.top = item.node.y + "px" }
      }
      drawWires()
      return
    }
    if (store.drag.kind === "comment-resize") {
      store.drag.comment.width = Math.max(180, snapCoord(store.drag.baseW + dx / store.view.scale))
      store.drag.comment.height = Math.max(110, snapCoord(store.drag.baseH + dy / store.view.scale))
      const cel = $("comment-" + store.drag.comment.id)
      if (cel) { cel.style.width = store.drag.comment.width + "px"; cel.style.height = store.drag.comment.height + "px" }
      return
    }
    if (store.drag.kind === "nodes") {
      store.drag.lastVx = vx
      store.drag.lastVy = vy
      applyNodeDragPositions(store.drag)
      ensureEdgePan()
    }
  })

  function endDrag(event: PointerEvent): void {
    if (!store.drag) return
    const current = store.drag
    stopEdgePan()
    if (current.kind === "wire") {
      if (event.pointerId !== current.pointer) return
      store.drag = null
      void finishWireDrag(event, current)
      return
    }
    store.drag = null
    viewport.classList.remove("panning")
    if (current.kind === "marquee") {
      if (current.moved) {
        updateMarquee(current)
        $("marquee").hidden = true
        callbacks.onSelectChange ? callbacks.onSelectChange() : callbacks.render()
      } else {
        $("marquee").hidden = true
        if (current.mode === "replace") {
          store.selectedEdge = -1
          store.setSelection([])
          resetConnection()
          callbacks.render()
        }
      }
      return
    }
    if (current.kind === "nodes" && !current.moved && current.collapseToNodeId) {
      store.setSelection([current.collapseToNodeId])
      store.selectedVariable = null
      store.selectedEdge = -1
      syncSelectionVisuals()
      callbacks.onSelectChange ? callbacks.onSelectChange() : callbacks.render()
      return
    }
    if ((current.kind === "nodes" || current.kind === "comment-move" || current.kind === "comment-resize") && current.moved) {
      store.checkpoint(current.before)
      store.saveGraph()
    } else if (current.kind === "pan" && !current.moved) {
      if (current.rightClick && store.locked) return
      if (current.rightClick) {
        if (current.rightClickCardId && !store.selectedNodes.has(current.rightClickCardId)) {
          store.setSelection([current.rightClickCardId])
          store.selectedVariable = null
          store.selectedEdge = -1
          syncSelectionVisuals()
          callbacks.onSelectChange ? callbacks.onSelectChange() : callbacks.render()
        }
        const [vx, vy] = viewportPoint(event)
        openContextMenu(vx, vy, current.rightClickCardId ?? null)
      } else {
        store.selectedEdge = -1
        store.setSelection([])
        resetConnection()
        callbacks.render()
      }
    }
  }

  viewport.addEventListener("pointerup", endDrag)
  viewport.addEventListener("pointercancel", endDrag)
  viewport.addEventListener("lostpointercapture", endDrag)
  window.addEventListener("pointerup", endDrag)
  viewport.addEventListener("click", (event) => {
    const target = event.target as HTMLElement | null
    const bundleBadge = target?.closest<HTMLElement>("[data-bundle-pair]")
    if (bundleBadge?.dataset.bundlePair) {
      const pairKey = bundleBadge.dataset.bundlePair
      if (store.expandedBundles.has(pairKey)) store.expandedBundles.delete(pairKey)
      else store.expandedBundles.add(pairKey)
      drawWires()
      return
    }
    const togglePins = target?.closest<HTMLElement>("[data-toggle-pins]")
    if (togglePins?.dataset.togglePins) {
      const nodeId = togglePins.dataset.togglePins
      if (store.expandedPinNodes.has(nodeId)) store.expandedPinNodes.delete(nodeId)
      else store.expandedPinNodes.add(nodeId)
      renderNodes()
      return
    }
    const inlinedChip = target?.closest<HTMLElement>("[data-inlined-node]")
    if (inlinedChip?.dataset.inlinedNode) {
      const srcId = inlinedChip.dataset.inlinedNode
      if (store.getNode(srcId)) {
        store.setSelection([srcId])
        store.selectedVariable = null
        store.selectedSubgraph = null
        store.selectedEdge = -1
        store.inspectorTab = "properties"
        syncSelectionVisuals()
        callbacks.onSelectChange ? callbacks.onSelectChange() : callbacks.render()
      }
      return
    }
    const viewButton = target?.closest<HTMLElement>("[data-view-subgraph]")
    if (viewButton) {
      const node = store.getNode(viewButton.closest<HTMLElement>("[data-card]")?.dataset.card)
      if (node && event.detail <= 1) callbacks.onOpenSubgraph(node)
      return
    }
    const port = target?.closest<HTMLElement>(".port")
    if (port && event.detail === 0) void clickPort(portRef(port))
  })
  viewport.addEventListener("wheel", (event) => {
    if ((event.target as HTMLElement | null)?.closest("textarea[data-node-config], .plugin-view")) return
    event.preventDefault()
    const [vx, vy] = viewportPoint(event)
    zoomAt(store.view.scale * Math.exp(-event.deltaY * .0016), vx, vy)
  }, { passive: false })

  const zoomCenter = (factor: number) => zoomAt(store.view.scale * factor, viewport.clientWidth / 2, viewport.clientHeight / 2)
  $("zoom-in").onclick = () => zoomCenter(1.2)
  $("zoom-out").onclick = () => zoomCenter(1 / 1.2)
  $("fit").onclick = $("zoom-label").onclick = fit

  let previousWidth = window.innerWidth
  let resizeTimer: ReturnType<typeof setTimeout> | undefined
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => {
      if (previousWidth !== window.innerWidth) {
        if (store.activeView === "editor" && store.graph) fit()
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
    focusNode,
    centerPoint,
    renderNodes,
    refreshGraphFields: renderer.refreshGraphFields,
    drawWires,
    refreshNodeProgress,
    clearMediaCache: nodeContent.clearMediaCache,
    resetConnection,
    closeWireMenu,
    closeContextMenu,
    openVariableMenu,
    addNode,
    addVariableNode,
    addSubgraphCall,
    collapseSelection,
    renderBreadcrumb,
    evaluateDrop,
    applyConnections,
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
    cancelActiveMarquee,
  }
}

export type CanvasApi = ReturnType<typeof createCanvas>
