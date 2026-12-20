import type { BlueprintDoc, GraphScope, PortSide, SubgraphDef } from "./types"

function genId(prefix: string, makeId?: (prefix: string) => string): string {
  if (typeof makeId === "function") return makeId(prefix)
  const raw = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10)
  return prefix + "-" + raw
}

function nextSubgraphName(doc: BlueprintDoc, preferred = ""): string {
  const existing = new Set((doc.subgraphs ?? []).map((sg) => String(sg?.name ?? "").trim().toLowerCase()))
  const clean = String(preferred ?? "").trim()
  if (clean && !existing.has(clean.toLowerCase())) return clean
  const base = clean || "子蓝图"
  let index = 1
  while (existing.has((base + " " + index).toLowerCase())) index += 1
  return base + " " + index
}

export function createEmptySubgraph(
  doc: BlueprintDoc,
  preferredName = "",
  makeId?: (prefix: string) => string,
): SubgraphDef {
  doc.subgraphs ??= []
  const id = genId("sg", makeId)
  const name = nextSubgraphName(doc, preferredName)
  const inId = genId("sg-in", makeId)
  const outId = genId("sg-out", makeId)
  const sg: SubgraphDef = {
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

export function countSubgraphCallers(doc: BlueprintDoc, sgId: string): number {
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

export function removeSubgraphPin(doc: BlueprintDoc, sg: SubgraphDef, side: PortSide, pinId: string): void {
  const listKey = side === "in" ? "inputs" : "outputs"
  sg[listKey] = (sg[listKey] ?? []).filter((p) => p.id !== pinId)
  const internalRole = side === "in" ? "subgraph.input" : "subgraph.output"
  const internalNodeIds = new Set((sg.nodes ?? []).filter((n) => n.typeId === internalRole).map((n) => n.id))
  sg.edges = (sg.edges ?? []).filter((edge) => {
    if (side === "in") return !(internalNodeIds.has(edge.from.nodeId) && edge.from.pinId === pinId)
    return !(internalNodeIds.has(edge.to.nodeId) && edge.to.pinId === pinId)
  })
  const pruneScope = (scope: GraphScope) => {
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

export function deleteSubgraph(doc: BlueprintDoc, sgId: string): void {
  const callers = countSubgraphCallers(doc, sgId)
  if (callers > 0) {
    throw new Error("仍有 " + callers + " 个调用节点引用此子蓝图，请先删除对应调用节点")
  }
  doc.subgraphs = (doc.subgraphs ?? []).filter((sg) => sg.id !== sgId)
}
