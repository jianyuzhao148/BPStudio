"use strict"
import { escapeHtml, formatJsonBlock, formatDuration, phaseLabels } from "./icons.js"

const MAX_CHILD_ACTIVATIONS = 40
const PULSE_MS = 900

export function ensureTabChildRuns(tab) {
  if (!tab) return null
  if (!(tab.childRuns instanceof Map)) tab.childRuns = new Map()
  if (!Array.isArray(tab.childRunOrder)) tab.childRunOrder = []
  if (!Array.isArray(tab.childRunStack)) tab.childRunStack = []
  return tab.childRuns
}

export function clearTabChildRuns(tab) {
  if (!tab) return
  tab.childRuns = new Map()
  tab.childRunOrder = []
  tab.childRunStack = []
}

function targetSignature(rec) {
  return (rec.targetKind || "subgraph") + "|" + (rec.file || rec.relPath || "") + "|" + (rec.subgraphId || "")
}

export function recordChildRunStart(tab, event) {
  if (!tab || !event?.callId) return null
  const map = ensureTabChildRuns(tab)
  const snapshot = event.graphSnapshot && typeof event.graphSnapshot === "object"
    ? structuredClone(event.graphSnapshot)
    : { formatVersion: 1, name: event.name || "子蓝图", nodes: [], edges: [], variables: [], subgraphs: [] }
  snapshot.nodes ??= []
  snapshot.edges ??= []
  snapshot.variables ??= []
  snapshot.subgraphs ??= []
  snapshot.comments ??= []

  const draft = {
    callId: event.callId,
    parentNodeId: event.parentNodeId || "",
    parentActivationId: event.parentActivationId || "",
    parentScopeId: event.parentScopeId || "",
    parentCallId: event.parentCallId || "",
    targetKind: event.targetKind === "blueprint" ? "blueprint" : "subgraph",
    name: event.name || event.relPath || event.subgraphId || "蓝图",
    file: event.file || "",
    relPath: event.relPath || "",
    subgraphId: event.subgraphId || "",
    inputs: event.inputs ?? {},
    graphSnapshot: snapshot,
    totalNodes: Number(event.totalNodes) || snapshot.nodes.length,
    completedNodes: 0,
    completedSet: new Set(),
    activeNodeId: "",
    activeNodeLabel: "",
    phase: "running",
    startedAt: event.startedAt || Date.now(),
    startedPerf: performance.now(),
    durationMs: null,
    outputs: null,
    error: "",
    nodeRuns: new Map(),
    edgeFlows: new Map(),
  }
  const sig = targetSignature(draft)
  let seq = 1
  for (const prevId of tab.childRunOrder) {
    const prev = map.get(prevId)
    if (prev && targetSignature(prev) === sig) seq++
  }
  draft.targetSeq = seq
  map.set(event.callId, draft)
  if (!tab.childRunOrder.includes(event.callId)) tab.childRunOrder.push(event.callId)
  return draft
}

export function recordChildRunEnd(tab, event) {
  if (!tab || !event?.callId) return null
  const rec = tab.childRuns?.get(event.callId)
  if (!rec) return null
  rec.phase = event.phase || "completed"
  rec.durationMs = Number.isFinite(event.durationMs) ? event.durationMs : Math.round(performance.now() - rec.startedPerf)
  if (event.outputs !== undefined) rec.outputs = event.outputs
  if (event.error) rec.error = String(event.error)
  rec.finishedAt = event.finishedAt || Date.now()
  return rec
}

export function resolveChildGraph(rec, innerSubgraphId = "") {
  if (!rec?.graphSnapshot) return null
  if (innerSubgraphId && rec.targetKind === "blueprint" && innerSubgraphId !== rec.subgraphId) {
    return (rec.graphSnapshot.subgraphs ?? []).find((sg) => sg.id === innerSubgraphId) ?? rec.graphSnapshot
  }
  return rec.graphSnapshot
}

export function childNodeKey(nodeId, innerSubgraphId = "") {
  return innerSubgraphId ? innerSubgraphId + "\0" + nodeId : nodeId
}

