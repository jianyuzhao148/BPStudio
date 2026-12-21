export type PortSide = "in" | "out"
export type AuditTier = "unknown" | "side-effect" | "cost" | "gate" | "pure"
export type NodeMode = "action" | "pure" | "control"
export type RunPhase = "idle" | "running" | "paused" | "completed" | "failed" | "stopped"
export type LogLevel = "info" | "good" | "warn" | "error"
export type ActiveView = "dashboard" | "editor"
export type InspectorTab = "properties" | "interface" | "progress"
export type LibraryTab = "nodes" | "variables" | "subgraphs"
export type ConsoleTab = "log" | "diag" | "history"

export interface PortSpec {
  id: string
  label: string
  type: string
  multiple?: boolean
}

export interface FieldSpec {
  id: string
  label?: string
  type?: string
  editor?: string
  placeholder?: string
  hint?: string
  rows?: number
  min?: number
  max?: number
  step?: number
  options?: Array<[unknown, string] | string>
  when?: [string, unknown]
  agentProvider?: string | string[]
  cliAuthOnly?: boolean
  pluginProfiles?: string
  canvas?: string | boolean
  extensions?: string[]
  multiline?: boolean
  secret?: boolean
  required?: boolean
  nameLabel?: string
  secretLabel?: string
  addLabel?: string
  fields?: FieldSpec[]
  multiple?: boolean
  [key: string]: unknown
}

export interface AuditRuleOverride {
  tier?: AuditTier
  label?: string
  inlineable?: boolean
}

export interface NodeAuditSpec {
  tier?: AuditTier
  label?: string
  inlineable?: boolean
  byConfig?: {
    field: string
    map?: Record<string, AuditRuleOverride>
  }
}

export interface SummaryRule {
  field: string
  map?: Record<string, string | SummaryRule>
  fallback?: string
}

export interface FileImportSpec {
  field?: string
  extensions?: string[]
  hasMatchJson?: boolean
  fallback?: boolean
}

export interface NodeStepSpec {
  id: string
  label: string
}

export interface NodeSpec {
  id: string
  label: string
  category?: string
  description?: string
  mode?: NodeMode
  style?: string
  glyph?: string
  color?: string
  width: number
  version?: number
  entry?: boolean
  hidden?: boolean
  editableWhenLocked?: boolean
  variableAccess?: "get" | "set" | string
  subgraphRole?: "input" | "output" | "call" | string
  workflowRole?: "input" | "output" | string
  dynamicInputs?: boolean
  dynamicOutputs?: boolean
  inspectable?: boolean
  pluginId?: string
  trigger?: {
    kind: string
    outputs?: Record<string, string>
    [key: string]: unknown
  }
  inputs: PortSpec[]
  outputs: PortSpec[]
  fields?: FieldSpec[]
  defaults?: Record<string, unknown>
  steps: NodeStepSpec[]
  summary?: string | SummaryRule
  audit?: NodeAuditSpec
  preview?: Record<string, unknown>
  webPreview?: {
    extensions?: string[]
    [key: string]: unknown
  }
  fileImport?: FileImportSpec
  script?: { alias?: string; aliases?: string[]; [key: string]: unknown }
  missing?: boolean
  missingPlugin?: DeclaredPluginRef | null
  [key: string]: unknown
}

export interface DeclaredPluginRef {
  id?: string
  name?: string
  namespace?: string
  version?: string
  repository?: string
  nodeTypes?: string[]
}

export interface PinRef {
  nodeId: string
  pinId: string
  side?: PortSide
}

export interface Edge {
  from: PinRef
  to: PinRef
}

export interface VariableDef {
  id: string
  name: string
  type: string
  defaultValue?: unknown
}

export interface CommentBox {
  id: string
  title: string
  text?: string
  x: number
  y: number
  width: number
  height: number
  color?: string
}

