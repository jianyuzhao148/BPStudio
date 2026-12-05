"use strict"
const { asRecord } = require("../sdk/node.cjs")

const MAX_TRACE_EVENTS = 200
const MAX_TRACE_TEXT = 16384
const ALLOWED_TRACE_KINDS = new Set(["input", "turn", "reasoning", "tool", "message", "file", "output", "error", "info"])

function trimText(value, limit = MAX_TRACE_TEXT) {
  const text = String(value ?? "")
  if (text.length <= limit) return { text, truncated: false, totalLength: text.length }
  return {
    text: text.slice(0, limit) + "\n… [已截断，共 " + text.length + " 字符]",
    truncated: true,
    totalLength: text.length,
  }
}

function sanitizeTraceData(value, depth = 0) {
  if (value === undefined || value === null) return value
  if (typeof value === "boolean" || typeof value === "number") return value
  if (typeof value === "string") return trimText(value, MAX_TRACE_TEXT).text
  if (depth >= 5) return trimText(String(value), 256).text
  if (Array.isArray(value)) {
    const cap = 60
    const slice = value.slice(0, cap).map((item) => sanitizeTraceData(item, depth + 1))
    if (value.length > cap) slice.push("… 共 " + value.length + " 项")
    return slice
  }
  if (asRecord(value)) {
    const out = {}
    const entries = Object.entries(value)
    const cap = 50
    for (const [key, item] of entries.slice(0, cap)) {
      if (item === undefined) continue
      out[key] = sanitizeTraceData(item, depth + 1)
    }
    if (entries.length > cap) out["…"] = "省略其余 " + (entries.length - cap) + " 个字段"
    return out
  }
  return trimText(String(value), 512).text
}

function formatOutputDetail(value) {
  if (value === undefined) return null
  if (typeof value === "string") {
    const trimmed = trimText(value, MAX_TRACE_TEXT)
    return { kind: "text", text: trimmed.text, truncated: trimmed.truncated, totalLength: trimmed.totalLength }
  }
  let raw
  try {
    raw = JSON.stringify(value, null, 2)
  } catch {
    raw = String(value)
  }
  const trimmed = trimText(raw, MAX_TRACE_TEXT)
  return { kind: "json", text: trimmed.text, truncated: trimmed.truncated, totalLength: trimmed.totalLength }
}

module.exports = {
  MAX_TRACE_EVENTS,
  MAX_TRACE_TEXT,
  ALLOWED_TRACE_KINDS,
  trimText,
  sanitizeTraceData,
  formatOutputDetail,
}
