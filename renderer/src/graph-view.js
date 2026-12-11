"use strict"

export function formatSummary(node, spec) {
  const rule = spec?.summary
  if (!rule) return ""
  const config = { ...(spec.defaults ?? {}), ...(node?.config ?? {}) }
  const read = (entry) => {
    if (!entry) return ""
    if (typeof entry === "string") return entry
    const raw = config[entry.field]
    if (entry.map && Object.prototype.hasOwnProperty.call(entry.map, raw)) {
      return read(entry.map[raw])
    }
    const text = raw === undefined || raw === null ? "" : String(raw).trim()
    return text || entry.fallback || ""
  }
  return read(rule)
}

export function installGraphView(store) {
  let cache
  let catalogGeneration = 0
  const currentDoc = () => store.activeChildRun?.graphSnapshot ?? store.doc

  store.invalidateGraphPorts = () => { catalogGeneration++ }

  store.captureGraphEdit = () => {
    const graph = store.graph
    const tab = store.activeTab
    const doc = store.doc
    const subgraphId = store.activeSubgraph?.id
    const before = store.snapshotDoc()
    const generation = catalogGeneration
    return {
      before, subgraphId,
      isCurrent: () => !store.locked && store.activeTab === tab && store.graph === graph
        && store.doc === doc && catalogGeneration === generation && store.snapshotDoc() === before,
    }
  }

  store.refreshGraphPorts = () => {
    const graph = store.graph
    const doc = currentDoc()
    if (!graph || !doc) {
      cache = null
      return
    }
    // Geometry and field values do not change the Rust port projection.
    const key = JSON.stringify([
      catalogGeneration, graph.edges, graph.inputs, graph.outputs,
      graph.variables?.map(({ id, type }) => [id, type]),
      graph.nodes.map(({ id, typeId, custom, pinLabels, config }) =>
        [id, typeId, custom, pinLabels, config?.variableId, config?.subgraphId]),
      doc.subgraphs?.map(({ id, inputs, outputs }) => [id, inputs, outputs]),
    ])
    if (cache?.graph === graph && cache.key === key) return
    const previous = cache?.graph === graph ? cache.nodes : undefined
    const request = { graph, key, nodes: previous }
    cache = request
    void store.bridge.graphPorts(doc, store.activeSubgraph?.id).then(({ nodes }) => {
      store.refreshGraphPorts()
      if (cache !== request) return
      request.nodes = nodes
      store.onGraphPortsChanged?.()
    }).catch((error) => {
      if (cache === request) store.toast(String(error))
    })
  }

  store.pins = (node, side) => cache?.graph === store.graph ? (cache?.nodes?.[node.id]?.[side] ?? []) : []
  store.getPort = (ref, side = ref.side) => {
    const node = store.getNode(ref.nodeId)
    return node && store.pins(node, side).find((port) => port.id === ref.pinId)
  }
  store.defaultPinLabel = (node, side, pinId) =>
    store.pins(node, side).find((port) => port.id === pinId)?.defaultLabel ?? ""
}