export interface NodeInstance {
  id: string
  typeId: string
  version?: number
  x: number
  y: number
  name?: string
  breakpoint?: boolean
  config: Record<string, unknown>
  custom?: PortSpec[]
  customOutputs?: PortSpec[]
  pinLabels?: Partial<Record<PortSide, Record<string, string>>>
  [key: string]: unknown
}

export interface GraphScope {
  id?: string
  name?: string
  description?: string
  inputs?: PortSpec[]
  outputs?: PortSpec[]
  nodes: NodeInstance[]
  edges: Edge[]
  variables?: VariableDef[]
  comments?: CommentBox[]
  plugins?: DeclaredPluginRef[]
}

export interface SubgraphDef extends GraphScope {
  id: string
  name: string
  inputs: PortSpec[]
  outputs: PortSpec[]
  variables: VariableDef[]
  comments: CommentBox[]
}

export interface BlueprintDoc extends GraphScope {
  formatVersion: number
  name: string
  locked?: boolean
  demo?: boolean
  inputs?: PortSpec[]
  outputs?: PortSpec[]
  subgraphs?: SubgraphDef[]
  variables?: VariableDef[]
  comments?: CommentBox[]
  plugins?: DeclaredPluginRef[]
}

export interface FileTarget {
  path?: string
  displayPath?: string
  description?: string
  exists?: boolean
  outsideBlueprintDir?: boolean
  operation?: string
  [key: string]: unknown
}

export interface AuditSource {
  tier: AuditTier
  nodeId: string
  subgraphId?: string | null
  fileTarget?: FileTarget | null
  [key: string]: unknown
}

export interface AuditResult {
  tiers: AuditTier[]
  sources: AuditSource[]
  dependsOnFiles?: boolean
}

export interface AuditSummary {
  riskCounts: {
    sideEffect: number
    cost: number
    gate: number
    unknown: number
    pure: number
  }
  riskSources: Record<string, string[]>
}

export interface EditorPin {
  id: string
  label: string
  defaultLabel: string
  type: string
  multiple: boolean
  array: boolean
  generic: boolean
  coreExec: boolean
}

export interface EditorNodePorts {
  in: EditorPin[]
  out: EditorPin[]
}

export interface EditorPorts {
  auditDependsOnFiles: boolean
  auditSummary: AuditSummary
  audit: Record<string, AuditResult>
  nodes: Record<string, EditorNodePorts>
  invalidEdges: number[]
  boundaryTypes: string[]
  blockedSubgraphTargets?: Record<string, string>
}

export interface ConnectionChange {
  before: number | null
  edge: Edge
}

export interface ConnectionPlan {
  edges: Edge[]
  changed: boolean
  replaced: number
  error?: string
}

export interface CompatiblePin {
  typeId: string
  pinId: string
}

export interface CollapseSubgraphResult {
  doc: BlueprintDoc
  subgraphId: string
  subgraphName: string
  callNodeId: string
}

export interface CatalogPayload {
  wireTypes: Record<string, [string, ...string[]]>
  registry: Record<string, NodeSpec>
  categories: Array<[string, string[]]>
  variableTypes: Record<string, { label?: string; defaultValue?: unknown; editor?: string; initial?: unknown; [key: string]: unknown }>
  sdkVersion?: string
}

export interface DiagnosticIssue {
  severity: "error" | "warning" | "info" | string
  code?: string
  message: string
  nodeId?: string
  subgraphId?: string
  [key: string]: unknown
}

export interface FormatScriptResult {
  script: string
  lineMap?: Array<{ line: number; scopeId?: string | null; nodeIds: string[] }>
}

export interface PluginEntry {
  id: string
  name: string
  version?: string
  namespace?: string
  description?: string
  permissions?: string[]
  status?: string
  tier?: string
  enabled?: boolean
  trusted?: boolean
  disabled?: boolean
  error?: string
  nodeCount?: number
  nodeIds?: string[]
  repository?: string
  dir?: string
  settings?: FieldSpec[]
  probes?: Array<{ id: string; label?: string }>
  [key: string]: unknown
}

