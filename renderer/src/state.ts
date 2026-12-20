import { $, escapeHtml } from "./icons"
import { installGraphView } from "./graph-view"
import { ensureTabChildRuns, buildChildRunPath, childNodeKey, childEdgeKey } from "./child-runs"
import type {
  ActiveRunEntry,
  BlueprintBridge,
  BlueprintDoc,
  CatalogPayload,
  GraphScope,
  NodeActivation,
  NodeInstance,
  NodeSpec,
  PinnedOutput,
  PortSpec,
  StudioStore,
  StudioTab,
} from "./types"

// Plugins can omit display metadata. Match bp-core's default layout width
// so fitting a single plugin card never invalidates the whole viewport.
function normalizeNodeDisplay(registry: Record<string, NodeSpec>): void {
  for (const spec of Object.values(registry)) {
    if (!Array.isArray(spec.steps)) spec.steps = []
    if (!Number.isFinite(spec.width) || spec.width <= 0) spec.width = 184
  }
}

export function createStore(bridge: BlueprintBridge, catalogData: CatalogPayload): StudioStore {
  const { wireTypes, registry, categories, variableTypes } = catalogData
  normalizeNodeDisplay(registry)

  const wireClass = (type: string | undefined): string => {
    if (type && wireTypes[type]?.[0]) return "wire-type-" + wireTypes[type][0]
    const inner = typeof type === "string" && type.endsWith("[]") ? type.slice(0, -2) : null
    if (inner && wireTypes[inner]?.[0]) return "wire-type-" + wireTypes[inner][0]
    return "wire-type-any"
  }

  const tag = (type: string): string => '<span class="tag ' + wireClass(type) + '">' + escapeHtml(type) + '</span>'
  const pin = (id: string, label: string, type: string, multiple?: boolean): PortSpec =>
    ({ id, label, type, ...(multiple === undefined ? {} : { multiple }) })

  function graphNode(
    id: string,
    typeId: string,
    x: number,
    y: number,
    config?: Record<string, unknown>,
    name?: string,
  ): NodeInstance {
    const def = registry[typeId]
    return { id, typeId, version: def.version ?? 1, x, y, config: { ...structuredClone(def.defaults ?? {}), ...config }, name, custom: [] }
  }

  function connection(from: string, out: string, to: string, input: string) {
    return { from: { nodeId: from, pinId: out }, to: { nodeId: to, pinId: input } }
  }

  function defaultSelectedNode(graph: GraphScope | null): string | null {
    if (!graph?.nodes?.length) return null
    const nonEntry = graph.nodes.find((node) => registry[node.typeId]?.mode === "action" && !registry[node.typeId]?.entry)
    return nonEntry?.id ?? graph.nodes[0]?.id ?? null
  }

  function readDefaultAuditMode(): boolean {
    try { return localStorage.getItem("bp-studio.audit-mode") !== "false" } catch { return true }
  }

  function readAutoHideWires(): boolean {
    try { return localStorage.getItem("bp-studio.auto-hide-wires") === "true" } catch { return false }
  }

  function makeTab(graph: BlueprintDoc, options: Record<string, unknown> = {}): StudioTab {
    graph.subgraphs ??= []
    graph.variables ??= []
    graph.comments ??= []
    const auditMode = graph.locked === true
      ? true
      : (options.auditMode !== undefined ? Boolean(options.auditMode) : readDefaultAuditMode())
    return {
      id: typeof options.id === "string" ? options.id : crypto.randomUUID(),
      graph,
      file: typeof options.file === "string" ? options.file : undefined,
      savedText: options.dirty ? null : JSON.stringify(graph),
      auditMode,
      selected: defaultSelectedNode(graph),
      selectedVariable: null,
      selectedSubgraph: null,
      selectedEdge: -1,
      subgraphStack: [],
      childRunStack: [],
      childRuns: new Map(),
      childRunOrder: [],
      viewsByScope: new Map(),
      inspectorTab: "properties",
      view: null,
      history: [],
      redoHistory: [],
      replayHistory: [],
      runInstances: new Map(),
      runOrder: [],
      runSeq: 0,
      viewingRunId: null,
      nodeRuns: new Map(),
      pinnedOutputs: new Map(),
      edgeFlows: new Map(),
      activePause: null,
      logHtml: "",
      logOpen: true,
      status: ["等待运行", ""],
    }
  }

  const store = {
    bridge,
    wireTypes,
    registry,
    categories,
    variableTypes,
    sdkVersion: catalogData.sdkVersion ?? "0.2.0",
    pluginStatus: null,
    settingsSnapshot: { agents: [], skills: [], mcpServers: [], providers: {}, plugins: { allowExternal: false, trustedIds: [], disabledIds: [] } },
    dynamicModels: new Map(),
    tabs: [],
    activeTab: null,
    activeView: "dashboard",
    externalLiveTasks: [],
    get isChildRunView() { return Boolean(store.activeChildRun) },
    get locked() { return Boolean(store.activeChildRun) || (Boolean(store.doc) && (store.auditMode === true || store.doc!.locked === true)) },
    doc: null,
    graph: null,
    subgraphStack: [],
    activeSubgraph: null,
    childRunStack: [],
    activeChildRun: null,
    selected: null,
    selectedNodes: new Set(),
    selectedVariable: null,
    selectedSubgraph: null,
    selectedEdge: -1,
    snapGrid: true,
    auditMode: readDefaultAuditMode(),
    autoHideWires: readAutoHideWires(),
    libraryOpen: !readDefaultAuditMode(),
    auditFilterTier: null,
    hoveredNodeId: null,
    expandedPinNodes: new Set(),
    expandedBundles: new Set(),
    clipboard: null,
    inspectorTab: "properties",
    libraryTab: "nodes",
    pendingPort: null,
    pointerWorld: null,
    drag: null,
    wireMenu: null,
    dropTarget: null,
    runsByTab: new Map(),
    runsById: new Map(),
    runHistory: [],
    activePause: null,
    nodeRuns: new Map(),
    edgeFlows: new Map(),
    view: { x: 0, y: 0, scale: 1 },
    history: [],
    redoHistory: [],
    draftStored: true,
    wireClass,
    tag,
    pin,
    graphNode,
    connection,
    defaultSelectedNode,
    makeTab,
    onSaveStateChange: () => {},
  } as unknown as StudioStore

  let toastTimer: ReturnType<typeof setTimeout> | undefined
  let draftTimer: ReturnType<typeof setTimeout> | undefined
  let draftWriting: Promise<void> = Promise.resolve()

  store.toast = (message) => {
    $("toast").textContent = message
    $("toast").hidden = false
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => { $("toast").hidden = true }, 2600)
  }

  store.consoleTab = "log"
  store.consoleOpen = true
  store.showConsole = (open, tabName) => {
    if (tabName) store.consoleTab = tabName
    store.consoleOpen = open
    const section = $("log").closest(".console")
    section?.classList.toggle("collapsed", !open)
    $("log").hidden = !open || store.consoleTab !== "log"
    $("diagnostics").hidden = !open || store.consoleTab !== "diag"
    $("run-history").hidden = !open || store.consoleTab !== "history"
    $("toggle-console").setAttribute("aria-expanded", String(open))
    for (const btn of document.querySelectorAll<HTMLElement>("[data-console-tab]")) {
      btn.setAttribute("aria-selected", String(btn.dataset.consoleTab === store.consoleTab))
    }
  }

  store.log = (message, level = "info", tab = store.activeTab) => {
    const labels: Record<string, string> = { info: "信息", good: "完成", warn: "警告", error: "错误" }
    const timestamp = new Intl.DateTimeFormat("zh-CN", { timeStyle: "medium", hour12: false }).format(new Date())
    const row = '<div class="log-row ' + (Object.hasOwn(labels, level) ? level : "info") + '"><span class="log-time">' + timestamp
      + '</span><span class="log-level">' + (labels[level] ?? labels.info) + '</span><span>' + escapeHtml(message) + '</span></div>'
    if (tab !== store.activeTab) {
      if (tab) tab.logHtml += row
      return
    }
    $("log").insertAdjacentHTML("beforeend", row)
    $("log").scrollTop = $("log").scrollHeight
  }

  store.paintStatus = (label, mode) => {
    $("run-status").className = mode
    $("run-status").innerHTML = '<i></i> ' + escapeHtml(label)
  }

  store.status = (label, mode = "", tab = store.activeTab) => {
    if (!tab) return
    tab.status = [label, mode]
    if (tab === store.activeTab) store.paintStatus(label, mode)
  }

  store.safe = (action) => async (...args) => {
    try { await action(...args) } catch (error) { store.toast(error.message); store.log(error.message, "error") }
  }

  store.activeRunsForTab = (tabId) => {
    const ids = store.runsByTab.get(tabId)
    if (!ids?.size) return []
    const out: ActiveRunEntry[] = []
    for (const id of ids) {
      const entry = store.runsById.get(id)
      if (entry) out.push(entry)
    }
    return out
  }
  store.isTabRunning = (tabId) => (store.runsByTab.get(tabId)?.size ?? 0) > 0
  store.getPrimaryTabRun = (tab = store.activeTab) => {
    if (!tab) return null
    if (tab.viewingRunId && store.runsById.has(tab.viewingRunId)) {
      const viewing = store.runsById.get(tab.viewingRunId)
      if (viewing?.tab === tab) return viewing
    }
    const active = store.activeRunsForTab(tab.id)
    return active.length ? active[active.length - 1] : null
  }
  store.dirty = (tab) => JSON.stringify(tab.graph) !== tab.savedText
  store.tabName = (tab) => tab.file
    ? (tab.file.split(/[\\/]/).pop() ?? "").replace(/(?<=.)\.bp$/i, "")
    : tab.graph.name ?? "未命名蓝图"
  store.snapshotDoc = () => JSON.stringify(store.doc)
  store.scopeKey = () => store.activeChildRun ? ("child:" + store.activeChildRun.callId) : (store.activeSubgraph?.id ?? "")
  store.nodeRunKey = (nodeId, scopeId = store.scopeKey()) => scopeId ? scopeId + "\0" + nodeId : nodeId
  store.edgeFlowKey = (from, to, scopeId = store.scopeKey()) =>
    (scopeId ? scopeId + "\0" : "") + from.nodeId + ":" + from.pinId + "->" + to.nodeId + ":" + to.pinId
  store.nodeRun = (nodeId, scopeId = store.scopeKey(), tab = store.activeTab) => {
    if (typeof scopeId === "string" && scopeId.startsWith("child:")) {
      const rec = tab?.childRuns?.get(scopeId.slice(6))
      return rec?.nodeRuns?.get(childNodeKey(nodeId, "")) ?? null
    }
    return tab?.nodeRuns?.get(store.nodeRunKey(nodeId, scopeId)) ?? null
  }
  store.edgeFlow = (from, to, scopeId = store.scopeKey(), tab = store.activeTab) => {
    if (typeof scopeId === "string" && scopeId.startsWith("child:")) {
      const rec = tab?.childRuns?.get(scopeId.slice(6))
      return rec?.edgeFlows?.get(childEdgeKey(from, to, "")) ?? null
    }
    return tab?.edgeFlows?.get(store.edgeFlowKey(from, to, scopeId)) ?? null
  }
  store.getSubgraph = (id) => {
    if (!id) return null
    const hostDoc = store.activeChildRun?.graphSnapshot ?? store.doc
    return (hostDoc?.subgraphs ?? []).find((sg) => sg.id === id) ?? null
  }
  store.syncScope = () => {
    if (!store.doc) return
    store.doc.subgraphs ??= []
    store.doc.variables ??= []
    store.doc.comments ??= []
    const validChildStack: string[] = []
    let activeChild = null
    if (store.activeTab) {
      ensureTabChildRuns(store.activeTab)
      for (const cid of store.childRunStack ?? []) {
        const rec = store.activeTab.childRuns.get(cid)
        if (!rec) break
        validChildStack.push(cid)
        activeChild = rec
      }
    }
    store.childRunStack = validChildStack
    store.activeChildRun = activeChild
    if (activeChild) {
      store.activeSubgraph = activeChild.targetKind === "subgraph" ? (activeChild.graphSnapshot as unknown as StudioStore["activeSubgraph"]) : null
      store.graph = activeChild.graphSnapshot
      store.graph.variables ??= []
      store.graph.comments ??= []
      if (store.activeTab) store.activeTab.childRunStack = [...validChildStack]
      return
    }
    const validStack: string[] = []
    let active = null
    for (const id of store.subgraphStack ?? []) {
      const sg = (store.doc.subgraphs ?? []).find((item) => item.id === id)
      if (!sg) break
      validStack.push(id)
      active = sg
    }
    store.subgraphStack = validStack
    store.activeSubgraph = active
    store.graph = active ?? store.doc
    store.graph.variables ??= []
    store.graph.comments ??= []
    if (store.activeTab) {
      store.activeTab.graph = store.doc
      store.activeTab.subgraphStack = [...validStack]
      store.activeTab.childRunStack = []
    }
    if (store.selectedSubgraph && !store.getSubgraph(store.selectedSubgraph)) {
      store.selectedSubgraph = null
    }
  }
  store.enterChildRun = (callId, focusNodeId = "") => {
    const tab = store.activeTab
    if (!tab?.childRuns?.has(callId)) return false
    tab.viewsByScope ??= new Map()
    tab.viewsByScope.set(store.scopeKey(), { ...store.view })
    store.childRunStack = buildChildRunPath(tab, callId)
    store.syncScope()
    const pick = focusNodeId && store.getNode(focusNodeId) ? focusNodeId : defaultSelectedNode(store.graph)
    store.setSelection(pick ? [pick] : [])
    store.selectedVariable = null
    store.selectedSubgraph = null
    store.selectedEdge = -1
    const savedView = tab.viewsByScope.get(store.scopeKey())
    if (savedView) {
      store.view = { ...savedView }
      return { restored: true }
    }
    store.view = { x: 0, y: 0, scale: 1 }
    return { restored: false }
  }
  store.exitChildRunToDepth = (depth) => {
    const targetDepth = Math.max(0, Math.min(depth, store.childRunStack.length))
    if (targetDepth === store.childRunStack.length) return { restored: true, unchanged: true }
    if (store.activeTab) {
      store.activeTab.viewsByScope ??= new Map()
      store.activeTab.viewsByScope.set(store.scopeKey(), { ...store.view })
    }
    store.childRunStack = store.childRunStack.slice(0, targetDepth)
    store.syncScope()
    store.setSelection([defaultSelectedNode(store.graph)])
    store.selectedVariable = null
    store.selectedSubgraph = null
    store.selectedEdge = -1
    const savedView = store.activeTab?.viewsByScope?.get(store.scopeKey())
    if (savedView) {
      store.view = { ...savedView }
      return { restored: true }
    }
    store.view = { x: 0, y: 0, scale: 1 }
    return { restored: false }
  }
  store.enterSubgraph = (sgId) => {
    const sg = store.getSubgraph(sgId)
    if (!sg) return false
    if (store.activeTab) {
      store.activeTab.viewsByScope ??= new Map()
      store.activeTab.viewsByScope.set(store.scopeKey(), { ...store.view })
    }
    const existingIdx = store.subgraphStack.indexOf(sgId)
    if (existingIdx >= 0) store.subgraphStack = store.subgraphStack.slice(0, existingIdx + 1)
    else store.subgraphStack = [...store.subgraphStack, sgId]
    store.syncScope()
    store.setSelection([defaultSelectedNode(store.graph)])
    store.selectedVariable = null
    store.selectedSubgraph = null
    store.selectedEdge = -1
    const savedView = store.activeTab?.viewsByScope?.get(store.scopeKey())
    if (savedView) {
      store.view = { ...savedView }
      return { restored: true }
    }
    store.view = { x: 0, y: 0, scale: 1 }
    return { restored: false }
  }
  store.exitToDepth = (depth) => {
    const targetDepth = Math.max(0, Math.min(depth, store.subgraphStack.length))
    if (targetDepth === store.subgraphStack.length) return { restored: true, unchanged: true }
    if (store.activeTab) {
      store.activeTab.viewsByScope ??= new Map()
      store.activeTab.viewsByScope.set(store.scopeKey(), { ...store.view })
    }
    store.subgraphStack = store.subgraphStack.slice(0, targetDepth)
    store.syncScope()
    store.setSelection([defaultSelectedNode(store.graph)])
    store.selectedVariable = null
    store.selectedSubgraph = null
    store.selectedEdge = -1
    const savedView = store.activeTab?.viewsByScope?.get(store.scopeKey())
    if (savedView) {
      store.view = { ...savedView }
      return { restored: true }
    }
    store.view = { x: 0, y: 0, scale: 1 }
    return { restored: false }
  }
  store.getNode = (id) => id ? store.graph?.nodes?.find((node) => node.id === id) : undefined
  store.setSelection = (ids) => {
    const list = [...new Set((ids ?? []).filter((id): id is string => Boolean(id && store.getNode(id))))]
    store.selectedNodes = new Set(list)
    store.selected = list[0] ?? null
  }
  store.getVariable = (id) => id ? (store.graph?.variables ?? []).find((variable) => variable.id === id) : undefined
  store.samePin = (a, b) => a?.nodeId === b?.nodeId && a?.pinId === b?.pinId
  store.sameEdge = (a, b) => store.samePin(a.from, b.from) && store.samePin(a.to, b.to)
  installGraphView(store)

  function findDeclaredPlugin(typeId: string) {
    const list = store.doc?.plugins ?? store.graph?.plugins
    if (!Array.isArray(list) || typeof typeId !== "string") return null
    return list.find((entry) =>
      (Array.isArray(entry?.nodeTypes) && entry.nodeTypes.includes(typeId))
      || (typeof entry?.namespace === "string" && entry.namespace && typeId.startsWith(entry.namespace + "."))
    ) ?? null
  }

  store.specOf = (node) => {
    const existing = node?.typeId ? registry[node.typeId] : undefined
    if (existing) return existing
    const typeId = node?.typeId ?? "unknown"
    return {
      id: typeId, label: node?.name || ("缺失节点 · " + typeId), mode: "action",
      style: "missing", glyph: "alert", width: 248, version: node?.version ?? 1,
      inputs: [], outputs: [], fields: [], defaults: {}, steps: [],
      missing: true, missingPlugin: findDeclaredPlugin(typeId),
    }
  }

  store.applyCatalog = (next) => {
    if (!next) return
    store.invalidateGraphPorts()
    const replaceObject = <T extends Record<string, unknown>>(target: T, source: T | undefined) => {
      for (const key of Object.keys(target)) delete target[key]
      Object.assign(target, source ?? {})
    }
    replaceObject(wireTypes, next.wireTypes)
    replaceObject(registry, next.registry)
    normalizeNodeDisplay(registry)
    replaceObject(variableTypes, next.variableTypes)
    categories.length = 0
    categories.push(...(next.categories ?? []))
    if (next.sdkVersion) store.sdkVersion = next.sdkVersion
  }

  store.isPinRenamed = (node, side, pinId) => Boolean(node?.pinLabels?.[side]?.[pinId])

  store.renameSubgraphPin = (sg, side, pinId, rawLabel) => {
    if (!sg) return false
    const listKey = side === "in" ? "inputs" : "outputs"
    const port = (sg[listKey] ?? []).find((p) => p.id === pinId)
    const next = String(rawLabel ?? "").trim()
    if (!port || !next || next === port.label) return false
    port.label = next
    return true
  }

  store.renameSubgraph = (sg, rawName) => {
    const next = String(rawName ?? "").trim()
    if (!sg || !next) return false
    sg.name = next
    for (const scope of [store.doc, ...(store.doc?.subgraphs ?? [])]) {
      if (!scope) continue
      for (const n of scope.nodes ?? []) {
        if (store.specOf(n).subgraphRole === "call" && n.config?.subgraphId === sg.id) {
          n.name = next
        }
      }
    }
    return true
  }

  store.renamePin = (node, side, pinId, rawLabel) => {
    if (!node || (side !== "in" && side !== "out")) return false
    const next = String(rawLabel ?? "").trim()
    if (side === "in") {
      const customPort = (node.custom ?? []).find((port) => port.id === pinId)
      if (customPort) {
        if (!next || next === customPort.label) return false
        customPort.label = next
        return true
      }
    } else {
      const customOutPort = (node.customOutputs ?? []).find((port) => port.id === pinId)
      if (customOutPort) {
        if (!next || next === customOutPort.label) return false
        customOutPort.label = next
        return true
      }
    }
    const spec = store.specOf(node)
    if (spec.subgraphRole) {
      const sg = spec.subgraphRole === "call"
        ? store.getSubgraph(String(node.config?.subgraphId ?? ""))
        : store.activeSubgraph
      if (sg) {
        const sgSide = spec.subgraphRole === "call"
          ? side
          : (spec.subgraphRole === "input" && side === "out" ? "in"
            : (spec.subgraphRole === "output" && side === "in" ? "out" : null))
        if (sgSide) {
          const listKey = sgSide === "in" ? "inputs" : "outputs"
          if ((sg[listKey] ?? []).some((p) => p.id === pinId)) {
            return store.renameSubgraphPin(sg, sgSide, pinId, next)
          }
        }
      }
    }
    const defaultLabel = store.defaultPinLabel(node, side, pinId)
    const prev = node.pinLabels?.[side]?.[pinId] ?? ""
    if (!next || next === defaultLabel) {
      if (!prev || !node.pinLabels?.[side]) return false
      delete node.pinLabels[side]![pinId]
      if (!Object.keys(node.pinLabels[side]!).length) delete node.pinLabels[side]
      if (!Object.keys(node.pinLabels).length) delete node.pinLabels
      return true
    }
    if (prev === next) return false
    node.pinLabels ??= {}
    node.pinLabels[side] ??= {}
    node.pinLabels[side]![pinId] = next
    return true
  }

  store.edgesAt = (ref) => {
    const end = ref.side === "in" ? "to" : "from"
    return (store.graph?.edges ?? []).filter((edge) => store.samePin(edge[end], ref))
  }

  store.nodeName = (node) => {
    const spec = store.specOf(node)
    const variable = spec.variableAccess ? store.getVariable(String(node.config.variableId ?? "")) : undefined
    if (variable) return spec.label + " · " + variable.name
    if (spec.subgraphRole === "call") {
      const sg = store.getSubgraph(String(node.config.subgraphId ?? ""))
      return sg?.name || node.name || spec.label
    }
    return node.name ?? spec.label
  }

  store.buildDraftPayload = () => ({
    activeId: store.activeTab?.id ?? null,
    tabs: store.tabs.map(({ id, graph, savedText, auditMode }) => ({
      id,
      graph,
      dirty: JSON.stringify(graph) !== savedText,
      auditMode: graph.locked === true ? true : auditMode === true,
    })),
  })

  store.flushDraftSave = () => {
    clearTimeout(draftTimer)
    const payload = store.buildDraftPayload()
    draftWriting = draftWriting.then(async () => {
      try {
        const ok = await bridge.saveDrafts(payload)
        store.draftStored = ok !== false
      } catch {
        store.draftStored = false
      }
      store.onSaveStateChange()
    })
    return draftWriting
  }

  store.saveGraph = (immediate = false) => {
    if (store.activeTab && store.doc) {
      store.activeTab.graph = store.doc
      store.activeTab.subgraphStack = [...store.subgraphStack]
    }
    void bridge.setDirtyState?.(store.tabs.some(store.dirty))
    store.onSaveStateChange()
    if (immediate) {
      void store.flushDraftSave()
      return
    }
    clearTimeout(draftTimer)
    draftTimer = setTimeout(() => { void store.flushDraftSave() }, 200)
  }

  store.syncHistory = () => {
    $<HTMLButtonElement>("undo").disabled = !store.activeTab || store.locked || !store.history?.length
    $<HTMLButtonElement>("redo").disabled = !store.activeTab || store.locked || !store.redoHistory?.length
  }

  store.checkpoint = (before = store.snapshotDoc(), tab = store.activeTab) => {
    if (!tab) return
    tab.history.push(before)
    if (tab.history.length > 50) tab.history.shift()
    tab.redoHistory.length = 0
    if (tab === store.activeTab) store.syncHistory()
  }

  store.readSession = async () => {
    const known = new Map(await bridge.locations())
    const hydrate = async (session: Record<string, unknown> | null | undefined) => {
      const tabs: StudioTab[] = []
      const rawTabs = Array.isArray(session?.tabs) ? (session!.tabs as Array<Record<string, unknown>>) : []
      for (const entry of rawTabs) {
        const id = String(entry.id ?? "")
        if (!/^[a-f0-9-]{36}$/.test(id) || tabs.some((tab) => tab.id === id)) continue
        try {
          const graph = await bridge.validate(entry.graph as BlueprintDoc)
          tabs.push(makeTab(graph, { id, dirty: entry.dirty, auditMode: entry.auditMode, ...known.get(id) }))
        } catch {}
      }
      return tabs.length ? { tabs, activeId: (session?.activeId as string | null) ?? null } : null
    }
    try {
      const stored = await bridge.loadDrafts?.()
      const restored = await hydrate(stored)
      if (restored) return restored
    } catch {}
    return { tabs: [], activeId: null }
  }

  store.canRunNode = (node) => {
    if (store.isChildRunView || !node) return false
    const spec = store.specOf(node)
    return Boolean(spec && !spec.missing && !spec.entry && !spec.subgraphRole && !spec.workflowRole && spec.mode !== "control")
  }

  store.canEditNodeConfig = (node) => {
    if (store.isChildRunView || !node) return false
    const spec = store.specOf(node)
    if (!spec || spec.missing) return false
    if (!store.locked) return true
    return spec.editableWhenLocked === true
  }

  store.hasTriggers = (tab = store.activeTab) => {
    return Boolean(tab?.graph?.nodes?.some((node) => Boolean(store.specOf(node)?.trigger)))
  }

  store.canPinNode = (node) => {
    if (!node || !store.canRunNode(node)) return false
    return store.pins(node, "out").some((port) => port.type !== "Exec")
  }

  store.tabCacheKey = (tab = store.activeTab) => {
    if (!tab) return ""
    return tab.file ? "file:" + tab.file : "tab:" + tab.id
  }

  store.pinKey = (nodeId, scopeId = store.scopeKey()) => (scopeId ? scopeId + "\0" + nodeId : nodeId)

  store.getPinnedOutput = (nodeId, tab = store.activeTab, scopeId = store.scopeKey()) => {
    return tab?.pinnedOutputs?.get(store.pinKey(nodeId, scopeId)) ?? null
  }

  store.isNodePinned = (nodeId, tab = store.activeTab, scopeId = store.scopeKey()) => {
    return Boolean(store.getPinnedOutput(nodeId, tab, scopeId))
  }

  store.pinnedCount = (tab = store.activeTab) => tab?.pinnedOutputs?.size ?? 0

  store.serializePins = (tab = store.activeTab) => {
    if (!tab?.pinnedOutputs?.size) return null
    const out: Record<string, PinnedOutput> = {}
    for (const [key, entry] of tab.pinnedOutputs.entries()) out[key] = structuredClone(entry)
    return out
  }

  store.persistTabRunCache = (tab = store.activeTab) => {
    if (!tab || !bridge.saveRunCache) return
    const key = store.tabCacheKey(tab)
    if (!key) return
    const serializedRuns = []
    for (const [runKey, record] of tab.nodeRuns.entries()) {
      if (!record?.latest) continue
      serializedRuns.push({
        key: runKey,
        latest: structuredClone(record.latest),
        history: record.history.slice(-8).map((entry) => structuredClone(entry)),
      })
    }
    const payload = {
      pins: store.serializePins(tab) ?? {},
      nodeRuns: serializedRuns,
      replayHistory: (tab.replayHistory ?? []).slice(-40).map((item) => structuredClone(item)),
    }
    void Promise.resolve(bridge.saveRunCache(key, payload)).catch(() => {})
  }

  store.restoreTabRunCache = async (tab) => {
    if (!tab || !bridge.loadRunCache || tab._runCacheLoaded) return false
    tab._runCacheLoaded = true
    const key = store.tabCacheKey(tab)
    if (!key) return false
    let cached: Record<string, unknown> | null
    try { cached = await bridge.loadRunCache(key) } catch { return false }
    if (!cached || typeof cached !== "object") return false
    let changed = false
    const nodeExists = (nodeId: string, scopeId: string) => {
      const scope = scopeId
        ? (tab.graph.subgraphs ?? []).find((sg) => sg.id === scopeId)
        : tab.graph
      return Boolean(scope?.nodes?.some((n) => n.id === nodeId))
    }
    if (!tab.nodeRuns.size && Array.isArray(cached.nodeRuns)) {
      for (const item of cached.nodeRuns as Array<{ key?: string; latest?: NodeActivation; history?: NodeActivation[] }>) {
        if (!item?.key || !item?.latest) continue
        const scopeId = item.latest.subgraphId ?? ""
        const nodeId = item.latest.replaySnapshot?.nodeId || (scopeId ? item.key.slice(scopeId.length + 1) : item.key)
        if (!nodeExists(nodeId, scopeId)) continue
        const history = Array.isArray(item.history) && item.history.length ? item.history : [item.latest]
        tab.nodeRuns.set(item.key, { latest: item.latest, history, selectedActivation: null })
        changed = true
      }
    }
    if (!tab.replayHistory.length && Array.isArray(cached.replayHistory)) {
      tab.replayHistory = (cached.replayHistory as Array<{ runId: string; entry: NodeActivation }>).slice(-40)
      changed = true
    }
    if (cached.pins && typeof cached.pins === "object") {
      for (const [pinKey, rawEntry] of Object.entries(cached.pins as Record<string, PinnedOutput>)) {
        if (!rawEntry || typeof rawEntry !== "object") continue
        const scopeId = rawEntry.subgraphId ?? ""
        const nodeId = rawEntry.nodeId ?? (scopeId ? pinKey.slice(scopeId.length + 1) : pinKey)
        if (!nodeExists(nodeId, scopeId)) continue
        tab.pinnedOutputs.set(pinKey, rawEntry)
        changed = true
      }
    }
    return changed
  }

  store.pinNodeOutput = (nodeId, activation = store.getNodeActivation(nodeId), tab = store.activeTab, scopeId = store.scopeKey()) => {
    if (!tab) return { ok: false, reason: "该节点不支持锁定输出" }
    const scope = scopeId ? (tab.graph.subgraphs ?? []).find((sg) => sg.id === scopeId) : tab.graph
    const node = scope?.nodes?.find((n) => n.id === nodeId)
    if (!node || !store.canPinNode(node)) return { ok: false, reason: "该节点不支持锁定输出" }
    const values = activation?.replaySnapshot?.outputValues
    if (!values || typeof values !== "object" || !Object.keys(values).length) {
      return { ok: false, reason: "请先至少运行一次该节点，再锁定其输出" }
    }
    const key = store.pinKey(nodeId, scopeId)
    tab.pinnedOutputs.set(key, {
      nodeId,
      subgraphId: scopeId,
      typeId: node.typeId,
      version: node.version ?? 1,
      outputs: structuredClone(values),
      next: activation?.replaySnapshot?.outputNext ?? undefined,
      previews: activation?.outputs ? structuredClone(activation.outputs) : {},
      pinnedAt: Date.now(),
    })
    store.persistTabRunCache(tab)
    return { ok: true }
  }

  store.unpinNodeOutput = (nodeId, tab = store.activeTab, scopeId = store.scopeKey()) => {
    const removed = tab?.pinnedOutputs?.delete(store.pinKey(nodeId, scopeId)) ?? false
    if (removed) store.persistTabRunCache(tab)
    return removed
  }

  store.clearAllPins = (tab = store.activeTab) => {
    const count = tab?.pinnedOutputs?.size ?? 0
    if (!count || !tab) return 0
    tab.pinnedOutputs.clear()
    store.persistTabRunCache(tab)
    return count
  }

  store.getNodeActivation = (nodeId, tab = store.activeTab, scopeId = store.scopeKey()) => {
    const record = store.nodeRun(nodeId, scopeId, tab)
    if (!record) return null
    if (record.selectedActivation) {
      const found = record.history.find((item) => item.activationId === record.selectedActivation)
      if (found) return found
    }
    return record.latest
  }

  store.getProviderModels = (providerId, authModeOverride) => {
    const p = store.settingsSnapshot?.providers?.[providerId]
    const cliMode = p?.cliAuth?.mode ?? null
    const mode = cliMode ? (authModeOverride ?? p?.authMode ?? "api-key") : "api-key"
    const key = providerId + ":" + mode
    const cached = store.dynamicModels.get(key)
    if (Array.isArray(cached) && cached.length) return cached
    const base = cliMode && mode === cliMode ? p?.cliModels : p?.models
    return Array.isArray(base) ? base : []
  }

  store.refreshProviderModels = async (providerId, authModeOverride) => {
    const p = store.settingsSnapshot?.providers?.[providerId]
    const cliMode = p?.cliAuth?.mode ?? null
    const mode = cliMode ? (authModeOverride ?? p?.authMode ?? "api-key") : "api-key"
    const res = await bridge.listModels?.(providerId, mode)
    if (res?.models?.length) store.dynamicModels.set(providerId + ":" + mode, res.models)
    return res ?? { ok: false, models: store.getProviderModels(providerId, mode), message: "无法刷新模型列表" }
  }

  return store
}
