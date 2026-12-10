"use strict"
const { asRecord, field } = require("./node.cjs")
const { lookupSpec } = require("./ports.js")

const TRIGGER_CONCURRENCY_MODES = Object.freeze(["queue", "parallel", "keyed", "skip"])
const DEFAULT_TRIGGER_MAX_CONCURRENCY = 4
const MAX_TRIGGER_CONCURRENCY = 16
const MAX_GLOBAL_CONCURRENT_RUNS = 16
const DEFAULT_MAX_PENDING_QUEUE = 200

const CRON_FIELD_LIMITS = [
  { name: "分钟", min: 0, max: 59 },
  { name: "小时", min: 0, max: 23 },
  { name: "日期", min: 1, max: 31 },
  { name: "月份", min: 1, max: 12 },
  { name: "星期", min: 0, max: 7 },
]

function parseCronField(raw, { name, min, max }, normalizeDow = false) {
  const token = String(raw ?? "").trim()
  if (!token) return { ok: false, error: name + "字段不能为空" }
  const values = new Set()
  const parts = token.split(",")
  for (const part of parts) {
    const piece = part.trim()
    if (!piece) return { ok: false, error: name + "字段包含空片段" }
    const slashSplit = piece.split("/")
    if (slashSplit.length > 2) return { ok: false, error: name + "字段步长语法无效：" + piece }
    const [rangeRaw, stepRaw] = slashSplit
    let step = 1
    if (stepRaw !== undefined) {
      if (!/^\d+$/.test(stepRaw)) return { ok: false, error: name + "字段步长必须是正整数：" + piece }
      step = Number(stepRaw)
      if (!Number.isInteger(step) || step < 1) return { ok: false, error: name + "字段步长必须 ≥ 1：" + piece }
    }
    let start
    let end
    if (rangeRaw === "*") {
      start = min
      end = normalizeDow ? 6 : max
    } else if (rangeRaw.includes("-")) {
      const bounds = rangeRaw.split("-")
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1])) {
        return { ok: false, error: name + "字段区间语法无效：" + piece }
      }
      start = Number(bounds[0])
      end = Number(bounds[1])
      if (start < min || end > max || start > end) {
        return { ok: false, error: name + "字段范围越界（允许 " + min + "-" + max + "）：" + piece }
      }
    } else {
      if (!/^\d+$/.test(rangeRaw)) return { ok: false, error: name + "字段数值无效：" + piece }
      start = Number(rangeRaw)
      if (start < min || start > max) {
        return { ok: false, error: name + "字段值越界（允许 " + min + "-" + max + "）：" + piece }
      }
      end = stepRaw !== undefined ? (normalizeDow ? 6 : max) : start
    }
    for (let v = start; v <= end; v += step) {
      values.add(normalizeDow && v === 7 ? 0 : v)
    }
  }
  return { ok: true, values, wildcard: token === "*" }
}

function parseCronExpression(expr) {
  const cleaned = String(expr ?? "").trim().replace(/\s+/g, " ")
  if (!cleaned) return { ok: false, error: "Cron 表达式不能为空" }
  const parts = cleaned.split(" ")
  if (parts.length !== 5) {
    return { ok: false, error: "Cron 表达式必须包含 5 段（分 时 日 月 周），例如 */5 * * * *" }
  }
  const fields = []
  for (let i = 0; i < 5; i++) {
    const parsed = parseCronField(parts[i], CRON_FIELD_LIMITS[i], i === 4)
    if (!parsed.ok) return parsed
    fields.push(parsed)
  }
  return {
    ok: true,
    expression: cleaned,
    minute: fields[0],
    hour: fields[1],
    dayOfMonth: fields[2],
    month: fields[3],
    dayOfWeek: fields[4],
  }
}

function validateCronExpression(expr) {
  const parsed = parseCronExpression(expr)
  return parsed.ok ? { ok: true, expression: parsed.expression } : { ok: false, error: parsed.error }
}

