"use strict"
const { inferTypeBindings, resolvePorts } = require("../sdk/ports.js")

function inspectEmbeddedSubgraph(id, definitions, specs) {
  if (!Array.isArray(definitions)) return null
  const subgraphs = definitions.filter((item) => item && typeof item.id === "string")
  const graph = subgraphs.find((item) => item.id === id)
  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) return null

  const nodes = graph.nodes.filter((node) => node && typeof node.id === "string" && typeof node.typeId === "string")
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const edges = graph.edges.filter((edge) => byId.has(edge?.from?.nodeId) && byId.has(edge?.to?.nodeId))
  const variables = (Array.isArray(graph.variables) ? graph.variables : []).filter(Boolean)
  const variablesById = new Map(variables.map((variable) => [variable.id, variable]))
  const subgraphsById = new Map(subgraphs.map((item) => [item.id, item]))
  const bindings = inferTypeBindings({ nodes, edges, variables, subgraphs }, specs, edges, graph)
  const viewNodes = nodes.map((node, index) => {
    const spec = specs.get(node.typeId) ?? {}
    const target = spec.subgraphRole === "call" ? subgraphsById.get(node.config?.subgraphId) : graph
    const ports = resolvePorts(node, spec, variablesById.get(node.config?.variableId), bindings.get(node.id), target)
    const pinView = (port) => ({ id: port.id, name: port.label || port.id, suggestedType: port.type })
    const config = { ...spec.defaults, ...node.config }
    const labels = new Map((spec.fields ?? []).map((field) => [field.id, field.label]))
    return {
      id: node.id,
      title: node.name || spec.label || node.typeId,
      classType: node.typeId,
      x: Number.isFinite(node.x) ? node.x : (index % 4) * 220,
      y: Number.isFinite(node.y) ? node.y : Math.floor(index / 4) * 130,
      inputs: ports.in.map(pinView),
      outputs: ports.out.map(pinView),
      parameters: Object.entries(config).map(([key, value]) => ({ name: labels.get(key) || key, value })),
    }
  })
  const views = new Map(viewNodes.map((node) => [node.id, node]))
  return {
    format: "blueprint",
    bindable: false,
    title: graph.name,
    nodes: viewNodes,
    edges: edges.map(({ from, to }) => ({
      from: from.nodeId,
      to: to.nodeId,
      fromPin: from.pinId,
      toPin: to.pinId,
      type: views.get(from.nodeId).outputs.find((pin) => pin.id === from.pinId)?.suggestedType,
    })),
  }
}

module.exports = { inspectEmbeddedSubgraph }
