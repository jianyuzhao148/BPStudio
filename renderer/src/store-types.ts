import type {
  ActiveRunEntry,
  ActiveView,
  AuditResult,
  AuditSummary,
  AuditTier,
  BinaryPreviewPayload,
  BlueprintDoc,
  CaptureGraphEdit,
  CatalogPayload,
  ChildRunRecord,
  CollapseSubgraphResult,
  CommentBox,
  CompatiblePin,
  ConnectionChange,
  ConnectionPlan,
  ConsoleTab,
  DiagnosticIssue,
  Edge,
  EdgeFlowState,
  EditorPin,
  EditorPorts,
  FormatScriptResult,
  GraphScope,
  InspectorTab,
  LibraryTab,
  LiveTask,
  LogLevel,
  ModelOption,
  NodeActivation,
  NodeInstance,
  NodeRunRecord,
  NodeSpec,
  PauseRequest,
  PinRef,
  PinnedOutput,
  PluginStatusSnapshot,
  PortSide,
  PortSpec,
  ResumeDecision,
  SettingsSnapshot,
  StudioTab,
  SubgraphDef,
  VariableDef,
  ViewTransform,
  WatchState,
} from "./types"

export interface BlueprintBridge {
  platform?: string
  transport?: string
  catalog: () => Promise<CatalogPayload>
  evolution: (tabId: string, task: string, request: Record<string, unknown>) => Promise<unknown>
  graphPorts: (
    doc: BlueprintDoc,
    subgraphId?: string | null,
    tabId?: string | null,
    snapshotFile?: string | null,
  ) => Promise<EditorPorts>
  planConnections: (
    doc: BlueprintDoc,
    subgraphId: string | undefined,
    changes: ConnectionChange[],
  ) => Promise<ConnectionPlan>
  compatiblePins: (
    doc: BlueprintDoc,
    subgraphId: string | undefined,
    origin: PinRef & { side: PortSide },
  ) => Promise<CompatiblePin[]>
  layoutGraph: (
    doc: BlueprintDoc,
    subgraphId: string | undefined,
    selectedIds: string[],
    sizes: Record<string, { width: number; height: number }>,
  ) => Promise<Record<string, [number, number]>>
  collapseSubgraph: (
    doc: BlueprintDoc,
    subgraphId: string | undefined,
    selectedIds: string[],
    name?: string,
  ) => Promise<CollapseSubgraphResult>
  validate: (doc: BlueprintDoc) => Promise<BlueprintDoc>
  diagnose: (doc: BlueprintDoc, tabId?: string | null) => Promise<DiagnosticIssue[]>
  formatScript: (doc: BlueprintDoc, options?: Record<string, unknown>) => Promise<FormatScriptResult>
  inspectNode: (typeId: string, config: Record<string, unknown>, context?: Record<string, unknown>) => Promise<unknown>
  plugins: () => Promise<PluginStatusSnapshot>
  updatePluginPolicy: (patch: Record<string, unknown>) => Promise<{ status?: PluginStatusSnapshot; catalog?: CatalogPayload }>
  reloadPlugins: () => Promise<{ status?: PluginStatusSnapshot; catalog?: CatalogPayload }>
  pickPluginDir: (defaultPath?: string) => Promise<string | null>
  openPluginDir: () => Promise<boolean | { ok?: boolean; message?: string }>
  probeService: (kind: string, id: string, tabId?: string | null) => Promise<Record<string, unknown>>
  loginProvider: (providerId: string, options?: Record<string, unknown>) => Promise<Record<string, unknown>>
  listModels?: (providerId: string, authMode?: string) => Promise<{ ok?: boolean; models?: ModelOption[]; message?: string }>
  readMediaPreview: (tabId: string | null | undefined, filePath: string) => Promise<string | null>
  readBinaryPreview: (tabId: string | null | undefined, filePath: string, pluginId: string) => Promise<BinaryPreviewPayload | null>
  pluginPreview: (pluginId: string) => Promise<string>
  locations: () => Promise<Array<[string, { file?: string; workspace?: string; diskDigest?: string; revision?: number }]>>
  open: (tabId: string) => Promise<Record<string, unknown> | null>
  openBlueprintPath: (
    tabId: string,
    filePath: string,
    fallbackDoc?: BlueprintDoc | null,
    sourceTabId?: string | null,
  ) => Promise<Record<string, unknown>>
  recentFiles: () => Promise<Array<{ id: string; name: string; file?: string; detail?: string; [key: string]: unknown }>>
  openRecent: (tabId: string, id: string) => Promise<Record<string, unknown> | null>
  save: (tabId: string, doc: BlueprintDoc, saveAs?: boolean, options?: Record<string, unknown>) => Promise<Record<string, unknown> | null>
  reloadTab: (tabId: string) => Promise<Record<string, unknown> | null>
  syncTabFiles: (tabIds: string[]) => Promise<Record<string, unknown>[]>
  acknowledgeTabSync: (tabId: string, diskDigest?: string | null, revision?: number | null) => Promise<unknown>
  onDocumentChange?: (handler: (payload: Record<string, unknown>) => void) => void
  revealTabFile: (tabId: string) => Promise<{ ok?: boolean; message?: string } | void>
  file: (tabId: string) => Promise<string | null>
  pickJson: (tabId: string | null | undefined, title?: string) => Promise<Record<string, unknown> | null>
  dropFiles: (tabId: string | null | undefined, files: File[], options?: Record<string, unknown>) => Promise<Record<string, unknown>>
  pickImportFiles: (tabId: string | null | undefined) => Promise<Record<string, unknown> | null>
  forget: (tabId: string) => Promise<unknown>
  settings: () => Promise<SettingsSnapshot>
  saveSettings: (patch: Record<string, unknown>) => Promise<SettingsSnapshot>
  loadDrafts?: () => Promise<Record<string, unknown> | null>
  saveDrafts: (payload: Record<string, unknown>) => Promise<boolean>
  runHistory?: () => Promise<Record<string, unknown>[]>
  recordRun?: (entry: Record<string, unknown>) => Promise<unknown>
  loadRunCache?: (cacheKey: string) => Promise<Record<string, unknown> | null>
  saveRunCache?: (cacheKey: string, payload: Record<string, unknown>) => Promise<unknown>
  setDirtyState?: (dirty: boolean) => Promise<unknown>
  allowClose?: () => Promise<unknown>
  hideToTray?: () => Promise<unknown>
  onBeforeClose?: (handler: (runs: number, watchers: number) => void) => void
  run: (
    tabId: string,
    doc: BlueprintDoc,
    id: string,
    singleNode?: Record<string, unknown> | null,
    pinnedOutputs?: Record<string, PinnedOutput> | null,
    trigger?: Record<string, unknown> | null,
  ) => Promise<boolean>
  stop: (id: string) => Promise<unknown>
  resume: (id: string, decision: ResumeDecision) => Promise<unknown>
  onEvent: (handler: (event: Record<string, unknown>) => void) => void
  startWatch: (tabId: string, doc: BlueprintDoc) => Promise<WatchState>
  stopWatch: (tabId: string) => Promise<WatchState>
  onTriggerEvent: (handler: (event: Record<string, unknown>) => void) => void
  liveTasks?: () => Promise<LiveTask[]>
  onLiveTasks?: (handler: (tasks: LiveTask[]) => void) => void
  stopLiveTask?: (taskId: string) => Promise<unknown>
  onTask?: (handler: (task: { requestId: string; payload: Record<string, unknown> }) => void) => Promise<void> | void
  finishTask?: (requestId: string, result: { ok: boolean; result?: unknown; error?: string }) => Promise<void> | void
}

