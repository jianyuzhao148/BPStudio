"use strict"
const { asRecord } = require("./node.cjs")
const { lookupSpec } = require("./ports.js")
const { autoLayout } = require("./layout.js")

function sanitizeId(raw, fallback = "step") {
  const cleaned = String(raw ?? "").replace(/[^\w.-]/g, "_").replace(/^_+|_+$/g, "")
  return (cleaned && /^[\w.-]{1,80}$/.test(cleaned)) ? cleaned : fallback
}

function compileError(message, loc) {
  const suffix = loc ? "（第 " + loc.line + " 行，第 " + loc.col + " 列）" : ""
  const err = new Error("蓝图脚本编译错误：" + message + suffix)
  err.loc = loc ?? null
  return err
}

function iterSpecs(registry) {
  if (!registry) return []
  if (registry.nodes && typeof registry.nodes.values === "function") return registry.nodes.values()
  if (typeof registry.values === "function") return registry.values()
  if (asRecord(registry.registry)) return Object.values(registry.registry)
  return Object.values(registry)
}

function resolveScriptAlias(registry, method) {
  if (!registry || typeof method !== "string") return null
  if (registry.scriptAliases && typeof registry.scriptAliases.get === "function") {
    return registry.scriptAliases.get(method) ?? null
  }
  for (const spec of iterSpecs(registry)) {
    const s = spec?.script
    if (!s) continue
    if (s.alias === method || (Array.isArray(s.aliases) && s.aliases.includes(method))) {
      return spec.id
    }
  }
  return null
}

function primaryAliasForNode(registry, typeId) {
  if (!registry || typeof typeId !== "string") return null
  if (registry.typeToScriptAlias && typeof registry.typeToScriptAlias.get === "function") {
    return registry.typeToScriptAlias.get(typeId) ?? null
  }
  const spec = lookupSpec(registry, typeId)
  return typeof spec?.script?.alias === "string" ? spec.script.alias : null
}

function paramAliasesForNode(spec) {
  return asRecord(spec?.script?.paramAliases) ? spec.script.paramAliases : {}
}

function defaultDataOutputPin(spec, subgraph) {
  if (!spec) return null
  if (typeof spec.script?.defaultOutput === "string" && spec.script.defaultOutput) {
    return spec.script.defaultOutput
  }
  if (spec.subgraphRole === "call" && Array.isArray(subgraph?.outputs) && subgraph.outputs.length) {
    return subgraph.outputs[0].id
  }
  const dataOut = (spec.outputs ?? []).find((p) => p.type !== "Exec")
  return dataOut?.id ?? null
}

function applyLayoutToDoc(doc, registry, { preserveExistingCoords = false } = {}) {
  const specs = registry?.nodes ?? registry
  const applyScope = (scope) => {
    const { positions } = autoLayout(scope, specs)
    let updated = 0
    for (const node of scope.nodes ?? []) {
      const keep = preserveExistingCoords && node._preservedPos === true
      delete node._preservedPos
      if (keep) continue
      const pos = positions.get(node.id)
      if (pos) {
        node.x = pos.x
        node.y = pos.y
        updated++
      }
    }
    return updated
  }
  const mainNodes = applyScope(doc)
  const subgraphs = []
  for (const sg of doc.subgraphs ?? []) {
    if (!asRecord(sg) || !Array.isArray(sg.nodes) || !Array.isArray(sg.edges)) continue
    subgraphs.push({ id: sg.id || "", name: sg.name || "", nodes: applyScope(sg) })
  }
  return { mainNodes, subgraphs }
}

const META_LINE_RE = /^[ \t]*\/\/\s*@bp-meta\s+(\{.*\})\s*$/m
const META_LINE_GLOBAL_RE = /^[ \t]*\/\/\s*@bp-meta\s+\{.*\}\s*(?:\r?\n)?/gm

