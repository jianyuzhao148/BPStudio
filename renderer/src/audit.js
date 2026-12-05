"use strict"

export const TIER_META = {
  "side-effect": { label: "副作用", short: "副作用", order: 0 },
  cost: { label: "AI / GPU", short: "AI/GPU", order: 1 },
  gate: { label: "人工/触发", short: "核查/触发", order: 2 },
  pure: { label: "纯确定性", short: "纯确定", order: 3 },
}

export function computeTransitiveDeps(edges, startNodeId) {
  const nodes = new Set()
  const edgeIndices = new Set()
  if (!startNodeId) return { nodes, edgeIndices }
  nodes.add(startNodeId)
  const upstream = new Set([startNodeId])
  const downstream = new Set([startNodeId])
  const upQueue = [startNodeId]
  const downQueue = [startNodeId]

  while (upQueue.length) {
    const cur = upQueue.shift()
    edges.forEach((edge, idx) => {
      if (edge.to.nodeId !== cur) return
      edgeIndices.add(idx)
      const prev = edge.from.nodeId
      nodes.add(prev)
      if (!upstream.has(prev)) {
        upstream.add(prev)
        upQueue.push(prev)
      }
    })
  }
  while (downQueue.length) {
    const cur = downQueue.shift()
    edges.forEach((edge, idx) => {
      if (edge.from.nodeId !== cur) return
      edgeIndices.add(idx)
      const next = edge.to.nodeId
      nodes.add(next)
      if (!downstream.has(next)) {
        downstream.add(next)
        downQueue.push(next)
      }
    })
  }
  return { nodes, edgeIndices }
}

export function resolveNodeAudit(store, node) {
  const def = store.specOf(node)
  if (!def || def.missing) {
    return { tier: "gate", label: "缺失扩展", inlineable: false, pinned: false }
  }
  const declared = def.audit
  let tier = declared?.tier
  let label = declared?.label
  let inlineable = declared?.inlineable === true

  if (declared?.byConfig?.field && declared.byConfig.map) {
    const field = declared.byConfig.field
    const val = String(node.config?.[field] ?? def.defaults?.[field] ?? "")
    const override = declared.byConfig.map[val]
    if (override) {
      if (override.tier) tier = override.tier
      if (override.label) label = override.label
      if (override.inlineable !== undefined) inlineable = Boolean(override.inlineable)
    }
  }

  if (!tier) {
    if (def.trigger) {
      tier = "gate"
      label = label || "触发器"
    } else if (def.mode === "pure") {
      tier = "pure"
      label = label || "纯计算"
    } else if (def.mode === "control") {
      tier = "pure"
      label = label || "控制流"
    } else {
      tier = "side-effect"
      label = label || "动作节点"
    }
  }

  if (!label) label = TIER_META[tier]?.label ?? "节点"
  const pinned = store.isNodePinned(node.id)
  return { tier, label, inlineable, pinned }
}

export function summarizeGraphAudit(store) {
  const counts = { "side-effect": 0, cost: 0, gate: 0, pure: 0, pinned: 0 }
  for (const node of store.graph?.nodes ?? []) {
    const info = resolveNodeAudit(store, node)
    if (Object.hasOwn(counts, info.tier)) counts[info.tier]++
    if (info.pinned) counts.pinned++
  }
  return counts
}

function summarizeInlineNodeValue(store, node) {
  const def = store.specOf(node)
  const raw = store.portsSdk.formatSummary(node, def)
  const text = String(raw ?? "").replace(/\s+/g, " ").trim()
  if (!text) return def.label
  return text.length > 34 ? text.slice(0, 34) + "…" : text
}

