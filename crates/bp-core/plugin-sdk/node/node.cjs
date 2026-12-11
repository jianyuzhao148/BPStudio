"use strict"
const {
  acceptsMultiple,
  isArrayType,
  elementType,
  isGenericType,
  isConcreteType,
  typesCompatible,
} = require("./ports.js")

const IMAGE_EXTS = Object.freeze([
  "png", "jpg", "jpeg", "webp", "gif", "bmp", "svg", "tiff", "tif", "avif", "heic", "heif", "ico",
])

const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key)
const asRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
const pin = (id, label, type, multiple) => ({ id, label, type, ...(multiple === undefined ? {} : { multiple }) })
const field = (id, label, type = "Text", editor = "text", extra = {}) => ({ id, label, type, editor, ...extra })
const action = (outputs = {}, next = "done") => ({ outputs, next })
const describe = (ids, labels) => ids.map((id, index) => ({ id, label: labels[index] }))

function shortName(filepath) {
  const text = String(filepath ?? "")
  const parts = text.split(/[\\/]/)
  return parts[parts.length - 1] || text
}

function emitWorkspaceDiff(ctx, diff) {
  if (!diff) return
  if (diff.skipped) {
    if (diff.reason) {
      ctx.trace?.({
        kind: "info",
        title: "工作区变更追踪已跳过",
        summary: diff.reason,
      })
    }
    return
  }
  if (!diff.changes?.length) return
  ctx.trace?.({
    kind: "file",
    status: "completed",
    title: "工作区文件变更 (" + diff.changes.length + ")",
    summary: diff.summary || ("变更 " + diff.changes.length + " 个文件"),
    detail: diff.diffText || "",
    data: {
      mode: diff.mode,
      changes: diff.changes.slice(0, 100),
      totalChanges: diff.changes.length,
    },
  })
}

async function withWorkspaceDiff(ctx, enabled, work) {
  let beforeSnap = null
  if (enabled && ctx.services?.snapshotWorkspace) {
    try { beforeSnap = await ctx.services.snapshotWorkspace(ctx.signal) } catch {}
  }
  try {
    return await work()
  } finally {
    if (beforeSnap && ctx.services?.diffWorkspace && !ctx.signal?.aborted) {
      try {
        const diff = await ctx.services.diffWorkspace(beforeSnap, ctx.signal)
        emitWorkspaceDiff(ctx, diff)
      } catch {}
    }
  }
}

function previewValue(value, typeSpec = null) {
  if (typeof typeSpec?.preview === "function" && value !== undefined) {
    try {
      const custom = typeSpec.preview(value)
      if (typeof custom === "string" && custom.trim()) return custom.trim().slice(0, 80)
    } catch {}
  }
  if (value === undefined) return "undefined"
  if (value === null) return "null"
  if (typeof value === "boolean" || typeof value === "number") return String(value)
  if (typeof value === "string") {
    const clean = value.replace(/\s+/g, " ").trim()
    if (!clean) return '""'
    return clean.length > 48 ? clean.slice(0, 48) + "… (" + value.length + " 字符)" : clean
  }
  if (Array.isArray(value)) {
    if (!value.length) return "空列表 (0)"
    if (value.every((item) => item?.kind === "image")) return value.length + " 张图片"
    if (value.every((item) => item?.kind === "file")) return value.length + " 个文件"
    if (value.every(asRecord)) return value.length + " 行数据"
    return value.length + " 项" + (value.length === 1 ? " · " + previewValue(value[0]) : "")
  }
  if (asRecord(value)) {
    if (value.kind === "image" && typeof value.path === "string") return "图片 · " + shortName(value.path)
    if (value.kind === "file" && typeof value.path === "string") return "文件 · " + shortName(value.path)
    const keys = Object.keys(value)
    if (!keys.length) return "{}"
    const shown = keys.slice(0, 3).join(", ")
    return "{" + shown + (keys.length > 3 ? ", …" : "") + "}"
  }
  return String(value).slice(0, 48)
}

module.exports = {
  IMAGE_EXTS,
  own,
  asRecord,
  pin,
  acceptsMultiple,
  isArrayType,
  elementType,
  isGenericType,
  isConcreteType,
  typesCompatible,
  field,
  action,
  describe,
  emitWorkspaceDiff,
  withWorkspaceDiff,
  previewValue,
}
