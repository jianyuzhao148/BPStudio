"use strict"

;(() => {
function lookupSpec(specs, typeId) {
  if (!specs) return undefined
  return typeof specs.get === "function" ? specs.get(typeId) : specs[typeId]
}

function estimateSize(node, spec, measured) {
  const exact = measured?.get?.(node.id)
  if (exact && exact.width > 40 && exact.height > 40) return exact
  const inCount = (spec?.inputs?.length ?? 0) + (node.custom?.length ?? 0) + (spec?.variableAccess === "set" ? 1 : 0)
  const outCount = (spec?.outputs?.length ?? 0) + (spec?.variableAccess ? 1 : 0)
  const rows = Math.max(1, inCount, outCount)
  const width = spec?.width ?? (spec ? 180 : 248)
  const hasFoot = Boolean(spec?.summary) || !spec
  const height = 46 + rows * 30 + (hasFoot ? 32 : 0) + 42
  return { width, height }
}

function snap(value, grid = 10) {
  return Math.round(value / grid) * grid
}

function autoLayout(graph, specs, options = {}) {
  const allNodes = graph?.nodes ?? []
  const allEdges = graph?.edges ?? []
  if (!allNodes.length) return { positions: new Map(), comments: [] }

  const selectedSet = options.selectedIds && options.selectedIds.size >= 2 ? options.selectedIds : null
  const targetNodes = selectedSet ? allNodes.filter((n) => selectedSet.has(n.id)) : allNodes
  const targetIds = new Set(targetNodes.map((n) => n.id))
  const edges = allEdges.filter((e) => targetIds.has(e?.from?.nodeId) && targetIds.has(e?.to?.nodeId))

  const byId = new Map(targetNodes.map((n) => [n.id, n]))
  const sizes = new Map(targetNodes.map((n) => [n.id, estimateSize(n, lookupSpec(specs, n.typeId), options.sizes)]))

  const outgoing = new Map(targetNodes.map((n) => [n.id, []]))
  const incoming = new Map(targetNodes.map((n) => [n.id, []]))
  const undirected = new Map(targetNodes.map((n) => [n.id, new Set()]))
  const execTargets = new Set()

  for (const edge of edges) {
    const a = edge.from.nodeId
    const b = edge.to.nodeId
    if (a === b) continue
    outgoing.get(a).push(edge)
    incoming.get(b).push(edge)
    undirected.get(a).add(b)
    undirected.get(b).add(a)
    const fromSpec = lookupSpec(specs, byId.get(a)?.typeId)
    const outPort = fromSpec?.outputs?.find((p) => p.id === edge.from.pinId)
    if (outPort?.type === "Exec") {
      execTargets.add(a)
      execTargets.add(b)
    }
  }

  // Split into connected components
  const visited = new Set()
  const components = []
  for (const node of targetNodes) {
    if (visited.has(node.id)) continue
    const comp = []
    const queue = [node.id]
    visited.add(node.id)
    while (queue.length) {
      const id = queue.shift()
      comp.push(byId.get(id))
      for (const peer of undirected.get(id)) {
        if (!visited.has(peer)) {
          visited.add(peer)
          queue.push(peer)
        }
      }
    }
    components.push(comp)
  }

  components.sort((a, b) => {
    const aHasEntry = a.some((n) => lookupSpec(specs, n.typeId)?.entry) ? 0 : 1
    const bHasEntry = b.some((n) => lookupSpec(specs, n.typeId)?.entry) ? 0 : 1
    if (aHasEntry !== bHasEntry) return aHasEntry - bHasEntry
    return b.length - a.length
  })

  const colGap = options.colGap ?? 78
  const rowGap = options.rowGap ?? 36
  const compGap = options.compGap ?? 74
  const anchorX = selectedSet ? Math.min(...targetNodes.map((n) => Number.isFinite(n.x) ? n.x : 0)) : 0
  const anchorY = selectedSet ? Math.min(...targetNodes.map((n) => Number.isFinite(n.y) ? n.y : 0)) : 0
  const positions = new Map()
  let cursorY = anchorY

  for (const comp of components) {
    const compIds = new Set(comp.map((n) => n.id))
    const inDeg = new Map(comp.map((n) => [n.id, 0]))
    for (const node of comp) {
      const seenParents = new Set()
      for (const e of incoming.get(node.id)) {
        if (compIds.has(e.from.nodeId) && !seenParents.has(e.from.nodeId)) {
          seenParents.add(e.from.nodeId)
          inDeg.set(node.id, inDeg.get(node.id) + 1)
        }
      }
    }

    // Longest-path topological column assignment (cycle-safe)
    const rank = new Map()
    const ready = comp.filter((n) => inDeg.get(n.id) === 0).sort((a, b) => {
      const aEntry = lookupSpec(specs, a.typeId)?.entry ? 0 : 1
      const bEntry = lookupSpec(specs, b.typeId)?.entry ? 0 : 1
      return aEntry - bEntry || ((a.y ?? 0) - (b.y ?? 0)) || ((a.x ?? 0) - (b.x ?? 0))
    })
    const remaining = new Set(comp.map((n) => n.id))
    const order = []
    while (remaining.size) {
      let next = ready.shift()
      if (!next) {
        const fallbackId = [...remaining].sort((a, b) => inDeg.get(a) - inDeg.get(b))[0]
        next = byId.get(fallbackId)
      }
      if (!remaining.has(next.id)) continue
      remaining.delete(next.id)
      order.push(next)
      const currentRank = rank.get(next.id) ?? 0
      rank.set(next.id, currentRank)
      for (const e of outgoing.get(next.id)) {
        const dst = e.to.nodeId
        if (!remaining.has(dst)) continue
        rank.set(dst, Math.max(rank.get(dst) ?? 0, currentRank + 1))
        inDeg.set(dst, inDeg.get(dst) - 1)
        if (inDeg.get(dst) === 0) ready.push(byId.get(dst))
      }
    }

    // Pull pure data sources closer to their earliest consumer (UE Blueprint style)
    for (let i = order.length - 1; i >= 0; i--) {
      const node = order[i]
      const spec = lookupSpec(specs, node.typeId)
      if (spec?.mode !== "pure") continue
      const outs = outgoing.get(node.id).filter((e) => compIds.has(e.to.nodeId))
      if (!outs.length) continue
      const minConsumerRank = Math.min(...outs.map((e) => rank.get(e.to.nodeId) ?? 0))
      if (minConsumerRank > (rank.get(node.id) ?? 0) + 1) {
        rank.set(node.id, minConsumerRank - 1)
      }
    }

    // Normalize min rank to 0
    const minRank = Math.min(...comp.map((n) => rank.get(n.id) ?? 0))
    const columns = new Map()
    for (const node of comp) {
      const c = (rank.get(node.id) ?? 0) - minRank
      if (!columns.has(c)) columns.set(c, [])
      columns.get(c).push(node)
    }
    const sortedCols = [...columns.keys()].sort((a, b) => a - b)

    // Initial ordering within columns: exec backbone on top, data providers below
    const rowIndex = new Map()
    for (const c of sortedCols) {
      const list = columns.get(c)
      list.sort((a, b) => {
        const aExec = execTargets.has(a.id) || lookupSpec(specs, a.typeId)?.entry ? 0 : 1
        const bExec = execTargets.has(b.id) || lookupSpec(specs, b.typeId)?.entry ? 0 : 1
        return aExec - bExec || ((a.y ?? 0) - (b.y ?? 0))
      })
      list.forEach((n, idx) => rowIndex.set(n.id, idx))
    }

    // Barycenter crossing reduction (3 sweeps)
    for (let sweep = 0; sweep < 3; sweep++) {
      for (const c of sortedCols) {
        const list = columns.get(c)
        const scores = new Map()
        for (const node of list) {
          const neighbors = [
            ...incoming.get(node.id).map((e) => e.from.nodeId),
            ...outgoing.get(node.id).map((e) => e.to.nodeId),
          ].filter((id) => compIds.has(id) && rowIndex.has(id))
          const isExec = execTargets.has(node.id) || lookupSpec(specs, node.typeId)?.entry
          const avg = neighbors.length
            ? neighbors.reduce((sum, id) => sum + rowIndex.get(id), 0) / neighbors.length
            : rowIndex.get(node.id)
          scores.set(node.id, (isExec ? 0 : 100) + avg)
        }
        list.sort((a, b) => scores.get(a.id) - scores.get(b.id))
        list.forEach((n, idx) => rowIndex.set(n.id, idx))
      }
    }

    // Place columns left-to-right with zero overlaps
    let x = anchorX
    let maxBottom = cursorY
    for (const c of sortedCols) {
      const list = columns.get(c)
      const colWidth = Math.max(...list.map((n) => sizes.get(n.id).width))
      let y = cursorY
      for (const node of list) {
        const { height } = sizes.get(node.id)
        positions.set(node.id, { x: snap(x), y: snap(y) })
        y += height + rowGap
      }
      if (y - rowGap > maxBottom) maxBottom = y - rowGap
      x += colWidth + colGap
    }
    cursorY = maxBottom + compGap
  }

  return { positions }
}

function alignNodes(nodes, selectedIds, mode, measuredSizes, specs) {
  const list = nodes.filter((n) => selectedIds.has(n.id))
  if (list.length < 2) return new Map()
  const positions = new Map()
  if (mode === "left") {
    const minX = Math.min(...list.map((n) => n.x))
    for (const n of list) positions.set(n.id, { x: snap(minX), y: n.y })
  } else if (mode === "top") {
    const minY = Math.min(...list.map((n) => n.y))
    for (const n of list) positions.set(n.id, { x: n.x, y: snap(minY) })
  } else if (mode === "distribute-x") {
    const sorted = [...list].sort((a, b) => a.x - b.x)
    const first = sorted[0].x
    const last = sorted[sorted.length - 1].x
    const step = (last - first) / (sorted.length - 1)
    sorted.forEach((n, idx) => positions.set(n.id, { x: snap(first + step * idx), y: n.y }))
  } else if (mode === "distribute-y") {
    const sorted = [...list].sort((a, b) => a.y - b.y)
    let y = sorted[0].y
    for (const n of sorted) {
      const size = estimateSize(n, lookupSpec(specs, n.typeId), measuredSizes)
      positions.set(n.id, { x: n.x, y: snap(y) })
      y += size.height + 32
    }
  }
  return positions
}

const api = { autoLayout, alignNodes, estimateSize }
if (typeof module === "object" && module.exports) module.exports = api
else globalThis.blueprintLayout = api
})()