export function computeAuditProjection(store, bindings, { wiring = false } = {}) {
  const nodes = store.graph?.nodes ?? []
  const edges = store.graph?.edges ?? []
  const hiddenNodes = new Set()
  const inlinedByTarget = new Map()
  const inlinedEdgeIndices = new Set()
  const bundledEdgeIndices = new Set()
  const execBundleLabels = new Map() // edgeIndex -> string[]
  const execBundleEdges = new Map() // edgeIndex -> { pairKey, edgeIndices: number[] }
  const byId = new Map(nodes.map((n) => [n.id, n]))

  // 1. 白盒审阅视图：识别可内联折叠的纯字面量节点（无入边、无图片/自定义预览、仅连向单个目标节点）
  if (store.auditMode && !wiring) {
    const incomingCount = new Map()
    const outgoingEdges = new Map()
    edges.forEach((edge, idx) => {
      incomingCount.set(edge.to.nodeId, (incomingCount.get(edge.to.nodeId) ?? 0) + 1)
      const list = outgoingEdges.get(edge.from.nodeId) ?? []
      list.push({ edge, idx })
      outgoingEdges.set(edge.from.nodeId, list)
    })

    for (const node of nodes) {
      const def = store.specOf(node)
      const audit = resolveNodeAudit(store, node)
      if (!audit.inlineable || def.mode !== "pure") continue
      if (def.preview || (def.fields ?? []).some((f) => f.canvas === "image")) continue
      if (node.breakpoint || store.isNodePinned(node.id)) continue
      if ((incomingCount.get(node.id) ?? 0) > 0) continue
      const outs = outgoingEdges.get(node.id) ?? []
      if (!outs.length) continue
      const targets = new Set(outs.map((o) => o.edge.to.nodeId))
      if (targets.size !== 1) continue
      const targetId = [...targets][0]
      if (targetId === node.id || !byId.has(targetId)) continue

      hiddenNodes.add(node.id)
      const chips = inlinedByTarget.get(targetId) ?? []
      for (const { edge, idx } of outs) {
        inlinedEdgeIndices.add(idx)
        const targetPin = store.getPort(edge.to, "in", bindings)
        const srcPin = store.getPort(edge.from, "out", bindings)
        chips.push({
          sourceId: node.id,
          sourceName: store.nodeName(node),
          targetPinId: edge.to.pinId,
          targetPinLabel: targetPin?.label || edge.to.pinId,
          valuePreview: summarizeInlineNodeValue(store, node),
          wireClass: store.wireClass(srcPin?.type || targetPin?.type || "Any"),
        })
      }
      inlinedByTarget.set(targetId, chips)
    }
  }

  // 2. 自动隐藏引线（默认关闭，可在视图菜单或画布工具栏开启）：识别同向 Exec + Data 边并合并为单条主干管道（附数据胶囊）
  if (store.autoHideWires && !wiring) {
    const pairBuckets = new Map()
    edges.forEach((edge, idx) => {
      if (inlinedEdgeIndices.has(idx)) return
      const key = edge.from.nodeId + "->" + edge.to.nodeId
      const bucket = pairBuckets.get(key) ?? { pairKey: key, exec: [], data: [] }
      const port = store.getPort(edge.from, "out", bindings)
      if (port?.type === "Exec") bucket.exec.push({ edge, idx })
      else bucket.data.push({ edge, idx, port })
      pairBuckets.set(key, bucket)
    })

    for (const bucket of pairBuckets.values()) {
      if (!bucket.exec.length || !bucket.data.length) continue
      const primaryExecIdx = bucket.exec[0].idx
      const labels = []
      const bundledIndices = []
      for (const item of bucket.data) {
        if (item.idx === store.selectedEdge) continue
        bundledEdgeIndices.add(item.idx)
        bundledIndices.push(item.idx)
        const outLabel = item.port?.label || item.edge.from.pinId
        const inPort = store.getPort(item.edge.to, "in", bindings)
        const inLabel = inPort?.label || item.edge.to.pinId
        labels.push(outLabel === inLabel ? outLabel : (outLabel + "→" + inLabel))
      }
      if (labels.length) {
        execBundleLabels.set(primaryExecIdx, labels)
        execBundleEdges.set(primaryExecIdx, { pairKey: bucket.pairKey, edgeIndices: bundledIndices })
      }
    }
  }

  return {
    hiddenNodes,
    inlinedByTarget,
    inlinedEdgeIndices,
    bundledEdgeIndices,
    execBundleLabels,
    execBundleEdges,
    byId,
  }
}

export function filterAuditPins(store, node, pins, side, { wiring = false, inlinedEdgeIndices = null } = {}) {
  if (!store.auditMode || wiring || store.expandedPinNodes?.has(node.id)) {
    return { visible: pins, hiddenCount: 0 }
  }
  const def = store.specOf(node)
  if (def.missing) return { visible: pins, hiddenCount: 0 }

  const edges = store.graph?.edges ?? []
  const visible = []
  let hiddenCount = 0
  for (const port of pins) {
    let connectedCount = 0
    let nonInlinedCount = 0
    for (let i = 0; i < edges.length; i++) {
      const edge = edges[i]
      const end = side === "in" ? edge.to : edge.from
      if (end.nodeId !== node.id || end.pinId !== port.id) continue
      connectedCount++
      if (!inlinedEdgeIndices?.has(i)) nonInlinedCount++
    }
    if (side === "in" && connectedCount > 0 && nonInlinedCount === 0 && !wiring) {
      // 仅当该输入引脚的全部连线均已折叠内联时才隐藏引脚，保留多线混合场景的实线连接点
      continue
    }
    const isCoreExec = port.type === "Exec" && store.portsSdk.CORE_EXEC_PINS.has(port.id)
    const isOnlyPureOutput = def.mode === "pure" && side === "out" && pins.length <= 2
    if (nonInlinedCount > 0 || isCoreExec || isOnlyPureOutput) {
      visible.push(port)
    } else {
      hiddenCount++
    }
  }
  return { visible, hiddenCount }
}
