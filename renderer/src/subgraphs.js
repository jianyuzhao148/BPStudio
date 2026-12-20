"use strict"

function genId(prefix, makeId) {
  if (typeof makeId === "function") return makeId(prefix)
  const raw = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10)
  return prefix + "-" + raw
}

function nextSubgraphName(doc, preferred = "") {
  const existing = new Set((doc.subgraphs ?? []).map((sg) => String(sg?.name ?? "").trim().toLowerCase()))
  const clean = String(preferred ?? "").trim()
  if (clean && !existing.has(clean.toLowerCase())) return clean
  const base = clean || "子蓝图"
  let index = 1
  while (existing.has((base + " " + index).toLowerCase())) index += 1
  return base + " " + index
}

export function createEmptySubgraph(doc, preferredName = "", makeId) {
  doc.subgraphs ??= []
  const id = genId("sg", makeId)
  const name = nextSubgraphName(doc, preferredName)
  const inId = genId("sg-in", makeId)
  const outId = genId("sg-out", makeId)
  const sg = {
    id,
    name,
    inputs: [],
    outputs: [],
    variables: [],
    comments: [],
    nodes: [
      { id: inId, typeId: "subgraph.input", version: 1, x: 40, y: 120, config: {}, custom: [] },
      { id: outId, typeId: "subgraph.output", version: 1, x: 460, y: 120, config: {}, custom: [] },
    ],
    edges: [
      { from: { nodeId: inId, pinId: "done" }, to: { nodeId: outId, pinId: "in" } },
    ],
  }
  doc.subgraphs.push(sg)
  return sg
}

export const MAX_SUBGRAPH_DEPTH = 16

export function wouldCreateCycle(doc, currentSubgraphId, targetSubgraphId) {
  if (!currentSubgraphId || !targetSubgraphId) return false
  if (currentSubgraphId === targetSubgraphId) return true
  const byId = new Map((doc.subgraphs ?? []).map((sg) => [sg.id, sg]))
  const visited = new Set()
  const stack = [targetSubgraphId]
  while (stack.length) {
    const id = stack.pop()
    if (id === currentSubgraphId) return true
    if (visited.has(id)) continue
    visited.add(id)
    const sg = byId.get(id)
    for (const node of sg?.nodes ?? []) {
      if (node?.typeId === "flow.subgraph" && node.config?.subgraphId) {
        stack.push(node.config.subgraphId)
      }
    }
  }
  return false
}

export function wouldExceedSubgraphDepth(doc, currentSubgraphId, targetSubgraphId) {
  if (!targetSubgraphId) return false
  const byId = new Map((doc.subgraphs ?? []).map((sg) => [sg.id, sg]))
  const callees = (sg) => {
    const out = []
    for (const node of sg?.nodes ?? []) {
      if (node?.typeId === "flow.subgraph" && node.config?.subgraphId) {
        out.push(node.config.subgraphId)
      }
    }
    return out
  }
  const heightMemo = new Map()
  const heightOf = (id, trail) => {
    if (trail.has(id)) return MAX_SUBGRAPH_DEPTH + 1
    if (heightMemo.has(id)) return heightMemo.get(id)
    const sg = byId.get(id)
    if (!sg) return 1
    trail.add(id)
    let best = 1
    for (const childId of callees(sg)) {
      best = Math.max(best, 1 + heightOf(childId, trail))
      if (best > MAX_SUBGRAPH_DEPTH) break
    }
    trail.delete(id)
    heightMemo.set(id, best)
    return best
  }
  let ancestorDepth = 0
  if (currentSubgraphId) {
    const parents = new Map()
    for (const sg of doc.subgraphs ?? []) {
      for (const childId of callees(sg)) {
        if (!parents.has(childId)) parents.set(childId, new Set())
        parents.get(childId).add(sg.id)
      }
    }
    const upMemo = new Map()
    const upDepth = (id, trail) => {
      if (trail.has(id)) return MAX_SUBGRAPH_DEPTH + 1
      if (upMemo.has(id)) return upMemo.get(id)
      trail.add(id)
      let best = 1
      for (const p of parents.get(id) ?? []) {
        best = Math.max(best, 1 + upDepth(p, trail))
        if (best > MAX_SUBGRAPH_DEPTH) break
      }
      trail.delete(id)
      upMemo.set(id, best)
      return best
    }
    ancestorDepth = upDepth(currentSubgraphId, new Set())
  }
  return ancestorDepth + heightOf(targetSubgraphId, new Set()) > MAX_SUBGRAPH_DEPTH
}