export interface PluginPolicy {
  directory?: string | null
  allowExternal?: boolean
  trustedIds?: string[]
  disabledIds?: string[]
}

export interface PluginStatusSnapshot {
  platform?: string
  sdkVersion?: string
  pluginDirs?: string[]
  defaultPluginDir?: string
  policy?: PluginPolicy
  allowExternal?: boolean
  trustedIds?: string[]
  disabledIds?: string[]
  pluginDir?: string
  plugins?: PluginEntry[]
  external?: PluginEntry[]
  builtin?: PluginEntry[]
  loaded?: PluginEntry[]
  blocked?: PluginEntry[]
  errors?: Array<{ id?: string; name?: string; pluginId?: string; dir?: string; error?: string; message?: string }>
  [key: string]: unknown
}

export interface ModelOption {
  id: string
  label?: string
}

export interface ProviderSnapshot {
  id: string
  label?: string
  kind?: string
  endpoint?: string
  baseUrl?: string
  model?: string
  defaultModel?: string
  models?: ModelOption[]
  cliModels?: ModelOption[]
  authMode?: string
  sandbox?: string
  cliPath?: string
  hasKey?: boolean
  hasApiKey?: boolean
  hasEnvApiKey?: boolean
  cliAuth?: {
    mode: string
    label?: string
    badge?: string
    apiKeyLabel?: string
    loginLabel?: string
    sandboxLabel?: string
    sandboxOptions?: Array<[string, string]>
    cliPathLabel?: string
    defaultCliPath?: string
    modelLabel?: string
    emptyModelLabel?: string
    loginStartMsg?: string
    loginSuccessToast?: string
    loginFailToast?: string
    probeMsg?: string
    loggedIn?: boolean
    hint?: string
    [key: string]: unknown
  } | null
  [key: string]: unknown
}

export interface AgentSnapshot {
  id: string
  name: string
  provider: string
  model?: string
  systemPrompt?: string
  skills?: string[]
  mcpServers?: string[]
  maxSteps?: number
  [key: string]: unknown
}

export interface SkillSnapshot {
  id: string
  name: string
  description?: string
  content?: string
  prompt?: string
  enabled?: boolean
  [key: string]: unknown
}

export interface McpServerSnapshot {
  id: string
  name: string
  transport: string
  command?: string
  args?: string[] | string
  url?: string
  headers?: Record<string, string>
  env?: Record<string, string>
  hasAuthToken?: boolean
  enabled?: boolean
  [key: string]: unknown
}

export interface SettingsSnapshot {
  agents: AgentSnapshot[]
  skills: SkillSnapshot[]
  mcpServers: McpServerSnapshot[]
  providers: Record<string, ProviderSnapshot>
  plugins: {
    directory?: string
    allowExternal: boolean
    trustedIds: string[]
    disabledIds: string[]
    [key: string]: unknown
  }
  pluginConfigs?: Record<string, Record<string, unknown>>
  pluginSecrets?: Record<string, Record<string, boolean>>
  pluginConfigSecrets?: Record<string, Record<string, boolean>>
  encryptionAvailable?: boolean
  security?: {
    allowedExecEnvVars?: string[]
    execEnvAllowlist?: string[]
    [key: string]: unknown
  }
  [key: string]: unknown
}

export interface TraceEntry {
  id?: string
  seq?: number
  time?: number
  elapsedMs?: number
  kind?: string
  title?: string
  status?: string
  summary?: string
  detail?: string
  data?: Record<string, unknown>
}

export interface ReplaySnapshot {
  nodeId: string
  subgraphId?: string
  typeId?: string
  version?: number
  inputValues?: Record<string, unknown>
  outputValues?: Record<string, unknown>
  outputNext?: string
  outputs?: Record<string, unknown>
  continuation?: unknown
  time?: number
  [key: string]: unknown
}