export function childEdgeKey(from, to, innerSubgraphId = "") {
  return (innerSubgraphId ? innerSubgraphId + "\0" : "")
    + from.nodeId + ":" + from.pinId + "->" + to.nodeId + ":" + to.pinId
}

export function recordChildNodeEvent(tab, event, store) {
  const rec = tab?.childRuns?.get(event?.callId)
  if (!rec) return null
  const innerSg = rec.targetKind === "blueprint" && event.subgraphId && event.subgraphId !== rec.subgraphId ? event.subgraphId : ""
  const key = childNodeKey(event.nodeId, innerSg)
  let record = rec.nodeRuns.get(key)
  const existing = record?.history.find((item) => item.activationId === event.activationId)
  const entry = {
    ...event.state,
    activationId: event.activationId,
    loopPath: event.loopPath ?? [],
    subgraphId: innerSg,
    ...(existing?.traceEvents ? { traceEvents: existing.traceEvents } : {}),
    ...(existing?.traceTruncated ? { traceTruncated: existing.traceTruncated } : {}),
  }
  if (!record) {
    record = { latest: entry, history: [entry], selectedActivation: null }
    rec.nodeRuns.set(key, record)
  } else {
    const idx = record.history.findIndex((item) => item.activationId === event.activationId)
    if (idx >= 0) record.history[idx] = entry
    else {
      record.history.push(entry)
      if (record.history.length > MAX_CHILD_ACTIVATIONS) record.history.shift()
    }
    record.latest = entry
  }

  const graph = resolveChildGraph(rec, innerSg)
  const node = graph?.nodes?.find((n) => n.id === event.nodeId) ?? null
  if (event.state?.phase === "completed" && !innerSg) {
    rec.completedSet.add(event.nodeId)
    rec.completedNodes = rec.completedSet.size
  }
  if (event.state?.phase === "running" || event.state?.phase === "paused") {
    rec.activeNodeId = event.nodeId
    const spec = node && store?.specOf ? store.specOf(node) : null
    rec.activeNodeLabel = node?.name || spec?.label || event.nodeId
    if (event.state.phase === "paused") rec.phase = "paused"
    else if (rec.phase === "paused") rec.phase = "running"
  }
  return { rec, node, innerSg }
}

export function recordChildNodeTraceEvent(tab, event) {
  const rec = tab?.childRuns?.get(event?.callId)
  if (!rec) return null
  const innerSg = rec.targetKind === "blueprint" && event.subgraphId && event.subgraphId !== rec.subgraphId ? event.subgraphId : ""
  const key = childNodeKey(event.nodeId, innerSg)
  let record = rec.nodeRuns.get(key)
  let target = record?.history.find((item) => item.activationId === event.activationId)
  if (!target) {
    target = {
      phase: "running",
      active: -1,
      complete: 0,
      visit: (record?.history.length ?? 0) + 1,
      steps: [],
      activationId: event.activationId,
      loopPath: event.loopPath ?? [],
      subgraphId: innerSg,
      traceEvents: [],
    }
    if (!record) {
      record = { latest: target, history: [target], selectedActivation: null }
      rec.nodeRuns.set(key, record)
    } else {
      record.history.push(target)
      if (record.history.length > MAX_CHILD_ACTIVATIONS) record.history.shift()
      record.latest = target
    }
  }
  if (!Array.isArray(target.traceEvents)) target.traceEvents = []
  const existingIdx = event.entry?.id
    ? target.traceEvents.findIndex((item) => item.id === event.entry.id)
    : -1
  if (existingIdx >= 0) {
    target.traceEvents[existingIdx] = { ...target.traceEvents[existingIdx], ...event.entry }
  } else if (target.traceEvents.length < 200) {
    target.traceEvents.push(event.entry)
  } else {
    target.traceTruncated = (target.traceTruncated ?? 0) + 1
  }
  const graph = resolveChildGraph(rec, innerSg)
  const node = graph?.nodes?.find((n) => n.id === event.nodeId) ?? null
  return { rec, node, innerSg }
}

