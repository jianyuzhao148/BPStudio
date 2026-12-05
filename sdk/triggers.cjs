"use strict"
const { asRecord } = require("./node.cjs")
const { lookupSpec } = require("./ports.js")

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

module.exports = {
  parseCronExpression,
  validateCronExpression,
  matchesCron,
  cronMinuteKey,
  nextCronTime,
  extractTriggerNodes,
  describeScheduleConfig,
}