export function countSubgraphCallers(doc, sgId) {
  let count = 0
  for (const node of doc.nodes ?? []) {
    if (node?.typeId === "flow.subgraph" && node.config?.subgraphId === sgId) count += 1
  }
  for (const sg of doc.subgraphs ?? []) {
    for (const node of sg?.nodes ?? []) {
      if (node?.typeId === "flow.subgraph" && node.config?.subgraphId === sgId) count += 1
    }
  }
  return count
}

export function removeSubgraphPin(doc, sg, side, pinId) {
  const listKey = side === "in" ? "inputs" : "outputs"
  sg[listKey] = (sg[listKey] ?? []).filter((p) => p.id !== pinId)
  const internalRole = side === "in" ? "subgraph.input" : "subgraph.output"
  const internalNodeIds = new Set((sg.nodes ?? []).filter((n) => n.typeId === internalRole).map((n) => n.id))
  sg.edges = (sg.edges ?? []).filter((edge) => {
    if (side === "in") return !(internalNodeIds.has(edge.from.nodeId) && edge.from.pinId === pinId)
    return !(internalNodeIds.has(edge.to.nodeId) && edge.to.pinId === pinId)
  })
  const pruneScope = (scope) => {
    const callIds = new Set((scope.nodes ?? [])
      .filter((n) => n.typeId === "flow.subgraph" && n.config?.subgraphId === sg.id)
      .map((n) => n.id))
    if (!callIds.size) return
    scope.edges = (scope.edges ?? []).filter((edge) => {
      if (side === "in") return !(callIds.has(edge.to.nodeId) && edge.to.pinId === pinId)
      return !(callIds.has(edge.from.nodeId) && edge.from.pinId === pinId)
    })
    if (side === "in") {
      for (const node of scope.nodes ?? []) {
        if (callIds.has(node.id) && node.config && Object.hasOwn(node.config, pinId)) {
          delete node.config[pinId]
        }
      }
    }
  }
  pruneScope(doc)
  for (const other of doc.subgraphs ?? []) pruneScope(other)
}

export function deleteSubgraph(doc, sgId) {
  const callers = countSubgraphCallers(doc, sgId)
  if (callers > 0) {
    throw new Error("仍有 " + callers + " 个调用节点引用此子蓝图，请先删除对应调用节点")
  }
  doc.subgraphs = (doc.subgraphs ?? []).filter((sg) => sg.id !== sgId)
}

function lookupSpec(specs, typeId) {
  return typeof specs?.get === "function" ? specs.get(typeId) : specs?.[typeId]
}

function snap10(v) {
  return Math.round(v / 10) * 10
}

function pickUniquePinId(usedIds, prefix) {
  let n = 1
  while (usedIds.has(prefix + "_" + n)) n += 1
  const id = prefix + "_" + n
  usedIds.add(id)
  return id
}

function pickUniqueLabel(usedLabels, candidate, fallback) {
  const base = String(candidate ?? "").trim() || fallback
  if (!usedLabels.has(base)) {
    usedLabels.add(base)
    return base
  }
  let n = 2
  while (usedLabels.has(base + " " + n)) n += 1
  const next = base + " " + n
  usedLabels.add(next)
  return next
}