export interface NodeActivation {
  activationId: string
  runId?: string
  nodeId?: string
  subgraphId?: string
  phase: RunPhase
  active?: number
  complete?: number
  visit?: number
  startedAt?: number
  endedAt?: number
  duration?: number
  elapsed?: number
  detail?: string
  error?: string
  outputs?: Record<string, unknown>
  outputDetails?: Record<string, { text: string; kind: string; totalLength: number; truncated?: boolean }>
  outputPreview?: Record<string, unknown> | null
  outputImages?: string[]
  preview?: Record<string, unknown> | null
  resultImage?: { path?: string; url?: string; [key: string]: unknown } | null
  steps?: Array<{ id?: string; label?: string; phase?: string; detail?: string }>
  trace?: TraceEntry[]
  traceEvents?: TraceEntry[]
  traceTruncated?: number
  replaySnapshot?: ReplaySnapshot | null
  replayMode?: string | null
  batchFailures?: { failedIndices?: number[] }
  loopPath?: Array<{ index?: number | string; [key: string]: unknown }>
  pinned?: boolean
  [key: string]: unknown
}

export interface NodeRunRecord {
  latest: NodeActivation
  history: NodeActivation[]
  selectedActivation: string | null
}

export interface PinnedOutput {
  nodeId: string
  subgraphId: string
  typeId: string
  version: number
  outputs: Record<string, unknown>
  next?: string
  previews: Record<string, unknown>
  pinnedAt: number
}

export interface EdgeFlowState {
  kind?: string
  active?: boolean
  activeUntil?: number
  phase?: string
  value?: unknown
  preview?: string
  count?: number
  loopPath?: unknown[]
  [key: string]: unknown
}

export interface PauseQuestion {
  id: string
  question: string
  context?: string
  options?: string[]
  multiSelect?: boolean
  allowCustom?: boolean
}

export interface PauseRequest {
  runId?: string
  pauseId: string
  nodeId?: string
  subgraphId?: string
  callId?: string
  kind?: string
  reason?: string
  title?: string
  note?: string
  message?: string
  data?: unknown
  dataType?: string
  editable?: boolean
  childRunName?: string
  childRunKind?: string
  nodeLabel?: string
  updateError?: string
  snapshot?: {
    upstream?: Array<{ nodeLabel: string; pinId: string; toPinLabel: string; type: string; value: unknown }>
    recent?: Array<{ nodeLabel: string; outputs: Record<string, { value: unknown }> }>
    variables?: Array<{ name: string; value: unknown; preview: string }>
  }
  questions?: PauseQuestion[]
  breakpoint?: boolean
  canStepOver?: boolean
  review?: Record<string, unknown>
  [key: string]: unknown
}

export interface ResumeDecision {
  pauseId: string
  action: "resume" | "reject" | "approve" | string
  overrideValue?: unknown
  stepOver?: boolean
  comment?: string
  answer?: string
  answers?: Array<{ id: string; selected: string[]; text: string }> | Record<string, unknown>
  graph?: BlueprintDoc | null
}

export interface ChildRunRecord {
  callId: string
  parentCallId: string
  parentNodeId: string
  parentActivationId: string
  parentScopeId: string
  targetKind: "subgraph" | "blueprint"
  name: string
  file: string
  relPath: string
  subgraphId: string
  inputs: Record<string, unknown>
  graphSnapshot: BlueprintDoc
  totalNodes: number
  completedNodes: number
  completedSet: Set<string>
  activeNodeId: string
  activeNodeLabel: string
  phase: RunPhase
  startedAt: number
  startedPerf: number
  durationMs: number | null
  finishedAt?: number
  outputs: unknown
  error: string
  targetSeq: number
  nodeRuns: Map<string, NodeRunRecord>
  edgeFlows: Map<string, EdgeFlowState>
  [key: string]: unknown
}

export interface WatchTriggerState {
  nodeId: string
  typeId?: string
  kind?: string
  label?: string
  state?: string
  status?: string
  detail?: string
  count?: number
  fireCount?: number
  lastFiredAt?: number
  nextRunAt?: number
  activeCount?: number
  queuedCount?: number
  pendingCount?: number
  concurrencyMode?: string
  maxConcurrency?: number
  [key: string]: unknown
}