export function recordChildEdgeEvent(tab, event) {
  const rec = tab?.childRuns?.get(event?.callId)
  if (!rec) return null
  const innerSg = rec.targetKind === "blueprint" && event.subgraphId && event.subgraphId !== rec.subgraphId ? event.subgraphId : ""
  const key = childEdgeKey(event.from, event.to, innerSg)
  const prev = rec.edgeFlows.get(key)
  rec.edgeFlows.set(key, {
    kind: event.kind,
    count: (prev?.count ?? 0) + 1,
    preview: event.preview ?? prev?.preview,
    activeUntil: Date.now() + PULSE_MS,
    loopPath: event.loopPath ?? [],
  })
  return { rec, innerSg }
}

export function buildChildRunPath(tab, callId) {
  if (!tab?.childRuns?.has(callId)) return []
  const chain = []
  const seen = new Set()
  let cur = callId
  while (cur && !seen.has(cur) && tab.childRuns.has(cur)) {
    seen.add(cur)
    chain.unshift(cur)
    cur = tab.childRuns.get(cur)?.parentCallId || ""
  }
  return chain
}

export function listSiblingChildRuns(tab, callId) {
  const rec = tab?.childRuns?.get(callId)
  if (!rec) return []
  const sig = targetSignature(rec)
  const out = []
  for (const id of tab.childRunOrder ?? []) {
    const item = tab.childRuns.get(id)
    if (item && targetSignature(item) === sig) out.push(item)
  }
  return out
}

export function renderBlueprintCallTraceBody(entry, { compact = false } = {}) {
  const data = entry?.data ?? {}
  const callId = String(data.callId || "")
  const isExternal = data.targetKind === "blueprint"
  const phase = String(data.phase || entry.status || "running")
  const total = Number(data.totalNodes) || 0
  const done = Number(data.completedNodes) || 0
  const progressLabel = total ? (done + " / " + total + " 节点") : (done ? done + " 节点" : "启动中")
  const steps = Array.isArray(data.miniSteps) ? data.miniSteps : []

  const actionsHtml = '<div class="trace-bp-actions">'
    + '<span class="trace-bp-kind ' + (isExternal ? "is-external" : "is-subgraph") + '">'
    + (isExternal ? "外部 .bp.js" : "子蓝图") + "</span>"
    + '<span class="trace-bp-progress">' + escapeHtml(progressLabel) + "</span>"
    + (data.durationMs !== undefined ? '<span class="trace-bp-dur">' + escapeHtml(formatDuration(data.durationMs)) + "</span>" : "")
    + (callId
      ? '<button type="button" class="button secondary small trace-bp-drill" data-open-child-run="' + escapeHtml(callId) + '">画布中查看 ↗</button>'
      : "")
    + (callId && isExternal
      ? '<button type="button" class="button secondary small trace-bp-source" data-open-child-source="' + escapeHtml(callId) + '">打开源码</button>'
      : "")
    + "</div>"

  const stepsHtml = steps.length
    ? '<div class="trace-bp-steps">' + steps.map((s) =>
      '<div class="trace-bp-step phase-' + escapeHtml(s.phase || "idle") + '">'
      + '<i class="trace-bp-dot"></i>'
      + '<span class="trace-bp-step-label">' + escapeHtml(s.label || s.nodeId || "节点") + "</span>"
      + (s.detail ? '<span class="trace-bp-step-detail" title="' + escapeHtml(s.detail) + '">' + escapeHtml(s.detail) + "</span>" : "")
      + "</div>"
    ).join("") + "</div>"
    : '<p class="muted trace-empty-detail">' + escapeHtml(phase === "running" ? "正在启动目标蓝图…" : (entry.summary || "无节点记录")) + "</p>"

  const blocks = [actionsHtml, stepsHtml]
  if (data.arguments && Object.keys(data.arguments).length) {
    const argText = formatJsonBlock(data.arguments)
    blocks.push(
      '<div class="trace-block"><div class="trace-block-head"><span>传入参数</span><button type="button" class="button secondary small" data-trace-copy="args">复制</button></div>'
      + '<pre class="trace-pre" data-trace-copy-src="args">' + escapeHtml(argText) + "</pre></div>"
    )
  }
  if (data.error) {
    blocks.push(
      '<div class="trace-block"><div class="trace-block-head"><span>错误详情</span><button type="button" class="button secondary small" data-trace-copy="detail">复制</button></div>'
      + '<pre class="trace-pre" data-trace-copy-src="detail">' + escapeHtml(String(data.error)) + "</pre></div>"
    )
  } else if (data.outputs && Object.keys(data.outputs).length) {
    const outText = formatJsonBlock(data.outputs)
    blocks.push(
      '<div class="trace-block"><div class="trace-block-head"><span>蓝图返回</span><button type="button" class="button secondary small" data-trace-copy="detail">复制</button></div>'
      + '<pre class="trace-pre" data-trace-copy-src="detail">' + escapeHtml(compact ? outText.slice(0, 1200) : outText) + "</pre></div>"
    )
  }
  return blocks.join("")
}

