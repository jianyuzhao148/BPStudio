import { formatSummary } from "./graph-view"
import type { AuditTier, Edge, EditorPin, NodeInstance, PortSide, StudioStore } from "./types"

export const TIER_META: Record<AuditTier, { label: string; short: string; order: number }> = {
  unknown: { label: "风险未知", short: "未知", order: -1 },
  "side-effect": { label: "副作用", short: "副作用", order: 0 },
  cost: { label: "AI / GPU", short: "AI/GPU", order: 1 },
  gate: { label: "人工/触发", short: "核查/触发", order: 2 },
  pure: { label: "纯确定性", short: "纯确定", order: 3 },
}

export interface TransitiveDeps {
  nodes: Set<string>
  edgeIndices: Set<number>
}

export function computeTransitiveDeps(edges: Edge[], startNodeId: string | null | undefined): TransitiveDeps {
  const nodes = new Set<string>()
  const edgeIndices = new Set<number>()
  if (!startNodeId) return { nodes, edgeIndices }
  nodes.add(startNodeId)
  const upstream = new Set<string>([startNodeId])
  const downstream = new Set<string>([startNodeId])
  const upQueue: string[] = [startNodeId]
  const downQueue: string[] = [startNodeId]

  while (upQueue.length) {
    const cur = upQueue.shift()!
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
    const cur = downQueue.shift()!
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

export interface ResolvedNodeAudit {
  tier: AuditTier
  tiers: AuditTier[]
  label: string
  sources: string[]
  inlineable: boolean
  pinned: boolean
}

export function resolveNodeAudit(store: StudioStore, node: NodeInstance): ResolvedNodeAudit {
  const def = store.specOf(node)
  const result = store.graphAudit()?.[node.id]
  const tiers: AuditTier[] = result?.tiers ?? ["unknown"]
  const tier = tiers[0] ?? "unknown"
  const declared = def?.audit
  const field = declared?.byConfig?.field
  const rawVal = field && Object.prototype.hasOwnProperty.call(node.config ?? {}, field) && node.config[field] !== undefined
    ? node.config[field]
    : (field ? def.defaults?.[field] : undefined)
  const key = typeof rawVal === "string" || typeof rawVal === "number" || typeof rawVal === "boolean" ? String(rawVal) : ""
  const override = field ? declared?.byConfig?.map?.[key] : undefined
  const sources = (result?.sources ?? []).filter((s) => s.subgraphId != null || s.fileTarget)
    .map((s) => (s.subgraphId != null ? s.subgraphId + " / " + s.nodeId + " · " : "")
      + (s.fileTarget?.description || TIER_META[s.tier].label))
  const label = result?.sources?.some((s) => s.subgraphId != null) || tiers.length > 1 || tier === "unknown"
    ? tiers.map((t) => TIER_META[t].short).join(" · ")
    : override?.label || declared?.label || TIER_META[tier].label
  const inlineable = tier === "pure" && (override?.inlineable ?? declared?.inlineable) === true
  return { tier, tiers, label, sources, inlineable, pinned: store.isNodePinned(node.id) }
}

export function summarizeGraphAudit(store: StudioStore): Record<AuditTier | "pinned", number> {
  const counts: Record<AuditTier | "pinned", number> = { "side-effect": 0, cost: 0, gate: 0, unknown: 0, pure: 0, pinned: 0 }
  for (const node of store.graph?.nodes ?? []) {
    const info = resolveNodeAudit(store, node)
    for (const tier of info.tiers) counts[tier]++
    if (info.pinned) counts.pinned++
  }
  return counts
}

function summarizeInlineNodeValue(store: StudioStore, node: NodeInstance): string {
  const def = store.specOf(node)
  const raw = formatSummary(node, def)
  const text = String(raw ?? "").replace(/\s+/g, " ").trim()
  if (!text) return def.label
  return text.length > 34 ? text.slice(0, 34) + "…" : text
}

export interface InlinedChip {
  sourceId: string
  sourceName: string
  targetPinId: string
  targetPinLabel: string
  valuePreview: string
  wireClass: string
}

export interface AuditProjection {
  hiddenNodes: Set<string>
  inlinedByTarget: Map<string, InlinedChip[]>
  inlinedEdgeIndices: Set<number>
  bundledEdgeIndices: Set<number>
  execBundleLabels: Map<number, string[]>
  execBundleEdges: Map<number, { pairKey: string; edgeIndices: number[] }>
  byId: Map<string, NodeInstance>
}

export function computeAuditProjection(store: StudioStore, { wiring = false } = {}): AuditProjection {
  const nodes = store.graph?.nodes ?? []
  const edges = store.graph?.edges ?? []
  const hiddenNodes = new Set<string>()
  const inlinedByTarget = new Map<string, InlinedChip[]>()
  const inlinedEdgeIndices = new Set<number>()
  const bundledEdgeIndices = new Set<number>()
  const execBundleLabels = new Map<number, string[]>()
  const execBundleEdges = new Map<number, { pairKey: string; edgeIndices: number[] }>()
  const byId = new Map(nodes.map((n) => [n.id, n]))

  if (store.auditMode && !wiring) {
    const incomingCount = new Map<string, number>()
    const outgoingEdges = new Map<string, Array<{ edge: Edge; idx: number }>>()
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
        const targetPin = store.getPort(edge.to, "in")
        const srcPin = store.getPort(edge.from, "out")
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

  if (store.autoHideWires && !wiring) {
    const pairBuckets = new Map<
      string,
      {
        pairKey: string
        exec: Array<{ edge: Edge; idx: number }>
        data: Array<{ edge: Edge; idx: number; port: EditorPin | undefined }>
      }
    >()
    edges.forEach((edge, idx) => {
      if (inlinedEdgeIndices.has(idx)) return
      const key = edge.from.nodeId + "->" + edge.to.nodeId
      const bucket = pairBuckets.get(key) ?? { pairKey: key, exec: [], data: [] }
      const port = store.getPort(edge.from, "out")
      if (port?.type === "Exec") bucket.exec.push({ edge, idx })
      else bucket.data.push({ edge, idx, port })
      pairBuckets.set(key, bucket)
    })

    for (const bucket of pairBuckets.values()) {
      if (!bucket.exec.length || !bucket.data.length) continue
      const primaryExecIdx = bucket.exec[0].idx
      const labels: string[] = []
      const bundledIndices: number[] = []
      for (const item of bucket.data) {
        if (item.idx === store.selectedEdge) continue
        bundledEdgeIndices.add(item.idx)
        bundledIndices.push(item.idx)
        const outLabel = item.port?.label || item.edge.from.pinId
        const inPort = store.getPort(item.edge.to, "in")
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

export function filterAuditPins(
  store: StudioStore,
  node: NodeInstance,
  pins: EditorPin[],
  side: PortSide,
  { wiring = false, inlinedEdgeIndices = null }: { wiring?: boolean; inlinedEdgeIndices?: Set<number> | null } = {},
): { visible: EditorPin[]; hiddenCount: number } {
  if (!store.auditMode || wiring || store.expandedPinNodes?.has(node.id)) {
    return { visible: pins, hiddenCount: 0 }
  }
  const def = store.specOf(node)
  if (def.missing) return { visible: pins, hiddenCount: 0 }

  const edges = store.graph?.edges ?? []
  const visible: EditorPin[] = []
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
      continue
    }
    const isCoreExec = port.coreExec
    const isOnlyPureOutput = def.mode === "pure" && side === "out" && pins.length <= 2
    if (nonInlinedCount > 0 || isCoreExec || isOnlyPureOutput) {
      visible.push(port)
    } else {
      hiddenCount++
    }
  }
  return { visible, hiddenCount }
}