function patchBlueprintMeta(source, doc) {
  const raw = String(source ?? "")
  const eol = raw.includes("\r\n") ? "\r\n" : "\n"
  const withoutMeta = raw.replace(META_LINE_GLOBAL_RE, "").replace(/(?:\r?\n)+$/, "")
  const meta = buildScriptMeta(doc)
  if (!meta) return withoutMeta + eol
  return withoutMeta + eol + "// @bp-meta " + JSON.stringify(meta) + eol
}

function extractScriptMeta(source) {
  const match = META_LINE_RE.exec(String(source ?? ""))
  if (!match) return null
  try {
    const parsed = JSON.parse(match[1])
    return asRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function buildScopeMeta(scope) {
  const positions = {}
  const pinLabels = {}
  let hasPos = false
  let hasPinLabels = false
  for (const node of scope?.nodes ?? []) {
    if (Number.isFinite(node.x) && Number.isFinite(node.y)) {
      positions[node.id] = [Math.round(node.x), Math.round(node.y)]
      hasPos = true
    }
    if (asRecord(node.pinLabels) && Object.keys(node.pinLabels).length) {
      pinLabels[node.id] = node.pinLabels
      hasPinLabels = true
    }
  }
  const out = {}
  if (hasPos) out.positions = positions
  if (hasPinLabels) out.pinLabels = pinLabels
  if (Array.isArray(scope?.comments) && scope.comments.length) out.comments = scope.comments
  return out
}

function buildScriptMeta(doc) {
  const meta = buildScopeMeta(doc)
  if (doc?.locked === true) meta.locked = true
  if (Array.isArray(doc?.plugins) && doc.plugins.length) meta.plugins = doc.plugins
  const sgMeta = {}
  for (const sg of doc?.subgraphs ?? []) {
    const item = buildScopeMeta(sg)
    if (Object.keys(item).length) sgMeta[sg.id] = item
  }
  if (Object.keys(sgMeta).length) meta.subgraphs = sgMeta
  return Object.keys(meta).length ? meta : null
}

function applyScopeMeta(scope, meta, { forceLayout = false } = {}) {
  if (!asRecord(scope) || !asRecord(meta)) return
  const positions = asRecord(meta.positions) ? meta.positions : null
  const pinLabels = asRecord(meta.pinLabels) ? meta.pinLabels : null
  for (const node of scope.nodes ?? []) {
    if (!forceLayout && positions && Array.isArray(positions[node.id]) && positions[node.id].length >= 2) {
      const [x, y] = positions[node.id]
      if (Number.isFinite(x) && Number.isFinite(y)) {
        node.x = x
        node.y = y
        node._preservedPos = true
      }
    }
    if (pinLabels && asRecord(pinLabels[node.id]) && !node.pinLabels) {
      node.pinLabels = structuredClone(pinLabels[node.id])
    }
  }
  if (Array.isArray(meta.comments) && meta.comments.length) {
    scope.comments = structuredClone(meta.comments)
  }
}

function applyScriptMeta(doc, meta, { forceLayout = false } = {}) {
  if (!asRecord(doc) || !asRecord(meta)) return
  applyScopeMeta(doc, meta, { forceLayout })
  if (meta.locked === true) doc.locked = true
  if (Array.isArray(meta.plugins) && meta.plugins.length) {
    doc.plugins = structuredClone(meta.plugins)
  }
  if (asRecord(meta.subgraphs)) {
    for (const sg of doc.subgraphs ?? []) {
      if (asRecord(meta.subgraphs[sg.id])) {
        applyScopeMeta(sg, meta.subgraphs[sg.id], { forceLayout })
      }
    }
  }
}

module.exports = {
  sanitizeId,
  compileError,
  lookupSpec,
  resolveScriptAlias,
  primaryAliasForNode,
  paramAliasesForNode,
  defaultDataOutputPin,
  applyLayoutToDoc,
  extractScriptMeta,
  buildScriptMeta,
  applyScriptMeta,
  patchBlueprintMeta,
}