export function renderChildRunBreadcrumbHtml(store) {
  const stack = store.childRunStack ?? []
  const tab = store.activeTab
  if (!stack.length || !tab) return ""
  const crumbs = [
    '<button type="button" class="crumb-back" data-child-crumb-depth="' + (stack.length - 1) + '" title="返回上一级 (Alt+←)">← 返回</button>',
    '<button type="button" class="crumb-link" data-child-crumb-depth="0">' + escapeHtml(store.doc?.name || "主蓝图") + "</button>",
  ]
  stack.forEach((callId, index) => {
    const rec = tab.childRuns?.get(callId)
    const isLast = index === stack.length - 1
    const tag = rec?.targetKind === "blueprint" ? "外部只读" : "子蓝图调用"
    const label = (rec?.name || callId) + (rec && rec.targetSeq > 1 ? " #" + rec.targetSeq : "")
    crumbs.push('<span class="crumb-sep">/</span>')
    if (isLast) {
      crumbs.push('<span class="crumb-child-badge ' + (rec?.targetKind === "blueprint" ? "is-external" : "is-subgraph") + '">' + tag + "</span>")
      crumbs.push('<strong class="crumb-current">' + escapeHtml(label) + "</strong>")
    } else {
      crumbs.push('<button type="button" class="crumb-link" data-child-crumb-depth="' + (index + 1) + '">' + escapeHtml(label) + "</button>")
    }
  })

  const currentId = stack[stack.length - 1]
  const current = tab.childRuns?.get(currentId)
  const siblings = listSiblingChildRuns(tab, currentId)
  if (siblings.length > 1) {
    crumbs.push(
      '<span class="crumb-call-switcher" title="切换同一蓝图的不同调用实例">'
      + siblings.map((item) =>
        '<button type="button" class="crumb-call-pill' + (item.callId === currentId ? " active" : "") + '" data-switch-child-call="' + escapeHtml(item.callId) + '">#' + item.targetSeq + "</button>"
      ).join("")
      + "</span>"
    )
  }
  if (current?.targetKind === "blueprint") {
    crumbs.push('<button type="button" class="crumb-source-btn" data-open-child-source="' + escapeHtml(currentId) + '" title="在新标签页打开此蓝图源码进行编辑">在新标签打开源码 ↗</button>')
  }
  return crumbs.join("")
}

