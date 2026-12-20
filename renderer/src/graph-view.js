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
  const auditKey = (doc, graph, tab) => JSON.stringify([
    catalogGeneration, tab?.id, tab?.file, auditNodes(graph.nodes), graph.edges,
    doc.subgraphs?.map(({ id, nodes, edges }) => [id, auditNodes(nodes), edges]),
  ])
  store.graphAudit = () => cache?.graph === store.graph ? cache.audit : undefined
  store.graphAuditSummary = () => cache?.graph === store.graph ? cache.summary : undefined

  const previews = new WeakMap()
  store.previewAudit = (tab, onReady, refresh = false) => {
    const doc = tab.graph
    const key = auditKey(doc, doc, tab)
    const prior = previews.get(tab)
    const same = prior?.doc === doc && prior.key === key
    if (same && (!refresh || prior.pending || !prior.external)) return prior.summary
    const request = { doc, key, onReady, pending: true, summary: same ? prior.summary : undefined }
    previews.set(tab, request)
    void store.bridge.graphPorts(doc, undefined, tab.id).then(({ auditSummary, auditDependsOnFiles }) => {
      if (previews.get(tab) !== request || tab.graph !== doc) return
      if (auditKey(doc, doc, tab) !== key) {
        store.previewAudit(tab, onReady)
        return
      }
      request.pending = false
      request.external = auditDependsOnFiles
      const changed = JSON.stringify(request.summary) !== JSON.stringify(auditSummary)
      request.summary = auditSummary
      if (changed) onReady()
    }).catch((error) => {
      if (previews.get(tab) !== request) return
      request.pending = false
      request.external = true
      if (request.summary) {
        request.summary = undefined
        onReady()
      }
      console.warn("无法读取蓝图风险", error)
    })
    return request.summary
  }

  store.refreshGraphPorts = (refresh = false) => {
    const graph = store.graph
    const doc = currentDoc()
    if (!graph || !doc) {
      cache = null
      return
    }
    const snapshotFile = store.activeChildRun?.targetKind === "blueprint" ? store.activeChildRun.file : undefined
    const scope = store.activeSubgraph?.id
    const key = JSON.stringify([
      auditKey(doc, graph, store.activeTab), scope, snapshotFile, graph.inputs, graph.outputs,
      graph.variables?.map(({ id, type }) => [id, type]),
      graph.nodes.map(({ id, typeId, custom, pinLabels }) => [id, typeId, custom, pinLabels]),
      doc.subgraphs?.map(({ id, inputs, outputs }) => [id, inputs, outputs]),
    ])
    const same = cache?.graph === graph && cache.key === key
    if (same && (!refresh || cache.pending || !cache.external)) return
    const request = {
      graph, key, pending: true, nodes: cache?.graph === graph ? cache.nodes : undefined,
      audit: same ? cache.audit : undefined, summary: same ? cache.summary : undefined,
    }
    cache = request
    void store.bridge.graphPorts(doc, scope, store.activeTab?.id, snapshotFile).then((result) => {
      if (cache !== request) return
      store.refreshGraphPorts()
      if (cache !== request) return
      const changed = !same || JSON.stringify(request.audit) !== JSON.stringify(result.audit)
      request.pending = false
      request.external = result.auditDependsOnFiles
      request.nodes = result.nodes
      request.audit = result.audit
      request.summary = result.auditSummary
      if (changed) store.onGraphPortsChanged?.()
    }).catch((error) => {
      if (cache !== request) return
      request.pending = false
      request.external = true
      const hadAudit = !!request.audit
      request.audit = request.summary = undefined
      if (!same) store.toast(String(error))
      else if (hadAudit) store.onGraphPortsChanged?.()
    })
  }

  // A missing or malformed child can reappear without an edit to its parent.
  store.refreshExternalAudits = () => {
    if (store.activeView === "dashboard") {
      for (const tab of store.tabs) {
        const preview = previews.get(tab)
        if (preview?.external && (tab.watchState?.watching || store.activeRunsForTab(tab.id).length)) {
          store.previewAudit(tab, preview.onReady, true)
        }
      }
    } else if (cache?.external) {
      store.refreshGraphPorts(true)
    }
  }

  store.pins = (node, side) => cache?.graph === store.graph ? (cache?.nodes?.[node.id]?.[side] ?? []) : []
  store.getPort = (ref, side = ref.side) => {
    const node = store.getNode(ref.nodeId)
    return node && store.pins(node, side).find((port) => port.id === ref.pinId)
  }
  store.defaultPinLabel = (node, side, pinId) =>
    store.pins(node, side).find((port) => port.id === pinId)?.defaultLabel ?? ""
}