export function collapseNodesToSubgraph(doc, activeGraph, selectedIds, specs, graphPorts, options = {}) {
  const selSet = new Set(selectedIds ?? [])
  const selectedNodes = (activeGraph.nodes ?? []).filter((n) => selSet.has(n.id))
  if (!selectedNodes.length) throw new Error("请先框选或选中至少 1 个节点")

  for (const node of selectedNodes) {
    const spec = lookupSpec(specs, node.typeId)
    if (!spec) throw new Error("无法折叠缺失扩展节点：" + node.typeId)
    if (spec.entry || spec.subgraphRole === "input" || spec.subgraphRole === "output") {
      throw new Error("不能将「" + spec.label + "」入口/出口节点折叠进子蓝图")
    }
    if (spec.variableAccess) {
      throw new Error("选区包含变量节点「" + spec.label + "」，请改用数据连线传入后再折叠")
    }
  }

  const resolvePort = (nodeId, pinId, side) =>
    graphPorts.nodes[nodeId]?.[side]?.find((p) => p.id === pinId)

  const internalEdges = []
  const externalEdges = []
  const incomingExec = []
  const outgoingExec = []
  const incomingData = []
  const outgoingData = []

  for (const [index, edge] of (activeGraph.edges ?? []).entries()) {
    const fromIn = selSet.has(edge.from.nodeId)
    const toIn = selSet.has(edge.to.nodeId)
    if (fromIn && toIn) {
      internalEdges.push(structuredClone(edge))
      continue
    }
    if (!fromIn && !toIn) {
      externalEdges.push(edge)
      continue
    }
    const outPort = resolvePort(edge.from.nodeId, edge.from.pinId, "out")
    const inPort = resolvePort(edge.to.nodeId, edge.to.pinId, "in")
    const isExec = outPort?.type === "Exec" || inPort?.type === "Exec"
    if (!fromIn && toIn) {
      if (isExec) incomingExec.push({ edge, outPort, inPort })
      else incomingData.push({ edge, outPort, inPort, type: graphPorts.boundaryTypes[index] })
    } else {
      if (isExec) outgoingExec.push({ edge, outPort, inPort })
      else outgoingData.push({ edge, outPort, inPort, type: graphPorts.boundaryTypes[index] })
    }
  }

  // Validate single incoming Exec entry point
  const execTargets = new Map()
  for (const item of incomingExec) {
    const key = item.edge.to.nodeId + "\0" + item.edge.to.pinId
    if (!execTargets.has(key)) execTargets.set(key, item.edge.to)
  }
  if (execTargets.size > 1) {
    throw new Error("选区存在多个外部执行入口，请只包含单入口的执行片段")
  }

  // Separate failed Exec exits (forwarded via subgraph callNode.failed / callNode.error)
  const outgoingFailedExec = outgoingExec.filter((i) => i.edge.from.pinId === "failed")
  const outgoingNormalExec = outgoingExec.filter((i) => i.edge.from.pinId !== "failed")
  const failedSourceNodes = new Set(outgoingFailedExec.map((i) => i.edge.from.nodeId))

  // Validate unified outgoing normal Exec exit
  const outgoingExecSources = new Set(outgoingNormalExec.map((i) => i.edge.from.nodeId + "\0" + i.edge.from.pinId))
  const outgoingExecTargets = new Set(outgoingNormalExec.map((i) => i.edge.to.nodeId + "\0" + i.edge.to.pinId))
  if (outgoingExecSources.size > 1 && outgoingExecTargets.size > 1) {
    throw new Error("选区存在流向不同外部节点的多个执行出口（如不同分支），请连同分支处理一起选中")
  }

  // Determine optional default name from an enclosing comment box
  let preferredName = options.name || ""
  if (!preferredName && Array.isArray(activeGraph.comments)) {
    const minX = Math.min(...selectedNodes.map((n) => n.x))
    const minY = Math.min(...selectedNodes.map((n) => n.y))
    const maxX = Math.max(...selectedNodes.map((n) => n.x))
    const maxY = Math.max(...selectedNodes.map((n) => n.y))
    const enclosing = activeGraph.comments.find((c) =>
      minX >= c.x - 16 && minY >= c.y - 16 && maxX <= c.x + c.width + 16 && maxY <= c.y + c.height + 16)
    if (enclosing?.title) preferredName = enclosing.title
  }

  const makeId = options.makeId
  doc.subgraphs ??= []
  const sgId = genId("sg", makeId)
  const sgName = nextSubgraphName(doc, preferredName)
  const sgInId = genId("sg-in", makeId)
  const sgOutId = genId("sg-out", makeId)
  const callId = genId("call", makeId)

  // Deduplicate incoming data pins by external source (from.nodeId, from.pinId)
  const usedInIds = new Set(["in", "done", "failed", "error"])
  const usedInLabels = new Set()
  const incomingBySource = new Map()
  const sgInputs = []
  const outerNewEdges = []
  const innerNewEdges = []

  for (const { edge, outPort, inPort, type } of incomingData) {
    const srcKey = edge.from.nodeId + "\0" + edge.from.pinId
    let pin = incomingBySource.get(srcKey)
    if (!pin) {
      const id = pickUniquePinId(usedInIds, "in")
      const label = pickUniqueLabel(usedInLabels, inPort?.label || outPort?.label, "输入")
      pin = { id, label, type }
      incomingBySource.set(srcKey, pin)
      sgInputs.push(pin)
      outerNewEdges.push({ from: { ...edge.from }, to: { nodeId: callId, pinId: pin.id } })
    }
    innerNewEdges.push({ from: { nodeId: sgInId, pinId: pin.id }, to: { ...edge.to } })
  }

  // Deduplicate outgoing data pins by internal source (from.nodeId, from.pinId)
  const usedOutIds = new Set(["in", "done", "failed", "error"])
  const usedOutLabels = new Set()
  const outgoingBySource = new Map()
  const sgOutputs = []

  for (const { edge, outPort, inPort, type } of outgoingData) {
    if (edge.from.pinId === "error" && failedSourceNodes.has(edge.from.nodeId)) {
      outerNewEdges.push({ from: { nodeId: callId, pinId: "error" }, to: { ...edge.to } })
      continue
    }
    const srcKey = edge.from.nodeId + "\0" + edge.from.pinId
    let pin = outgoingBySource.get(srcKey)
    if (!pin) {
      const id = pickUniquePinId(usedOutIds, "out")
      const label = pickUniqueLabel(usedOutLabels, outPort?.label || inPort?.label, "输出")
      pin = { id, label, type }
      outgoingBySource.set(srcKey, pin)
      sgOutputs.push(pin)
      innerNewEdges.push({ from: { ...edge.from }, to: { nodeId: sgOutId, pinId: pin.id } })
    }
    outerNewEdges.push({ from: { nodeId: callId, pinId: pin.id }, to: { ...edge.to } })
  }

  // Wire Exec boundaries
  const seenOuterExec = new Set()
  for (const { edge } of incomingExec) {
    const key = edge.from.nodeId + "\0" + edge.from.pinId
    if (seenOuterExec.has(key)) continue
    seenOuterExec.add(key)
    outerNewEdges.push({ from: { ...edge.from }, to: { nodeId: callId, pinId: "in" } })
  }
  const seenOuterDone = new Set()
  for (const { edge } of outgoingNormalExec) {
    const key = edge.to.nodeId + "\0" + edge.to.pinId
    if (seenOuterDone.has(key)) continue
    seenOuterDone.add(key)
    outerNewEdges.push({ from: { nodeId: callId, pinId: "done" }, to: { ...edge.to } })
  }
  const seenOuterFailed = new Set()
  for (const { edge } of outgoingFailedExec) {
    const key = edge.to.nodeId + "\0" + edge.to.pinId
    if (seenOuterFailed.has(key)) continue
    seenOuterFailed.add(key)
    outerNewEdges.push({ from: { nodeId: callId, pinId: "failed" }, to: { ...edge.to } })
  }

  const execTargetList = [...execTargets.values()]
  if (execTargetList.length === 1) {
    innerNewEdges.push({ from: { nodeId: sgInId, pinId: "done" }, to: { ...execTargetList[0] } })
  }

  const seenInnerOutExec = new Set()
  for (const { edge } of outgoingNormalExec) {
    const key = edge.from.nodeId + "\0" + edge.from.pinId
    if (seenInnerOutExec.has(key)) continue
    seenInnerOutExec.add(key)
    innerNewEdges.push({ from: { ...edge.from }, to: { nodeId: sgOutId, pinId: "in" } })
  }

  // Auto-bridge internal Exec if selection had no incoming or outgoing Exec edges
  const actionNodes = selectedNodes.filter((n) => {
    const spec = lookupSpec(specs, n.typeId)
    return spec && spec.mode !== "pure"
  })
  if (execTargetList.length === 0) {
    const hasInternalInExec = new Set(internalEdges.filter((e) => resolvePort(e.to.nodeId, e.to.pinId, "in")?.type === "Exec").map((e) => e.to.nodeId))
    const headActions = actionNodes.filter((n) => !hasInternalInExec.has(n.id) && resolvePort(n.id, "in", "in")?.type === "Exec")
    if (headActions.length === 1) {
      innerNewEdges.push({ from: { nodeId: sgInId, pinId: "done" }, to: { nodeId: headActions[0].id, pinId: "in" } })
    } else if (actionNodes.length === 0) {
      innerNewEdges.push({ from: { nodeId: sgInId, pinId: "done" }, to: { nodeId: sgOutId, pinId: "in" } })
    }
  }
  if (seenInnerOutExec.size === 0 && actionNodes.length > 0) {
    const hasInternalOutExec = new Set(internalEdges.filter((e) => resolvePort(e.from.nodeId, e.from.pinId, "out")?.type === "Exec").map((e) => e.from.nodeId))
    const tailActions = actionNodes.filter((n) => !hasInternalOutExec.has(n.id) && resolvePort(n.id, "done", "out")?.type === "Exec")
    for (const tail of tailActions) {
      innerNewEdges.push({ from: { nodeId: tail.id, pinId: "done" }, to: { nodeId: sgOutId, pinId: "in" } })
    }
    if (!tailActions.length && !innerNewEdges.some((e) => e.to.nodeId === sgOutId && e.to.pinId === "in")) {
      innerNewEdges.push({ from: { nodeId: sgInId, pinId: "done" }, to: { nodeId: sgOutId, pinId: "in" } })
    }
  }

  // Normalize node positions inside the new subgraph
  const origMinX = Math.min(...selectedNodes.map((n) => n.x))
  const origMinY = Math.min(...selectedNodes.map((n) => n.y))
  const origMaxX = Math.max(...selectedNodes.map((n) => n.x))
  const origMaxY = Math.max(...selectedNodes.map((n) => n.y))
  const shiftedNodes = selectedNodes.map((n) => ({
    ...structuredClone(n),
    x: snap10(n.x - origMinX + 280),
    y: snap10(n.y - origMinY + 60),
  }))
  const innerMaxX = Math.max(...shiftedNodes.map((n) => n.x))
  const innerMinY = Math.min(...shiftedNodes.map((n) => n.y))
  const innerMaxY = Math.max(...shiftedNodes.map((n) => n.y))
  const midY = snap10((innerMinY + innerMaxY) / 2)

  const sg = {
    id: sgId,
    name: sgName,
    inputs: sgInputs,
    outputs: sgOutputs,
    variables: [],
    comments: [],
    nodes: [
      { id: sgInId, typeId: "subgraph.input", version: 1, x: 40, y: midY, config: {}, custom: [] },
      ...shiftedNodes,
      { id: sgOutId, typeId: "subgraph.output", version: 1, x: snap10(innerMaxX + 280), y: midY, config: {}, custom: [] },
    ],
    edges: [...internalEdges, ...innerNewEdges],
  }
  doc.subgraphs.push(sg)

  const callNode = {
    id: callId,
    typeId: "flow.subgraph",
    version: 1,
    x: snap10((origMinX + origMaxX) / 2),
    y: snap10((origMinY + origMaxY) / 2),
    name: sgName,
    config: { subgraphId: sgId },
    custom: [],
  }

  activeGraph.nodes = [...activeGraph.nodes.filter((n) => !selSet.has(n.id)), callNode]
  activeGraph.edges = [...externalEdges, ...outerNewEdges]
  return { subgraph: sg, callNode }
}