export function renderChildRunBannerHtml(store) {
  const rec = store.activeChildRun
  if (!rec) return ""
  const isExternal = rec.targetKind === "blueprint"
  const statusLabel = phaseLabels[rec.phase] || rec.phase
  const progress = rec.totalNodes ? (rec.completedNodes + " / " + rec.totalNodes + " 节点") : ""
  const pathText = rec.relPath || rec.file || (rec.subgraphId ? "子图 " + rec.subgraphId : "")
  return '<div class="child-run-banner-left">'
    + '<span class="child-run-banner-dot phase-' + escapeHtml(rec.phase) + '"></span>'
    + '<span class="child-run-banner-tag">' + (isExternal ? "只读执行视图 · 外部蓝图" : "只读执行视图 · Agent 调用子蓝图") + "</span>"
    + '<strong>' + escapeHtml(rec.name) + "</strong>"
    + (pathText ? '<code class="child-run-banner-path">' + escapeHtml(pathText) + "</code>" : "")
    + '<span class="child-run-banner-status">' + escapeHtml(statusLabel + (progress ? " · " + progress : "")) + "</span>"
    + (rec.activeNodeLabel && (rec.phase === "running" || rec.phase === "paused")
      ? '<span class="child-run-banner-active">当前：' + escapeHtml(rec.activeNodeLabel) + "</span>"
      : "")
    + "</div>"
    + '<div class="child-run-banner-right">'
    + (isExternal
      ? '<button type="button" class="button secondary small" data-open-child-source="' + escapeHtml(rec.callId) + '">在新标签打开源码 ↗</button>'
      : "")
    + '<button type="button" class="button secondary small" data-child-crumb-depth="0">返回主蓝图</button>'
    + "</div>"
}

export function renderDashboardChildRunTreeHtml(source, tabIdOverride = "", runId = "") {
  const order = source?.childRunOrder ?? []
  const map = source?.childRuns
  const ownerTabId = tabIdOverride || source?.id || ""
  if (!order.length || !map?.size) return ""
  const depthOf = (callId) => {
    let d = 0
    let cur = map.get(callId)?.parentCallId
    const seen = new Set([callId])
    while (cur && !seen.has(cur) && map.has(cur) && d < 4) {
      seen.add(cur)
      d++
      cur = map.get(cur)?.parentCallId
    }
    return d
  }
  const rows = order.slice(-6).map((callId) => {
    const rec = map.get(callId)
    if (!rec) return ""
    const indent = depthOf(callId)
    const isExt = rec.targetKind === "blueprint"
    const progress = rec.totalNodes ? (rec.completedNodes + "/" + rec.totalNodes) : ""
    const statusText = rec.phase === "paused"
      ? ("等待核查 · " + (rec.activeNodeLabel || rec.name))
      : rec.phase === "running"
        ? ("执行到：" + (rec.activeNodeLabel || "启动中…"))
        : rec.phase === "failed"
          ? ("失败" + (rec.error ? " · " + rec.error.slice(0, 42) : ""))
          : ("已完成" + (rec.durationMs !== null ? " · " + formatDuration(rec.durationMs) : ""))
    return '<div class="bp-dash-child-row phase-' + escapeHtml(rec.phase) + '" style="--child-depth:' + indent + '" data-open-child-tab="' + escapeHtml(ownerTabId) + '"'
      + (runId ? ' data-open-child-run="' + escapeHtml(runId) + '"' : "")
      + ' data-open-child-call="' + escapeHtml(callId) + '" role="button" tabindex="0">'
      + '<span class="bp-dash-child-branch" aria-hidden="true">└─</span>'
      + '<i class="bp-dash-child-dot"></i>'
      + '<span class="bp-dash-child-kind ' + (isExt ? "is-external" : "is-subgraph") + '">' + (isExt ? "外部" : "子图") + "</span>"
      + '<span class="bp-dash-child-name" title="' + escapeHtml(rec.name) + '">' + escapeHtml(rec.name + (rec.targetSeq > 1 ? " #" + rec.targetSeq : "")) + "</span>"
      + '<span class="bp-dash-child-state" title="' + escapeHtml(statusText) + '">' + escapeHtml(statusText) + "</span>"
      + (progress ? '<span class="bp-dash-child-prog">' + escapeHtml(progress) + "</span>" : "")
      + "</div>"
  }).filter(Boolean)
  if (!rows.length) return ""
  return '<div class="bp-dash-child-tree" aria-label="子调用运行树">' + rows.join("") + "</div>"
}
