"use strict"
const { asRecord } = require("./node.cjs")

const LIVE_TASK_SOURCES = Object.freeze(["desktop", "cli", "web"])
const LIVE_TASK_KINDS = Object.freeze(["running", "watching", "scheduled"])
const VALID_LIVE_TASK_ID = /^[a-zA-Z0-9:_-]{1,120}$/
const DEFAULT_LIVE_SYNC_PORT = 45195
const LIVE_TASK_HEARTBEAT_MS = 4000
const LIVE_TASK_STALE_MS = 22000
const MAX_LIVE_TASK_BODY_BYTES = 128 * 1024

function clampText(value, maxLen = 240) {
  if (typeof value !== "string") return ""
  const clean = value.trim()
  return clean.length > maxLen ? clean.slice(0, maxLen) : clean
}

function sanitizePreview(raw) {
  if (!asRecord(raw)) return null
  const nodes = Array.isArray(raw.nodes)
    ? raw.nodes.slice(0, 64).filter(asRecord).map((n) => ({
      id: clampText(String(n.id ?? ""), 80),
      x: Number.isFinite(Number(n.x)) ? Math.round(Number(n.x)) : 0,
      y: Number.isFinite(Number(n.y)) ? Math.round(Number(n.y)) : 0,
      w: Number.isFinite(Number(n.w)) ? Math.max(20, Math.min(800, Math.round(Number(n.w)))) : 200,
      h: Number.isFinite(Number(n.h)) ? Math.max(20, Math.min(800, Math.round(Number(n.h)))) : 84,
      style: clampText(String(n.style ?? "data"), 32) || "data",
      ...(typeof n.color === "string" && /^#[0-9a-f]{6}$/i.test(n.color) ? { color: n.color } : {}),
      ...(typeof n.triggerKind === "string" && n.triggerKind ? { triggerKind: clampText(n.triggerKind, 40) } : {}),
    }))
    : []
  const edges = Array.isArray(raw.edges)
    ? raw.edges.slice(0, 128).filter(asRecord).map((e) => ({
      from: clampText(String(e.from ?? ""), 80),
      to: clampText(String(e.to ?? ""), 80),
      exec: e.exec === true,
    }))
    : []
  const rc = asRecord(raw.riskCounts) ? raw.riskCounts : {}
  return {
    name: clampText(String(raw.name ?? ""), 120),
    locked: raw.locked === true,
    demo: raw.demo === true,
    nodeCount: Number.isFinite(Number(raw.nodeCount)) ? Math.max(0, Math.floor(Number(raw.nodeCount))) : nodes.length,
    riskCounts: {
      sideEffect: Math.max(0, Math.floor(Number(rc.sideEffect) || 0)),
      cost: Math.max(0, Math.floor(Number(rc.cost) || 0)),
      gate: Math.max(0, Math.floor(Number(rc.gate) || 0)),
    },
    nodes,
    edges,
  }
}

function sanitizeLiveTask(raw, now = Date.now()) {
  if (!asRecord(raw)) return null
  const id = clampText(String(raw.id ?? ""), 120)
  if (!VALID_LIVE_TASK_ID.test(id)) return null
  const kind = LIVE_TASK_KINDS.includes(raw.kind) ? raw.kind : null
  const source = LIVE_TASK_SOURCES.includes(raw.source) ? raw.source : null
  if (!kind || !source) return null
  const originId = clampText(String(raw.originId ?? ""), 80)
  if (!originId) return null
  const startedAt = Number.isFinite(Number(raw.startedAt)) ? Number(raw.startedAt) : now
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : now
  const heartbeatAt = Number.isFinite(Number(raw.heartbeatAt)) ? Number(raw.heartbeatAt) : now
  const progress = Number.isFinite(Number(raw.progress))
    ? Math.max(0, Math.min(100, Math.round(Number(raw.progress))))
    : null
  const activeNodeIds = Array.isArray(raw.activeNodeIds)
    ? raw.activeNodeIds.slice(0, 64).map((s) => clampText(String(s ?? ""), 80)).filter(Boolean)
    : []
  const pid = Number.isInteger(Number(raw.pid)) && Number(raw.pid) > 0 ? Number(raw.pid) : null
  return {
    version: 1,
    id,
    kind,
    source,
    originId,
    ...(pid ? { pid } : {}),
    runId: clampText(String(raw.runId ?? ""), 80),
    tabId: clampText(String(raw.tabId ?? ""), 80),
    name: clampText(String(raw.name ?? ""), 120) || "未命名蓝图",
    file: clampText(String(raw.file ?? ""), 500),
    workspace: clampText(String(raw.workspace ?? ""), 500),
    summary: clampText(String(raw.summary ?? ""), 160),
    statusText: clampText(String(raw.statusText ?? ""), 240),
    metaRight: clampText(String(raw.metaRight ?? ""), 80),
    phase: clampText(String(raw.phase ?? (kind === "running" ? "running" : "watching")), 24),
    ...(progress !== null ? { progress } : {}),
    nodeCount: Number.isFinite(Number(raw.nodeCount)) ? Math.max(0, Math.floor(Number(raw.nodeCount))) : 0,
    locked: raw.locked === true,
    startedAt,
    updatedAt,
    heartbeatAt,
    preview: sanitizePreview(raw.preview),
    activeNodeIds,
    canStop: raw.canStop !== false,
  }
}

function liveTaskSourceLabel(source) {
  if (source === "desktop") return "桌面端"
  if (source === "cli") return "CLI"
  if (source === "web") return "Web"
  return String(source || "外部")
}

function isLocalhostOrigin(origin) {
  if (typeof origin !== "string" || !origin) return false
  return /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(origin.trim())
}

module.exports = {
  LIVE_TASK_SOURCES,
  LIVE_TASK_KINDS,
  VALID_LIVE_TASK_ID,
  DEFAULT_LIVE_SYNC_PORT,
  LIVE_TASK_HEARTBEAT_MS,
  LIVE_TASK_STALE_MS,
  MAX_LIVE_TASK_BODY_BYTES,
  sanitizeLiveTask,
  liveTaskSourceLabel,
  isLocalhostOrigin,
}