export interface WatchState {
  watching: boolean
  triggers: WatchTriggerState[]
}

export interface LiveTaskPreviewNode {
  id: string
  x: number
  y: number
  w: number
  h: number
  style: string
  color?: string
  triggerKind?: string | null
}

export interface LiveTaskPreview {
  name?: string
  locked?: boolean
  demo?: boolean
  nodeCount: number
  riskCounts?: AuditSummary["riskCounts"]
  riskSources?: AuditSummary["riskSources"]
  nodes: LiveTaskPreviewNode[]
  edges: Array<{ from: string; to: string; exec?: boolean }>
}

export interface LiveTask {
  id: string
  kind: "run" | "watch" | "running" | "watching" | "scheduled" | string
  source?: string
  tabId?: string
  name?: string
  file?: string | null
  workspace?: string | null
  summary?: string
  status?: string
  statusText?: string
  metaRight?: string
  nodeCount?: number
  locked?: boolean
  progress?: number
  canStop?: boolean
  preview?: LiveTaskPreview | null
  activeNodeIds?: string[]
  startedAt?: number
  triggers?: WatchTriggerState[]
  [key: string]: unknown
}

export interface RunInstance {
  id: string
  seq: number
  tab: StudioTab
  nodeRun: Record<string, unknown> | null
  modeLabel: string
  nodeLabel: string
  summary: string
  triggerKind: string
  phase: RunPhase
  startedAt: number
  startedPerf: number
  finishedAt: number | null
  outputs: Map<string, unknown>
  nodeRuns: Map<string, NodeRunRecord>
  edgeFlows: Map<string, EdgeFlowState>
  childRuns: Map<string, ChildRunRecord>
  childRunOrder: string[]
  childRunStack: string[]
  pendingPauses?: PauseRequest[]
  activePause: PauseRequest | null
  logHtml: string
  status: [string, string]
  [key: string]: unknown
}

export interface ViewTransform {
  x: number
  y: number
  scale: number
}

export interface ExternalChangeNotice {
  kind: "conflict" | "deleted" | "error" | "pending-run" | string
  file?: string | null
  message?: string
  digest?: string
  revision?: number
  pendingAutoReload?: boolean
  dismissed?: boolean
}

export interface StudioTab {
  id: string
  graph: BlueprintDoc
  file?: string | null
  workspace?: string | null
  savedText: string | null
  auditMode: boolean
  selected: string | null
  selectedVariable: string | null
  selectedSubgraph: string | null
  selectedEdge: number
  subgraphStack: string[]
  childRunStack: string[]
  childRuns: Map<string, ChildRunRecord>
  childRunOrder: string[]
  viewsByScope: Map<string, ViewTransform>
  inspectorTab: InspectorTab
  view: ViewTransform | null
  history: string[]
  redoHistory: string[]
  replayHistory: Array<{ runId: string; entry: NodeActivation }>
  runInstances: Map<string, RunInstance>
  runOrder: string[]
  runSeq: number
  viewingRunId: string | null
  nodeRuns: Map<string, NodeRunRecord>
  pinnedOutputs: Map<string, PinnedOutput>
  edgeFlows: Map<string, EdgeFlowState>
  activePause: PauseRequest | null
  logHtml: string
  logOpen: boolean
  status: [string, string]
  saving?: boolean
  watchState?: WatchState | null
  diskDigest?: string | null
  diskRevision?: number | null
  externalChange?: ExternalChangeNotice | null
  _runCacheLoaded?: boolean
  [key: string]: unknown
}

export type ActiveRunEntry = RunInstance

export interface CaptureGraphEdit {
  before: string
  subgraphId: string | undefined
  isCurrent: () => boolean
}

export interface BinaryPreviewPayload {
  name: string
  ext: string
  mime: string
  bytes: Uint8Array
}

export * from "./store-types"