function matchesCron(expr, date = new Date()) {
  const parsed = typeof expr === "string" ? parseCronExpression(expr) : expr
  if (!parsed?.ok) return false
  const minute = date.getMinutes()
  const hour = date.getHours()
  const dom = date.getDate()
  const month = date.getMonth() + 1
  const dow = date.getDay()
  if (!parsed.minute.values.has(minute)) return false
  if (!parsed.hour.values.has(hour)) return false
  if (!parsed.month.values.has(month)) return false
  // Standard Vixie cron: if both DOM and DOW are restricted, either matching fires
  if (!parsed.dayOfMonth.wildcard && !parsed.dayOfWeek.wildcard) {
    return parsed.dayOfMonth.values.has(dom) || parsed.dayOfWeek.values.has(dow)
  }
  return parsed.dayOfMonth.values.has(dom) && parsed.dayOfWeek.values.has(dow)
}

function cronMinuteKey(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0")
  return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate())
    + " " + pad(date.getHours()) + ":" + pad(date.getMinutes())
}

function nextCronTime(expr, fromDate = new Date()) {
  const parsed = parseCronExpression(expr)
  if (!parsed.ok) return null
  const cursor = new Date(fromDate.getTime())
  cursor.setSeconds(0, 0)
  cursor.setMinutes(cursor.getMinutes() + 1)
  // Search up to 366 days ahead (527040 minutes)
  for (let i = 0; i < 527040; i++) {
    if (matchesCron(parsed, cursor)) return new Date(cursor.getTime())
    cursor.setMinutes(cursor.getMinutes() + 1)
  }
  return null
}

function extractTriggerNodes(doc, registryOrNodes) {
  if (!asRecord(doc) || !Array.isArray(doc.nodes)) return []
  const list = []
  for (const node of doc.nodes) {
    const spec = lookupSpec(registryOrNodes, node?.typeId)
    if (!spec?.trigger?.kind) continue
    list.push({
      nodeId: node.id,
      typeId: node.typeId,
      kind: spec.trigger.kind,
      label: (typeof node.name === "string" && node.name.trim()) ? node.name.trim() : spec.label,
      config: { ...(spec.defaults ?? {}), ...(node.config ?? {}) },
      node,
      spec,
    })
  }
  return list
}

function describeScheduleConfig(config) {
  const mode = config?.mode === "cron" ? "cron" : "interval"
  if (mode === "cron") return "Cron: " + String(config?.cron ?? "").trim()
  const sec = Math.max(5, Number(config?.intervalSec ?? 300) || 300)
  if (sec % 3600 === 0) return "每 " + (sec / 3600) + " 小时"
  if (sec % 60 === 0) return "每 " + (sec / 60) + " 分钟"
  return "每 " + sec + " 秒"
}

function clampTriggerConcurrency(raw, fallback = DEFAULT_TRIGGER_MAX_CONCURRENCY) {
  const num = Number(raw)
  if (!Number.isFinite(num)) return Math.min(MAX_TRIGGER_CONCURRENCY, Math.max(1, Math.floor(Number(fallback) || 1)))
  return Math.min(MAX_TRIGGER_CONCURRENCY, Math.max(1, Math.floor(num)))
}

function resolveTriggerConcurrency(item) {
  const specTrigger = item?.spec?.trigger ?? {}
  const cfg = item?.config ?? {}
  const defaultMode = TRIGGER_CONCURRENCY_MODES.includes(specTrigger.concurrency) ? specTrigger.concurrency : "queue"
  const mode = TRIGGER_CONCURRENCY_MODES.includes(cfg.concurrencyMode) ? cfg.concurrencyMode : defaultMode
  const queue = specTrigger.queue === "all" ? "all" : "coalesce"
  const groupKeyField = typeof specTrigger.groupKeyField === "string" ? specTrigger.groupKeyField.trim() : ""
  const defaultMax = mode === "queue"
    ? 1
    : clampTriggerConcurrency(specTrigger.maxConcurrency, mode === "skip" ? 1 : DEFAULT_TRIGGER_MAX_CONCURRENCY)
  const maxConcurrency = mode === "queue"
    ? 1
    : clampTriggerConcurrency(cfg.maxConcurrency ?? specTrigger.maxConcurrency, defaultMax)
  return { mode, maxConcurrency, queue, groupKeyField }
}