export interface ClipboardData {
  nodes: NodeInstance[]
  edges: Edge[]
  pasteCount?: number
  lastPasteAnchor?: { x: number; y: number } | null
}

export interface WireChoice {
  key: string
  pinId: string
  label: string
  searchText: string
}

export interface WireMenuState {
  origin?: PinRef & { side: PortSide }
  choices?: WireChoice[]
  variableId?: string
  point?: { x: number; y: number }
  [key: string]: unknown
}

export interface DropTargetState {
  node: NodeInstance
  card: HTMLElement
  rules: { extensions: Set<string>; hasMatchJson: boolean; fallback: boolean }
  excludedFields: string[]
}

export type CanvasDragState =
  | { kind: "pan"; rightClick?: boolean; rightClickCardId?: string | null; x: number; y: number; baseX: number; baseY: number; pointer: number; moved?: boolean }
  | { kind: "wire"; edge: Edge | null; origin: PinRef & { side: PortSide }; moving: Edge[]; alt: boolean; lastVx: number; lastVy: number; x: number; y: number; pointer: number; moved?: boolean; hoverPort?: HTMLElement | null; dropPlan?: ConnectionPlan | null }
  | { kind: "nodes"; targets: Array<{ node: NodeInstance; baseX: number; baseY: number }>; collapseToNodeId: string | null; startWorld: { x: number; y: number }; lastVx: number; lastVy: number; before: string; x: number; y: number; pointer: number; moved?: boolean }
  | { kind: "marquee"; mode: "add" | "toggle" | "replace"; baseSelection: Set<string>; anchorWorld: { x: number; y: number }; sizes: Map<string, { width: number; height: number }>; lastVx: number; lastVy: number; x: number; y: number; pointer: number; moved?: boolean }
  | { kind: "comment-move"; comment: CommentBox; insideNodes: Array<{ node: NodeInstance; baseX: number; baseY: number }>; before: string; x: number; y: number; baseX: number; baseY: number; pointer: number; moved?: boolean }
  | { kind: "comment-resize"; comment: CommentBox; before: string; x: number; y: number; baseW: number; baseH: number; pointer: number; moved?: boolean }

