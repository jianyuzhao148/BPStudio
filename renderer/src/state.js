"use strict"
import { $, escapeHtml } from "./icons.js"

const storageKey = "blueprint-desktop.project.v1"
const sessionKey = "blueprint-desktop.tabs.v1"

const initialPositions = {
  start: [0, 0], reference: [0, 112], actual: [0, 372],
  list: [243, 245], agent: [456, 91], write: [706, 279],
}
const compactPositions = {
  start: [0, 0], reference: [0, 112], actual: [0, 356],
  list: [204, 75], agent: [204, 248], write: [204, 555],
}
const legacyPositions = [
  { start: [0, 26], reference: [0, 191], actual: [0, 365], list: [243, 252], agent: [456, 91], write: [706, 279] },
  { start: [0, 26], reference: [0, 191], actual: [0, 338], list: [243, 252], agent: [456, 91], write: [706, 279] },
  { start: [0, 0], reference: [0, 110], actual: [0, 245], list: [181, 75], agent: [181, 220], write: [0, 380] },
  { start: [0, 0], reference: [0, 103], actual: [0, 228], list: [181, 64], agent: [181, 192], write: [0, 338] },
]

export function createStore(bridge, catalogData, portsSdk) {
  const { wireTypes, registry, categories, variableTypes } = catalogData

  const wireClass = (type) => {
    if (wireTypes[type]?.[0]) return "wire-type-" + wireTypes[type][0]
    const inner = portsSdk.elementType(type)
    if (inner && wireTypes[inner]?.[0]) return "wire-type-" + wireTypes[inner][0]
    return "wire-type-any"
  }

  const tag = (type) => '<span class="tag ' + wireClass(type) + '">' + escapeHtml(type) + '</span>'
  const pin = (id, label, type, multiple) => ({ id, label, type, ...(multiple === undefined ? {} : { multiple }) })

  function graphNode(id, typeId, x, y, config, name) {
    const def = registry[typeId]
    return { id, typeId, version: def.version ?? 1, x, y, config: { ...structuredClone(def.defaults ?? {}), ...config }, name, custom: [] }
  }

  function connection(from, out, to, input) {
    return { from: { nodeId: from, pinId: out }, to: { nodeId: to, pinId: input } }
  }

  function example() {
    const layout = window.innerWidth < 580 ? compactPositions : initialPositions
    return {
      formatVersion: 1,
      demo: true,
      name: "截图对比",
      variables: [],
      nodes: [
        graphNode("start", "flow.start", ...layout.start),
        graphNode("reference", "file.image", ...layout.reference, { filename: "design.png" }, "设计图"),
        graphNode("actual", "file.image", ...layout.actual, { filename: "runtime.png" }, "运行截图"),
        graphNode("list", "data.list", ...layout.list),
        graphNode("agent", "ai.agent", ...layout.agent, {
          agentId: "agent-codex",
          agentName: "Codex 代码助手",
          provider: "codex",
          prompt: "比较设计图与运行截图，列出明显的布局、字号和颜色差异，并给出修改建议。",
        }),
        graphNode("write", "file.write", ...layout.write),
      ],
      edges: [
        connection("start", "done", "agent", "in"),
        connection("reference", "image", "list", "images"),
        connection("actual", "image", "list", "images"),
        connection("list", "items", "agent", "images"),
        connection("agent", "done", "write", "in"),
        connection("agent", "response", "write", "text"),
      ],
    }
  }

  function adaptExampleLayout(graph) {
    const isCompact = window.innerWidth < 580
    const expected = isCompact ? initialPositions : compactPositions
    const next = isCompact ? compactPositions : initialPositions
    if (graph.nodes.length !== 6 || ![expected, ...legacyPositions].some((layout) =>
      graph.nodes.every((node) => layout[node.id]?.[0] === node.x && layout[node.id]?.[1] === node.y))) return
    for (const node of graph.nodes) [node.x, node.y] = next[node.id]
  }

  function defaultSelectedNode(graph) {
    const nonEntry = graph.nodes.find((node) => registry[node.typeId]?.mode === "action" && !registry[node.typeId]?.entry)
    return nonEntry?.id ?? graph.nodes[0]?.id ?? null
  }

  function makeTab(graph, options = {}) {
    graph.subgraphs ??= []
    graph.variables ??= []
    graph.comments ??= []
    return {
      id: options.id ?? crypto.randomUUID(),
      graph,
      file: options.file,
      workspace: options.workspace,
      savedText: options.dirty ? null : JSON.stringify(graph),
      selected: defaultSelectedNode(graph),
      selectedVariable: null,
      selectedSubgraph: null,
      selectedEdge: -1,
      subgraphStack: [],
      viewsByScope: new Map(),
      inspectorTab: "properties",
      view: null,
      history: [],
      redoHistory: [],
      replayHistory: [],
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
    portsSdk,
    wireTypes,
    registry,
    categories,
    variableTypes,
    sdkVersion: catalogData.sdkVersion ?? "0.2.0",
    pluginStatus: null,
    settingsSnapshot: { agents: [], skills: [], mcpServers: [], providers: {}, comfy: {}, plugins: { allowExternal: false, trustedIds: [], disabledIds: [] } },
    dynamicModels: new Map(),
    tabs: [],
    activeTab: null,
    get locked() { return this.doc?.locked === true },
    doc: null,
    graph: null,
    subgraphStack: [],
    activeSubgraph: null,
    selected: null,
    selectedNodes: new Set(),
    selectedVariable: null,
    selectedSubgraph: null,
    selectedEdge: -1,
    snapGrid: true,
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
    example,
    adaptExampleLayout,
    defaultSelectedNode,
    makeTab,
    onSaveStateChange: () => {},
  }

  let toastTimer
  let draftTimer
  let draftWriting = Promise.resolve()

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
    for (const btn of document.querySelectorAll("[data-console-tab]")) {
      btn.setAttribute("aria-selected", String(btn.dataset.consoleTab === store.consoleTab))
    }
  }

  store.log = (message, level = "info", tab = store.activeTab) => {
    const labels = { info: "信息", good: "完成", warn: "警告", error: "错误" }
    const timestamp = new Intl.DateTimeFormat("zh-CN", { timeStyle: "medium", hour12: false }).format(new Date())
    const row = '<div class="log-row ' + (Object.hasOwn(labels, level) ? level : "info") + '"><span class="log-time">' + timestamp
      + '</span><span class="log-level">' + (labels[level] ?? labels.info) + '</span><span>' + escapeHtml(message) + '</span></div>'
    if (tab !== store.activeTab) {
      tab.logHtml += row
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
    tab.status = [label, mode]
    if (tab === store.activeTab) store.paintStatus(label, mode)
  }

  store.safe = (action) => async (...args) => {
    try { await action(...args) } catch (error) { store.toast(error.message); store.log(error.message, "error") }
  }

  store.dirty = (tab) => JSON.stringify(tab.graph) !== tab.savedText
  store.tabName = (tab) => tab.file ? tab.file.split(/[\\/]/).pop().replace(/(?:\.blueprint)?\.json$/i, "") : tab.graph.name ?? "未命名蓝图"
  store.snapshotDoc = () => JSON.stringify(store.doc)
  store.scopeKey = () => store.activeSubgraph?.id ?? ""
  store.nodeRunKey = (nodeId, scopeId = store.scopeKey()) => scopeId ? scopeId + "\0" + nodeId : nodeId
  store.edgeFlowKey = (from, to, scopeId = store.scopeKey()) =>
    (scopeId ? scopeId + "\0" : "") + from.nodeId + ":" + from.pinId + "->" + to.nodeId + ":" + to.pinId
  store.nodeRun = (nodeId, scopeId = store.scopeKey(), tab = store.activeTab) =>
    tab?.nodeRuns?.get(store.nodeRunKey(nodeId, scopeId)) ?? null
  store.edgeFlow = (from, to, scopeId = store.scopeKey(), tab = store.activeTab) =>
    tab?.edgeFlows?.get(store.edgeFlowKey(from, to, scopeId)) ?? null
  store.getSubgraph = (id) => (store.doc?.subgraphs ?? []).find((sg) => sg.id === id) ?? null
  store.syncScope = () => {
    if (!store.doc) return
    store.doc.subgraphs ??= []
    store.doc.variables ??= []
    store.doc.comments ??= []
    const validStack = []
    let active = null
    for (const id of store.subgraphStack ?? []) {
      const sg = store.getSubgraph(id)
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
    }
    if (store.selectedSubgraph && !store.getSubgraph(store.selectedSubgraph)) {
      store.selectedSubgraph = null
    }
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
  store.getNode = (id) => store.graph.nodes.find((node) => node.id === id)
  store.setSelection = (ids) => {
    const list = [...new Set((ids ?? []).filter((id) => store.getNode(id)))]
    store.selectedNodes = new Set(list)
    store.selected = list[0] ?? null
  }
  store.getVariable = (id) => (store.graph.variables ?? []).find((variable) => variable.id === id)
  store.samePin = (a, b) => a?.nodeId === b?.nodeId && a?.pinId === b?.pinId
  store.sameEdge = (a, b) => store.samePin(a.from, b.from) && store.samePin(a.to, b.to)
  store.acceptsMultiple = (port, side) => portsSdk.acceptsMultiple(port, side)

  const EXEC_PIN_HINTS = new Set(["in", "done", "failed", "loop", "each", "approved", "rejected", "then", "else"])

  function findDeclaredPlugin(typeId) {
    const list = store.doc?.plugins ?? store.graph?.plugins
    if (!Array.isArray(list) || typeof typeId !== "string") return null
    return list.find((entry) =>
      (Array.isArray(entry?.nodeTypes) && entry.nodeTypes.includes(typeId))
      || (typeof entry?.namespace === "string" && entry.namespace && typeId.startsWith(entry.namespace + "."))
    ) ?? null
  }

  store.specOf = (node) => {
    const existing = registry[node?.typeId]
    if (existing) return existing
    const inMap = new Map()
    const outMap = new Map()
    for (const edge of store.graph?.edges ?? []) {
      if (edge?.to?.nodeId === node.id && !inMap.has(edge.to.pinId)) {
        const peer = store.getNode(edge.from?.nodeId)
        const peerOut = peer && registry[peer.typeId]?.outputs?.find((p) => p.id === edge.from.pinId)
        const isExec = peerOut?.type === "Exec" || (!peerOut && EXEC_PIN_HINTS.has(edge.to.pinId))
        inMap.set(edge.to.pinId, { id: edge.to.pinId, label: edge.to.pinId, type: isExec ? "Exec" : "Any", multiple: true })
      }
      if (edge?.from?.nodeId === node.id && !outMap.has(edge.from.pinId)) {
        const peer = store.getNode(edge.to?.nodeId)
        const peerIn = peer && registry[peer.typeId]?.inputs?.find((p) => p.id === edge.to.pinId)
        const isExec = peerIn?.type === "Exec" || (!peerIn && EXEC_PIN_HINTS.has(edge.from.pinId))
        outMap.set(edge.from.pinId, { id: edge.from.pinId, label: edge.from.pinId, type: isExec ? "Exec" : "Any", multiple: true })
      }
    }
    return {
      id: node?.typeId ?? "unknown",
      label: node?.name || ("缺失节点 · " + (node?.typeId ?? "unknown")),
      mode: "action",
      style: "missing",
      glyph: "alert",
      width: 248,
      version: node?.version ?? 1,
      inputs: [...inMap.values()],
      outputs: [...outMap.values()],
      fields: [],
      defaults: {},
      steps: [],
      dynamicInputs: false,
      missing: true,
      missingPlugin: findDeclaredPlugin(node?.typeId),
    }
  }

  store.applyCatalog = (next) => {
    if (!next) return
    const replaceObject = (target, source) => {
      for (const key of Object.keys(target)) delete target[key]
      Object.assign(target, source ?? {})
    }
    replaceObject(wireTypes, next.wireTypes)
    replaceObject(registry, next.registry)
    replaceObject(variableTypes, next.variableTypes)
    categories.length = 0
    categories.push(...(next.categories ?? []))
    if (next.sdkVersion) store.sdkVersion = next.sdkVersion
  }

  store.getBindings = (edgesOverride) => portsSdk.inferTypeBindings(
    { ...store.graph, subgraphs: store.doc?.subgraphs ?? [] },
    registry,
    edgesOverride,
    store.activeSubgraph,
  )

  store.pins = (node, side, bindings = store.getBindings()) => {
    const spec = store.specOf(node)
    const variable = store.getVariable(node.config.variableId)
    const subgraph = spec.subgraphRole === "call"
      ? store.getSubgraph(node.config.subgraphId)
      : (spec.subgraphRole ? store.activeSubgraph : null)
    return portsSdk.resolvePorts(node, spec, variable, bindings.get(node.id) ?? null, subgraph)[side]
  }

  store.getPort = (ref, side = ref.side, bindings = store.getBindings()) => {
    const node = store.getNode(ref.nodeId)
    return node && store.pins(node, side, bindings).find((port) => port.id === ref.pinId)
  }

  store.defaultPinLabel = (node, side, pinId, bindings = store.getBindings()) => {
    const spec = store.specOf(node)
    const variable = store.getVariable(node.config.variableId)
    const subgraph = spec.subgraphRole === "call"
      ? store.getSubgraph(node.config.subgraphId)
      : (spec.subgraphRole ? store.activeSubgraph : null)
    const baseNode = node.pinLabels ? { ...node, pinLabels: undefined } : node
    return portsSdk.resolvePorts(baseNode, spec, variable, bindings.get(node.id) ?? null, subgraph)[side]
      .find((port) => port.id === pinId)?.label ?? ""
  }

  store.isPinRenamed = (node, side, pinId) => Boolean(node?.pinLabels?.[side]?.[pinId])

  store.renameSubgraphPin = (sg, side, pinId, rawLabel) => {
    if (!sg) return false
    const listKey = side === "in" ? "inputs" : "outputs"
    const pin = (sg[listKey] ?? []).find((p) => p.id === pinId)
    const next = String(rawLabel ?? "").trim()
    if (!pin || !next || next === pin.label) return false
    pin.label = next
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
    }
    const spec = store.specOf(node)
    if (spec.subgraphRole) {
      const sg = spec.subgraphRole === "call"
        ? store.getSubgraph(node.config?.subgraphId)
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
      if (!prev) return false
      delete node.pinLabels[side][pinId]
      if (!Object.keys(node.pinLabels[side]).length) delete node.pinLabels[side]
      if (!Object.keys(node.pinLabels).length) delete node.pinLabels
      return true
    }
    if (prev === next) return false
    node.pinLabels ??= {}
    node.pinLabels[side] ??= {}
    node.pinLabels[side][pinId] = next
    return true
  }

  store.edgesAt = (ref) => {
    const end = ref.side === "in" ? "to" : "from"
    return store.graph.edges.filter((edge) => store.samePin(edge[end], ref))
  }

  store.nodeName = (node) => {
    const spec = store.specOf(node)
    const variable = spec.variableAccess && store.getVariable(node.config.variableId)
    if (variable) return spec.label + " · " + variable.name
    if (spec.subgraphRole === "call") {
      const sg = store.getSubgraph(node.config.subgraphId)
      return sg?.name || node.name || spec.label
    }
    return node.name ?? spec.label
  }

  store.buildDraftPayload = () => ({
    activeId: store.activeTab.id,
    tabs: store.tabs.map(({ id, graph, savedText }) => ({ id, graph, dirty: JSON.stringify(graph) !== savedText })),
  })

  store.flushDraftSave = () => {
    clearTimeout(draftTimer)
    const payload = store.buildDraftPayload()
    draftWriting = draftWriting.then(async () => {
      try {
        const ok = await bridge.saveDrafts(payload)
        store.draftStored = ok !== false
      } catch {
        try {
          localStorage.setItem(sessionKey, JSON.stringify(payload))
          store.draftStored = true
        } catch {
          store.draftStored = false
        }
      }
      store.onSaveStateChange()
    })
    return draftWriting
  }

  store.saveGraph = (immediate = false) => {
    store.activeTab.graph = store.doc
    store.activeTab.subgraphStack = [...store.subgraphStack]
    bridge.setDirtyState?.(store.tabs.some(store.dirty))
    store.onSaveStateChange()
    if (immediate) {
      store.flushDraftSave()
      return
    }
    clearTimeout(draftTimer)
    draftTimer = setTimeout(() => { store.flushDraftSave() }, 200)
  }

  store.syncHistory = () => {
    $("undo").disabled = store.locked || !store.history.length
    $("redo").disabled = store.locked || !store.redoHistory.length
  }

  store.checkpoint = (before = store.snapshotDoc(), tab = store.activeTab) => {
    tab.history.push(before)
    if (tab.history.length > 50) tab.history.shift()
    tab.redoHistory.length = 0
    if (tab === store.activeTab) store.syncHistory()
  }

  store.readSession = async () => {
    const known = new Map(await bridge.locations())
    const hydrate = async (session) => {
      const tabs = []
      for (const entry of session?.tabs ?? []) {
        if (!/^[a-f0-9-]{36}$/.test(entry.id) || tabs.some((tab) => tab.id === entry.id)) continue
        try {
          const graph = await bridge.validate(entry.graph)
          tabs.push(makeTab(graph, { id: entry.id, dirty: entry.dirty, ...known.get(entry.id) }))
        } catch {}
      }
      return tabs.length ? { tabs, activeId: session.activeId } : null
    }
    try {
      const stored = await bridge.loadDrafts?.()
      const restored = await hydrate(stored)
      if (restored) return restored
    } catch {}
    try {
      const legacySession = JSON.parse(localStorage.getItem(sessionKey))
      const restored = await hydrate(legacySession)
      if (restored) {
        try { localStorage.removeItem(sessionKey) } catch {}
        return restored
      }
    } catch {}
    try {
      const json = JSON.parse(localStorage.getItem(storageKey))
      if (json) {
        const doc = await bridge.validate(json)
        if (doc.locked !== true) adaptExampleLayout(doc)
        try { localStorage.removeItem(storageKey) } catch {}
        return { tabs: [makeTab(doc, { dirty: true })] }
      }
    } catch {}
    return { tabs: [makeTab(example())] }
  }

  store.canRunNode = (node) => {
    const spec = store.specOf(node)
    return spec && !spec.missing && !spec.entry && !spec.subgraphRole && spec.mode !== "control"
  }

  store.canPinNode = (node) => {
    if (!store.canRunNode(node)) return false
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
    const out = {}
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
    let cached
    try { cached = await bridge.loadRunCache(key) } catch { return false }
    if (!cached || typeof cached !== "object") return false
    let changed = false
    const nodeExists = (nodeId, scopeId) => {
      const scope = scopeId
        ? (tab.graph.subgraphs ?? []).find((sg) => sg.id === scopeId)
        : tab.graph
      return Boolean(scope?.nodes?.some((n) => n.id === nodeId))
    }
    if (!tab.nodeRuns.size && Array.isArray(cached.nodeRuns)) {
      for (const item of cached.nodeRuns) {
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
      tab.replayHistory = cached.replayHistory.slice(-40)
      changed = true
    }
    if (cached.pins && typeof cached.pins === "object") {
      for (const [pinKey, entry] of Object.entries(cached.pins)) {
        if (!entry || typeof entry !== "object") continue
        const scopeId = entry.subgraphId ?? ""
        const nodeId = entry.nodeId ?? (scopeId ? pinKey.slice(scopeId.length + 1) : pinKey)
        if (!nodeExists(nodeId, scopeId)) continue
        tab.pinnedOutputs.set(pinKey, entry)
        changed = true
      }
    }
    return changed
  }

  store.pinNodeOutput = (nodeId, activation = store.getNodeActivation(nodeId), tab = store.activeTab, scopeId = store.scopeKey()) => {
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
      next: activation.replaySnapshot.outputNext ?? undefined,
      previews: activation.outputs ? structuredClone(activation.outputs) : {},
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
    if (!count) return 0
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
    const isDualAuth = providerId === "codex" || providerId === "gemini"
    const mode = isDualAuth ? (authModeOverride ?? p?.authMode ?? "api-key") : "api-key"
    const key = providerId + ":" + mode
    const cached = store.dynamicModels.get(key)
    if (Array.isArray(cached) && cached.length) return cached
    const isCliMode = (providerId === "codex" && mode === "codex-cli") || (providerId === "gemini" && mode === "antigravity-cli")
    const base = isCliMode ? p?.cliModels : p?.models
    return Array.isArray(base) ? base : []
  }

  store.refreshProviderModels = async (providerId, authModeOverride) => {
    const p = store.settingsSnapshot?.providers?.[providerId]
    const isDualAuth = providerId === "codex" || providerId === "gemini"
    const mode = isDualAuth ? (authModeOverride ?? p?.authMode ?? "api-key") : "api-key"
    const res = await bridge.listModels?.(providerId, mode)
    if (res?.models?.length) store.dynamicModels.set(providerId + ":" + mode, res.models)
    return res ?? { ok: false, models: store.getProviderModels(providerId, mode), message: "无法刷新模型列表" }
  }

  return store
}