function triggerConcurrencyDefaults({ concurrencyMode = "queue", maxConcurrency = DEFAULT_TRIGGER_MAX_CONCURRENCY } = {}) {
  const mode = TRIGGER_CONCURRENCY_MODES.includes(concurrencyMode) ? concurrencyMode : "queue"
  return {
    concurrencyMode: mode,
    maxConcurrency: clampTriggerConcurrency(maxConcurrency, DEFAULT_TRIGGER_MAX_CONCURRENCY),
  }
}

function triggerConcurrencyFields({ defaultMode = "queue", includeKeyed = false } = {}) {
  const options = [
    ["queue", "串行排队" + (defaultMode === "queue" ? "（默认，逐轮完成）" : "（逐轮完成）")],
    ["parallel", "并发多实例" + (defaultMode === "parallel" ? "（默认，互不阻塞）" : "（互不阻塞，推荐回调/多任务）")],
  ]
  if (includeKeyed) {
    options.push(["keyed", "按会话分组并发" + (defaultMode === "keyed" ? "（默认，同会话保序、跨会话并发）" : "（同会话保序、跨会话并发）")])
  }
  options.push(["skip", "忙时跳过" + (defaultMode === "skip" ? "（默认，不排队积压）" : "（不排队积压）")])
  return [
    field("concurrencyMode", "并发策略", "Text", "select", { options }),
    field("maxConcurrency", "最大并发数（1–16）", "Number", "select", {
      when: ["concurrencyMode", includeKeyed ? ["parallel", "keyed"] : "parallel"],
      options: [
        [2, "2 并发"],
        [4, "4 并发"],
        [6, "6 并发"],
        [8, "8 并发"],
        [12, "12 并发"],
        [16, "16 并发"],
      ],
    }),
  ]
}

function resolveEventGroupKey(item, payload, policy) {
  let raw = payload?.groupKey
  if ((raw === undefined || raw === null || raw === "") && policy?.groupKeyField) {
    raw = payload?.[policy.groupKeyField]
  }
  const clean = raw !== undefined && raw !== null && String(raw).trim() ? String(raw).trim() : "__default__"
  return item.nodeId + "::" + clean
}

function fallbackRunId() {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID()
  const hex = () => Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, "0")
  return (hex() + "-" + hex().slice(0, 4) + "-4" + hex().slice(1, 4) + "-a" + hex().slice(1, 4) + "-" + hex() + hex().slice(0, 4)).slice(0, 36)
}

