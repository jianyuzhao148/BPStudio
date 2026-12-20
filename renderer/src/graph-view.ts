import type {
  AuditResult,
  AuditSummary,
  BlueprintDoc,
  EditorNodePorts,
  GraphScope,
  NodeInstance,
  NodeSpec,
  StudioStore,
  StudioTab,
  SummaryRule,
} from "./types"

interface GraphPortsCache {
  graph: GraphScope
  key: string
  pending: boolean
  external?: boolean
  nodes?: Record<string, EditorNodePorts>
  audit?: Record<string, AuditResult>
  summary?: AuditSummary
  blockedSubgraphTargets?: Record<string, string>
}

interface PreviewAuditCache {
  doc: BlueprintDoc
  key: string
  onReady: () => void
  pending: boolean
  external?: boolean
  summary?: AuditSummary
}

export function formatSummary(node: NodeInstance | null | undefined, spec: NodeSpec | null | undefined): string {
  const rule = spec?.summary
  if (!rule) return ""
  const config: Record<string, unknown> = { ...(spec.defaults ?? {}), ...(node?.config ?? {}) }
  const read = (entry: string | SummaryRule | undefined): string => {
    if (!entry) return ""
    if (typeof entry === "string") return entry
    const raw = config[entry.field]
    const key = String(raw ?? "")
    if (entry.map && Object.prototype.hasOwnProperty.call(entry.map, key)) {
      return read(entry.map[key])
    }
    const text = raw === undefined || raw === null ? "" : String(raw).trim()
    return text || entry.fallback || ""
  }
  return read(rule)
}

export function installGraphView(store: StudioStore): void {
  let cache: GraphPortsCache | null = null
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
  const auditNodes = (nodes: NodeInstance[]) => nodes.map(({ id, typeId, config }) => [id, typeId, config])
  const auditKey = (doc: BlueprintDoc, graph: GraphScope, tab: StudioTab | null) => JSON.stringify([
    catalogGeneration, tab?.id, tab?.file, auditNodes(graph.nodes), graph.edges,
    doc.subgraphs?.map(({ id, nodes, edges }) => [id, auditNodes(nodes), edges]),
  ])
  store.graphAudit = () => cache?.graph === store.graph ? cache.audit : undefined
  store.graphAuditSummary = () => cache?.graph === store.graph ? cache.summary : undefined
  store.blockedSubgraphReason = (sgId) =>
    (sgId && cache?.graph === store.graph ? cache.blockedSubgraphTargets?.[sgId] : undefined) ?? null

  const previews = new WeakMap<StudioTab, PreviewAuditCache>()
  store.previewAudit = (tab, onReady, refresh = false) => {
    const doc = tab.graph
    const key = auditKey(doc, doc, tab)
    const prior = previews.get(tab)
    const same = prior?.doc === doc && prior.key === key
    if (same && (!refresh || prior.pending || !prior.external)) return prior.summary
    const request: PreviewAuditCache = { doc, key, onReady, pending: true, summary: same ? prior.summary : undefined }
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
      graph.nodes.map(({ id, typeId, custom, customOutputs, pinLabels }) => [id, typeId, custom, customOutputs, pinLabels]),
      doc.subgraphs?.map(({ id, inputs, outputs }) => [id, inputs, outputs]),
    ])
    const prev = cache
    const same = Boolean(prev && prev.graph === graph && prev.key === key)
    if (same && (!refresh || prev!.pending || !prev!.external)) return
    const request: GraphPortsCache = {
      graph, key, pending: true,
      nodes: prev?.graph === graph ? prev.nodes : undefined,
      audit: same ? prev!.audit : undefined,
      summary: same ? prev!.summary : undefined,
      blockedSubgraphTargets: same ? prev!.blockedSubgraphTargets : undefined,
    }
    cache = request
    void store.bridge.graphPorts(doc, scope, store.activeTab?.id, snapshotFile).then((result) => {
      if (cache !== request) return
      store.refreshGraphPorts()
      if (cache !== request) return
      const changed = !same
        || JSON.stringify(request.audit) !== JSON.stringify(result.audit)
        || JSON.stringify(request.blockedSubgraphTargets) !== JSON.stringify(result.blockedSubgraphTargets)
      request.pending = false
      request.external = result.auditDependsOnFiles
      request.nodes = result.nodes
      request.audit = result.audit
      request.summary = result.auditSummary
      request.blockedSubgraphTargets = result.blockedSubgraphTargets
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
    return node && side ? store.pins(node, side).find((port) => port.id === ref.pinId) : undefined
  }
  store.defaultPinLabel = (node, side, pinId) =>
    store.pins(node, side).find((port) => port.id === pinId)?.defaultLabel ?? ""
}
