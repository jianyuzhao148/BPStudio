"use strict"
const { asRecord } = require("./node.cjs")
const { lookupSpec, isExecEdge } = require("./ports.js")

function estimateNodeHeight(spec, node) {
  const inCount = (spec?.inputs?.length ?? 0) + (Array.isArray(node?.custom) ? node.custom.length : 0) + (spec?.variableAccess === "set" ? 1 : 0)
  const outCount = (spec?.outputs?.length ?? 0) + (spec?.variableAccess ? 1 : 0)
  const pinRows = Math.max(1, inCount, outCount)
  return 58 + pinRows * 26
}

function resolveAuditTier(node, spec) {
  const audit = spec?.audit
  if (!audit) return "pure"
  let tier = audit.tier || "pure"
  if (audit.byConfig?.field && audit.byConfig?.map) {
    const val = node?.config?.[audit.byConfig.field] ?? spec?.defaults?.[audit.byConfig.field]
    if (val !== undefined && Object.prototype.hasOwnProperty.call(audit.byConfig.map, val)) {
      const override = audit.byConfig.map[val]
      if (override?.tier) tier = override.tier
    }
  }
  return tier
}

function summarizeBlueprintPreview(doc, registryOrNodes) {
  if (!asRecord(doc)) return null
  const rawNodes = Array.isArray(doc.nodes) ? doc.nodes : []
  const rawEdges = Array.isArray(doc.edges) ? doc.edges : []
  const nodeById = new Map()
  const triggerKinds = new Set()
  const riskCounts = { sideEffect: 0, cost: 0, gate: 0 }
  const nodes = []
  for (const node of rawNodes) {
    if (!asRecord(node) || typeof node.id !== "string") continue
    nodeById.set(node.id, node)
    const spec = lookupSpec(registryOrNodes, node.typeId)
    const triggerKind = spec?.trigger?.kind || null
    if (triggerKind) triggerKinds.add(triggerKind)
    const auditTier = resolveAuditTier(node, spec)
    if (auditTier === "side-effect") riskCounts.sideEffect++
    else if (auditTier === "cost") riskCounts.cost++
    else if (auditTier === "gate") riskCounts.gate++
    if (nodes.length < 64) {
      nodes.push({
        id: node.id,
        x: Math.round(Number(node.x) || 0),
        y: Math.round(Number(node.y) || 0),
        w: Math.round(Number(spec?.width) || 200),
        h: Math.round(estimateNodeHeight(spec, node)),
        style: spec?.style || (spec ? "data" : "missing"),
        ...(typeof spec?.color === "string" && spec.color ? { color: spec.color } : {}),
        auditTier,
        triggerKind,
      })
    }
  }
  const keptIds = new Set(nodes.map((item) => item.id))
  const edges = []
  for (const edge of rawEdges) {
    if (edges.length >= 128) break
    const from = edge?.from?.nodeId
    const to = edge?.to?.nodeId
    if (!keptIds.has(from) || !keptIds.has(to)) continue
    edges.push({
      from,
      to,
      exec: isExecEdge(edge, nodeById, registryOrNodes),
    })
  }
  return {
    name: typeof doc.name === "string" ? doc.name : "",
    locked: doc.locked === true,
    demo: doc.demo === true,
    nodeCount: rawNodes.length,
    triggerKinds: [...triggerKinds],
    riskCounts,
    nodes,
    edges,
  }
}

module.exports = { summarizeBlueprintPreview }