export interface StudioStore {
  bridge: BlueprintBridge
  wireTypes: Record<string, [string, ...string[]]>
  registry: Record<string, NodeSpec>
  categories: Array<[string, string[]]>
  variableTypes: Record<string, { label?: string; defaultValue?: unknown; editor?: string; initial?: unknown; [key: string]: unknown }>
  sdkVersion: string
  pluginStatus: PluginStatusSnapshot | null
  settingsSnapshot: SettingsSnapshot
  dynamicModels: Map<string, ModelOption[]>
  tabs: StudioTab[]
  activeTab: StudioTab | null
  activeView: ActiveView
  externalLiveTasks: LiveTask[]
  readonly isChildRunView: boolean
  readonly locked: boolean
  doc: BlueprintDoc | null
  graph: GraphScope | null
  subgraphStack: string[]
  activeSubgraph: SubgraphDef | null
  childRunStack: string[]
  activeChildRun: ChildRunRecord | null
  selected: string | null
  selectedNodes: Set<string>
  selectedVariable: string | null
  selectedSubgraph: string | null
  selectedEdge: number
  snapGrid: boolean
  auditMode: boolean
  autoHideWires: boolean
  libraryOpen: boolean
  auditFilterTier: AuditTier | null
  hoveredNodeId: string | null
  expandedPinNodes: Set<string>
  expandedBundles: Set<string>
  clipboard: ClipboardData | null
  inspectorTab: InspectorTab
  libraryTab: LibraryTab
  pendingPort: (PinRef & { side: PortSide }) | null
  pointerWorld: { x: number; y: number } | null
  drag: CanvasDragState | null
  wireMenu: WireMenuState | null
  dropTarget: HTMLElement | null
  runsByTab: Map<string, Set<string>>
  runsById: Map<string, ActiveRunEntry>
  runHistory: Record<string, unknown>[]
  activePause: PauseRequest | null
  nodeRuns: Map<string, NodeRunRecord>
  edgeFlows: Map<string, EdgeFlowState>
  view: ViewTransform
  history: string[]
  redoHistory: string[]
  draftStored: boolean
  consoleTab: ConsoleTab
  consoleOpen: boolean
  wireClass: (type: string | undefined) => string
  tag: (type: string) => string
  pin: (id: string, label: string, type: string, multiple?: boolean) => PortSpec
  graphNode: (id: string, typeId: string, x: number, y: number, config?: Record<string, unknown>, name?: string) => NodeInstance
  connection: (from: string, out: string, to: string, input: string) => Edge
  defaultSelectedNode: (graph: GraphScope | null) => string | null
  makeTab: (graph: BlueprintDoc, options?: Record<string, unknown>) => StudioTab
  onSaveStateChange: () => void
  onGraphPortsChanged?: () => void
  toast: (message: string) => void
  showConsole: (open: boolean, tabName?: ConsoleTab) => void
  log: (message: string, level?: LogLevel | string, tab?: StudioTab | null) => void
  paintStatus: (label: string, mode: string) => void
  status: (label: string, mode?: string, tab?: StudioTab | null) => void
  safe: <A extends unknown[]>(action: (...args: A) => Promise<void> | void) => (...args: A) => Promise<void>
  activeRunsForTab: (tabId: string) => ActiveRunEntry[]
  isTabRunning: (tabId: string) => boolean
  getPrimaryTabRun: (tab?: StudioTab | null) => ActiveRunEntry | null
  dirty: (tab: StudioTab) => boolean
  tabName: (tab: StudioTab) => string
  snapshotDoc: () => string
  scopeKey: () => string
  nodeRunKey: (nodeId: string, scopeId?: string) => string
  edgeFlowKey: (from: PinRef, to: PinRef, scopeId?: string) => string
  nodeRun: (nodeId: string, scopeId?: string, tab?: StudioTab | null) => NodeRunRecord | null
  edgeFlow: (from: PinRef, to: PinRef, scopeId?: string, tab?: StudioTab | null) => EdgeFlowState | null
  getSubgraph: (id: string | null | undefined) => SubgraphDef | null
  syncScope: () => void
  enterChildRun: (callId: string, focusNodeId?: string) => false | { restored: boolean }
  exitChildRunToDepth: (depth: number) => { restored: boolean; unchanged?: boolean }
  enterSubgraph: (sgId: string) => false | { restored: boolean }
  exitToDepth: (depth: number) => { restored: boolean; unchanged?: boolean }
  getNode: (id: string | null | undefined) => NodeInstance | undefined
  setSelection: (ids: Array<string | null | undefined>) => void
  getVariable: (id: string | null | undefined) => VariableDef | undefined
  samePin: (a: PinRef | null | undefined, b: PinRef | null | undefined) => boolean
  sameEdge: (a: Edge, b: Edge) => boolean
  specOf: (node: NodeInstance | null | undefined) => NodeSpec
  applyCatalog: (next: CatalogPayload | null | undefined) => void
  isPinRenamed: (node: NodeInstance | null | undefined, side: PortSide, pinId: string) => boolean
  renameSubgraphPin: (sg: SubgraphDef | null | undefined, side: PortSide, pinId: string, rawLabel: string) => boolean
  renameSubgraph: (sg: SubgraphDef | null | undefined, rawName: string) => boolean
  renamePin: (node: NodeInstance | null | undefined, side: PortSide, pinId: string, rawLabel: string) => boolean
  edgesAt: (ref: PinRef & { side: PortSide }) => Edge[]
  nodeName: (node: NodeInstance) => string
  buildDraftPayload: () => Record<string, unknown>
  flushDraftSave: () => Promise<void>
  saveGraph: (immediate?: boolean) => void
  syncHistory: () => void
  checkpoint: (before?: string, tab?: StudioTab | null) => void
  readSession: () => Promise<{ tabs: StudioTab[]; activeId: string | null }>
  canRunNode: (node: NodeInstance | null | undefined) => boolean
  canEditNodeConfig: (node: NodeInstance | null | undefined) => boolean
  hasTriggers: (tab?: StudioTab | null) => boolean
  canPinNode: (node: NodeInstance | null | undefined) => boolean
  tabCacheKey: (tab?: StudioTab | null) => string
  pinKey: (nodeId: string, scopeId?: string) => string
  getPinnedOutput: (nodeId: string, tab?: StudioTab | null, scopeId?: string) => PinnedOutput | null
  isNodePinned: (nodeId: string, tab?: StudioTab | null, scopeId?: string) => boolean
  pinnedCount: (tab?: StudioTab | null) => number
  serializePins: (tab?: StudioTab | null) => Record<string, PinnedOutput> | null
  persistTabRunCache: (tab?: StudioTab | null) => void
  restoreTabRunCache: (tab: StudioTab | null | undefined) => Promise<boolean>
  pinNodeOutput: (
    nodeId: string,
    activation?: NodeActivation | null,
    tab?: StudioTab | null,
    scopeId?: string,
  ) => { ok: boolean; reason?: string }
  unpinNodeOutput: (nodeId: string, tab?: StudioTab | null, scopeId?: string) => boolean
  clearAllPins: (tab?: StudioTab | null) => number
  getNodeActivation: (nodeId: string, tab?: StudioTab | null, scopeId?: string) => NodeActivation | null
  getProviderModels: (providerId: string, authModeOverride?: string) => ModelOption[]
  refreshProviderModels: (
    providerId: string,
    authModeOverride?: string,
  ) => Promise<{ ok?: boolean; models?: ModelOption[]; message?: string }>
  invalidateGraphPorts: () => void
  captureGraphEdit: () => CaptureGraphEdit
  graphAudit: () => Record<string, AuditResult> | undefined
  graphAuditSummary: () => AuditSummary | undefined
  blockedSubgraphReason: (sgId: string | null | undefined) => string | null
  previewAudit: (tab: StudioTab, onReady: () => void, refresh?: boolean) => AuditSummary | undefined
  refreshGraphPorts: (refresh?: boolean) => void
  refreshExternalAudits: () => void
  pins: (node: NodeInstance, side: PortSide) => EditorPin[]
  getPort: (ref: PinRef & { side?: PortSide }, side?: PortSide) => EditorPin | undefined
  defaultPinLabel: (node: NodeInstance, side: PortSide, pinId: string) => string
  [key: string]: unknown
}

declare global {
  interface Window {
    blueprint?: BlueprintBridge
    pluginModule?: (
      input: unknown,
      context?: unknown,
    ) => Promise<{ root?: HTMLElement; dispose?: () => void } | unknown> | { root?: HTMLElement; dispose?: () => void } | unknown
    __TAURI_INTERNALS__?: unknown
  }
  interface Navigator {
    userAgentData?: { platform?: string }
  }
}