function createTriggerDispatcher({
  specs = [],
  managedRuns = false,
  isBusy = () => false,
  isActive = () => true,
  maxPending = DEFAULT_MAX_PENDING_QUEUE,
  nowFn = () => new Date(),
  createRunId = fallbackRunId,
  getHooks = () => null,
  onLaunch,
  onFire,
  onStatus,
  onLog,
} = {}) {
  const specById = new Map(specs.map((item) => [item.nodeId, item]))
  const activeRuns = new Map()
  const activeCountByNode = new Map()
  const activeKeys = new Set()
  const pendingQueue = []
  let draining = false
  let drainAgain = false

  function getNodeStats(nodeId) {
    const item = specById.get(nodeId)
    const policy = resolveTriggerConcurrency(item)
    const activeCount = activeCountByNode.get(nodeId) ?? 0
    let pendingCount = 0
    for (const entry of pendingQueue) {
      if (entry.nodeId === nodeId) pendingCount++
    }
    return { activeCount, maxConcurrency: policy.maxConcurrency, pendingCount, mode: policy.mode }
  }

  function formatConcurrencyDetail(stats, fallback = "") {
    if (stats.activeCount > 0 && stats.pendingCount > 0) {
      return stats.maxConcurrency > 1
        ? ("并发运行 " + stats.activeCount + "/" + stats.maxConcurrency + " · 排队 " + stats.pendingCount)
        : ("当前蓝图运行中，已排队 " + stats.pendingCount + " 项")
    }
    if (stats.pendingCount > 0) {
      return "当前蓝图运行中，已排队等待本轮结束" + (stats.pendingCount > 1 ? "（排队 " + stats.pendingCount + "）" : "")
    }
    if (stats.activeCount > 0 && stats.maxConcurrency > 1) {
      return "并发运行 " + stats.activeCount + "/" + stats.maxConcurrency
    }
    return fallback
  }

  function emitNodeStats(nodeId, extra = {}) {
    const stats = getNodeStats(nodeId)
    const autoDetail = formatConcurrencyDetail(stats)
    const patch = {
      activeCount: stats.activeCount,
      maxConcurrency: stats.maxConcurrency,
      pendingCount: stats.pendingCount,
      concurrencyMode: stats.mode,
      ...(autoDetail && extra.detail === undefined ? { detail: autoDetail } : {}),
      ...extra,
    }
    onStatus?.(nodeId, patch)
    return stats
  }

  function canLaunchNow(nodeId, groupKey, policy) {
    if (isBusy()) return false
    const activeForNode = activeCountByNode.get(nodeId) ?? 0
    if (activeForNode >= policy.maxConcurrency) return false
    if (policy.mode === "keyed" && activeKeys.has(groupKey)) return false
    return true
  }

  function release(runId) {
    const rec = activeRuns.get(runId)
    if (!rec) return false
    activeRuns.delete(runId)
    const nextCount = Math.max(0, (activeCountByNode.get(rec.nodeId) ?? 1) - 1)
    if (nextCount > 0) activeCountByNode.set(rec.nodeId, nextCount)
    else activeCountByNode.delete(rec.nodeId)
    if (rec.mode === "keyed") {
      let stillActive = false
      for (const other of activeRuns.values()) {
        if (other.mode === "keyed" && other.groupKey === rec.groupKey) {
          stillActive = true
          break
        }
      }
      if (!stillActive) activeKeys.delete(rec.groupKey)
    }
    const stats = getNodeStats(rec.nodeId)
    emitNodeStats(rec.nodeId, { _restoredIdle: stats.activeCount === 0 && stats.pendingCount === 0 })
    return true
  }

  async function launch(item, event, groupKey, policy, { suppressDrain = false } = {}) {
    const runId = createRunId()
    const firedEvent = { ...event, runId, groupKey }
    activeRuns.set(runId, { nodeId: item.nodeId, groupKey, mode: policy.mode })
    activeCountByNode.set(item.nodeId, (activeCountByNode.get(item.nodeId) ?? 0) + 1)
    if (policy.mode === "keyed") activeKeys.add(groupKey)
    onLaunch?.(item, firedEvent, getNodeStats(item.nodeId))
    emitNodeStats(item.nodeId)
    try {
      await onFire?.(firedEvent, { runId, groupKey, policy })
    } catch (error) {
      if (managedRuns) release(runId)
      const msg = error?.message || String(error)
      emitNodeStats(item.nodeId, {
        state: "error",
        error: msg,
        detail: "触发执行失败：" + msg,
      })
      onLog?.(item.nodeId, "触发执行失败：" + msg, "error")
    } finally {
      if (!managedRuns) {
        release(runId)
        if (!suppressDrain && isActive() && pendingQueue.length) {
          void drain()
        }
      }
    }
  }

  async function dispatch(item, payload = {}) {
    if (!isActive()) return { status: "stopped" }
    const policy = resolveTriggerConcurrency(item)
    const firedAt = new Date(nowFn().getTime()).toISOString()
    const groupKey = resolveEventGroupKey(item, payload, policy)
    const event = {
      nodeId: item.nodeId,
      typeId: item.typeId,
      kind: item.kind,
      label: item.label,
      source: "trigger",
      firedAt,
      groupKey,
      payload: { ...payload, firedAt },
    }
    if (!canLaunchNow(item.nodeId, groupKey, policy)) {
      if (policy.mode === "skip") {
        onLog?.(item.nodeId, "触发器忙碌中（策略：忙时跳过），已忽略本次事件", "info")
        emitNodeStats(item.nodeId, { detail: "忙碌中，已跳过新触发事件" })
        return { status: "skipped" }
      }
      if (policy.queue !== "all") {
        const existing = pendingQueue.find((entry) =>
          entry.nodeId === item.nodeId && (policy.mode !== "keyed" || entry.groupKey === groupKey)
        )
        if (existing) {
          const hooks = getHooks?.(item.nodeId)
          if (typeof hooks?.coalescePending === "function") {
            hooks.coalescePending(existing.event, event)
          }
          existing.event = event
          existing.policy = policy
        } else {
          pendingQueue.push({ nodeId: item.nodeId, event, groupKey, policy })
        }
      } else {
        if (pendingQueue.length >= maxPending) {
          pendingQueue.shift()
          onLog?.(item.nodeId, "触发器排队已达上限（" + maxPending + "），已丢弃最早一条待处理事件", "warn")
        }
        pendingQueue.push({ nodeId: item.nodeId, event, groupKey, policy })
      }
      emitNodeStats(item.nodeId)
      return { status: "queued" }
    }
    await launch(item, event, groupKey, policy)
    return { status: "fired" }
  }

  async function drain() {
    if (!isActive()) return
    if (draining) {
      drainAgain = true
      return
    }
    draining = true
    try {
      do {
        drainAgain = false
        while (isActive() && pendingQueue.length) {
          const batch = []
          while (isActive() && pendingQueue.length) {
            const idx = pendingQueue.findIndex((entry) => canLaunchNow(entry.nodeId, entry.groupKey, entry.policy))
            if (idx < 0) break
            const [entry] = pendingQueue.splice(idx, 1)
            const item = specById.get(entry.nodeId)
            if (!item) continue
            const hooks = getHooks?.(item.nodeId)
            if (typeof hooks?.preparePending === "function") {
              try { await hooks.preparePending(entry.event) } catch {}
            }
            if (!isActive()) break
            if (!canLaunchNow(entry.nodeId, entry.groupKey, entry.policy)) {
              pendingQueue.unshift(entry)
              break
            }
            batch.push(launch(item, entry.event, entry.groupKey, entry.policy, { suppressDrain: true }))
          }
          if (!batch.length) break
          await Promise.allSettled(batch)
          if (managedRuns) break
        }
      } while (drainAgain && isActive() && pendingQueue.length)
    } finally {
      draining = false
      drainAgain = false
    }
  }

  function notifyRunFinished(runId) {
    if (runId) release(runId)
    return drain()
  }

  function clear() {
    activeRuns.clear()
    activeCountByNode.clear()
    activeKeys.clear()
    pendingQueue.length = 0
    drainAgain = false
  }

  return {
    dispatch,
    drain,
    notifyRunFinished,
    release,
    clear,
    getNodeStats,
    getActiveCount: () => activeRuns.size,
    getPendingCount: () => pendingQueue.length,
  }
}

module.exports = {
  TRIGGER_CONCURRENCY_MODES,
  DEFAULT_TRIGGER_MAX_CONCURRENCY,
  MAX_TRIGGER_CONCURRENCY,
  MAX_GLOBAL_CONCURRENT_RUNS,
  DEFAULT_MAX_PENDING_QUEUE,
  parseCronExpression,
  validateCronExpression,
  matchesCron,
  cronMinuteKey,
  nextCronTime,
  extractTriggerNodes,
  describeScheduleConfig,
  clampTriggerConcurrency,
  resolveTriggerConcurrency,
  triggerConcurrencyDefaults,
  triggerConcurrencyFields,
  resolveEventGroupKey,
  createTriggerDispatcher,
}
