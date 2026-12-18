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

  // Risk can change inside a collapsed call without any port changing.
  const auditNodes = (nodes) => nodes.map(({ id, typeId, config }) => [id, typeId, config])
  const auditKey = (doc, graph) => JSON.stringify([catalogGeneration, auditNodes(graph.nodes),
    doc.subgraphs?.map(({ id, nodes }) => [id, auditNodes(nodes)])])
  store.graphAudit = () => cache?.graph === store.graph ? cache.audit : undefined

  const previews = new WeakMap()
  store.previewAudit = (doc, onReady) => {
    const key = auditKey(doc, doc)
    const previous = previews.get(doc)
    if (previous?.key === key) return previous.audit
    const request = { key }
    previews.set(doc, request)
    void store.bridge.graphPorts(doc).then(({ auditSummary }) => {
      if (previews.get(doc) !== request) return
      request.audit = auditSummary
      onReady()
    }).catch((error) => console.warn("无法读取蓝图风险", error))
  }

  store.refreshGraphPorts = () => {
    const graph = store.graph
    const doc = currentDoc()
    if (!graph || !doc) {
      cache = null
      return
    }

    const key = JSON.stringify([
      auditKey(doc, graph), graph.edges, graph.inputs, graph.outputs,
      graph.variables?.map(({ id, type }) => [id, type]),
      graph.nodes.map(({ id, typeId, custom, pinLabels, config }) =>
        [id, typeId, custom, pinLabels, config?.variableId, config?.subgraphId, config?.path]),
      store.activeTab?.id,
      doc.subgraphs?.map(({ id, inputs, outputs }) => [id, inputs, outputs]),
    ])
    if (cache?.graph === graph && cache.key === key) return
    const previous = cache?.graph === graph ? cache.nodes : undefined
    const request = { graph, key, nodes: previous }
    cache = request
    void store.bridge.graphPorts(doc, store.activeSubgraph?.id, store.activeTab?.id).then(({ nodes, audit }) => {
      store.refreshGraphPorts()
      if (cache !== request) return
      request.nodes = nodes
      request.audit = audit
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
