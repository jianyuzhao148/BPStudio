"use strict"

;(() => {
const GENERIC_TYPES = new Set(["T", "T[]", "Any", "Any[]"])
const CORE_EXEC_PINS = new Set([
  "in", "done", "approved", "rejected", "true", "false",
  "each", "try", "branch0", "branch1", "branch2", "then0", "then1", "then2",
])
const EXEC_PIN_HINTS = new Set([
  ...CORE_EXEC_PINS,
  "failed", "loop", "then", "else",
])

function isArrayType(type) {
  return typeof type === "string" && type.endsWith("[]") && type.length > 2
}

function elementType(type) {
  return isArrayType(type) ? type.slice(0, -2) : null
}

function isGenericType(type) {
  return GENERIC_TYPES.has(type)
}

function isConcreteType(type) {
  return typeof type === "string" && type.length > 0 && type !== "Exec" && !GENERIC_TYPES.has(type)
}

function acceptsMultiple(port, side) {
  return port.multiple ?? (side === "out" && port.type !== "Exec")
}

function resolveType(type, binding) {
  if (!binding) return type
  if (type === "T") return binding
  if (type === "T[]") return binding + "[]"
  return type
}

function typesCompatible(outputType, inputType) {
  if (!outputType || !inputType) return false
  if (outputType === "Exec" || inputType === "Exec") return outputType === "Exec" && inputType === "Exec"
  if (outputType === inputType) return true
  if (outputType === "Any" || inputType === "Any") return true
  if (outputType === "Any[]" || inputType === "Any[]") return isArrayType(outputType === "Any[]" ? inputType : outputType)
  if (outputType === "T" || inputType === "T") return true
  if (outputType === "T[]" || inputType === "T[]") return isArrayType(outputType === "T[]" ? inputType : outputType)
  return false
}

function applyBinding(port, binding) {
  const nextType = resolveType(port.type, binding)
  return nextType === port.type ? port : { ...port, type: nextType }
}

function applyLabelOverride(port, side, pinLabels) {
  const override = pinLabels?.[side]?.[port.id]
  if (typeof override !== "string") return port
  const trimmed = override.trim()
  return trimmed && trimmed !== port.label ? { ...port, label: trimmed } : port
}

function resolvePorts(instance, spec, variable, binding = null, subgraph = null, workflowDoc = null) {
  const custom = instance.custom ?? []
  const inputs = spec.inputs ?? []
  const declaredInputs = spec.missing
    ? inputs.filter((port) => !custom.some((pin) => pin?.id === port.id))
    : inputs
  const ports = {
    in: [...declaredInputs, ...custom].map((port) => applyBinding(port, binding)),
    out: [...(spec.outputs ?? [])].map((port) => applyBinding(port, binding)),
  }
  if (variable && spec.variableAccess) {
    const value = { id: "value", label: "值", type: variable.type }
    if (spec.variableAccess === "set") ports.in.push(value)
    ports.out.push(value)
  }
  if (subgraph && spec.subgraphRole) {
    if (spec.subgraphRole === "call") {
      for (const p of subgraph.inputs ?? []) ports.in.push({ ...p })
      for (const p of subgraph.outputs ?? []) ports.out.push({ ...p })
    } else if (spec.subgraphRole === "input") {
      for (const p of subgraph.inputs ?? []) ports.out.push({ ...p })
    } else if (spec.subgraphRole === "output") {
      for (const p of subgraph.outputs ?? []) ports.in.push({ ...p })
    }
  }
  if (workflowDoc && spec.workflowRole) {
    if (spec.workflowRole === "input") {
      for (const p of workflowDoc.inputs ?? []) ports.out.push({ ...p })
    } else if (spec.workflowRole === "output") {
      for (const p of workflowDoc.outputs ?? []) ports.in.push({ ...p })
    }
  }
  const pinLabels = instance?.pinLabels
  if (pinLabels && typeof pinLabels === "object") {
    ports.in = ports.in.map((port) => applyLabelOverride(port, "in", pinLabels))
    ports.out = ports.out.map((port) => applyLabelOverride(port, "out", pinLabels))
  }
  return ports
}

function extractBinding(genericType, peerType) {
  if (genericType === "T" && isConcreteType(peerType)) return peerType
  if (genericType === "T[]" && isArrayType(peerType)) {
    const inner = elementType(peerType)
    if (isConcreteType(inner)) return inner
  }
  return null
}

function lookupSpec(specs, typeId) {
  if (!specs || typeof typeId !== "string") return undefined
  if (specs.nodes && typeof specs.nodes.get === "function") return specs.nodes.get(typeId)
  if (typeof specs.get === "function") return specs.get(typeId)
  if (specs.registry && typeof specs.registry === "object" && !Array.isArray(specs.registry)) {
    return specs.registry[typeId]
  }
  return specs[typeId]
}

function isExecEdge(edge, nodeById, specs) {
  const fromNode = nodeById?.get ? nodeById.get(edge?.from?.nodeId) : nodeById?.[edge?.from?.nodeId]
  const toNode = nodeById?.get ? nodeById.get(edge?.to?.nodeId) : nodeById?.[edge?.to?.nodeId]
  const fromSpec = fromNode && lookupSpec(specs, fromNode.typeId)
  const toSpec = toNode && lookupSpec(specs, toNode.typeId)
  const fromPin = fromSpec?.outputs?.find((pin) => pin.id === edge?.from?.pinId)
  if (fromPin) return fromPin.type === "Exec"
  const toPin = toSpec?.inputs?.find((pin) => pin.id === edge?.to?.pinId)
  if (toPin) return toPin.type === "Exec"
  return EXEC_PIN_HINTS.has(edge?.from?.pinId) || EXEC_PIN_HINTS.has(edge?.to?.pinId)
}

function inferTypeBindings(doc, specs, edgesOverride, activeSubgraph = null) {
  const nodes = new Map((doc?.nodes ?? []).map((node) => [node.id, node]))
  const variables = new Map((doc?.variables ?? []).map((variable) => [variable.id, variable]))
  const subgraphs = new Map((doc?.subgraphs ?? []).map((sg) => [sg.id, sg]))
  const edges = edgesOverride ?? doc?.edges ?? []
  const bindings = new Map()
  const maxPasses = Math.max(1, nodes.size)
  for (let pass = 0; pass < maxPasses; pass++) {
    let changed = false
    for (const edge of edges) {
      const fromNode = nodes.get(edge?.from?.nodeId)
      const toNode = nodes.get(edge?.to?.nodeId)
      if (!fromNode || !toNode) continue
      const fromSpec = lookupSpec(specs, fromNode.typeId)
      const toSpec = lookupSpec(specs, toNode.typeId)
      if (!fromSpec || !toSpec) continue
      const fromSg = fromSpec.subgraphRole === "call" ? subgraphs.get(fromNode.config?.subgraphId) : activeSubgraph
      const toSg = toSpec.subgraphRole === "call" ? subgraphs.get(toNode.config?.subgraphId) : activeSubgraph
      const wfDoc = activeSubgraph ? null : doc
      const fromPorts = resolvePorts(fromNode, fromSpec, variables.get(fromNode.config?.variableId), bindings.get(fromNode.id), fromSg, wfDoc)
      const toPorts = resolvePorts(toNode, toSpec, variables.get(toNode.config?.variableId), bindings.get(toNode.id), toSg, wfDoc)
      const outPort = fromPorts.out.find((port) => port.id === edge.from.pinId)
      const inPort = toPorts.in.find((port) => port.id === edge.to.pinId)
      if (!outPort || !inPort) continue
      if (!bindings.has(toNode.id)) {
        const inferred = extractBinding(inPort.type, outPort.type)
        if (inferred) {
          bindings.set(toNode.id, inferred)
          changed = true
        }
      }
      if (!bindings.has(fromNode.id)) {
        const inferred = extractBinding(outPort.type, inPort.type)
        if (inferred) {
          bindings.set(fromNode.id, inferred)
          changed = true
        }
      }
    }
    if (!changed) break
  }
  return bindings
}

function formatSummary(node, spec) {
  const rule = spec?.summary
  if (!rule) return ""
  const config = { ...(spec.defaults ?? {}), ...(node?.config ?? {}) }
  const read = (entry) => {
    if (!entry) return ""
    if (typeof entry === "string") return entry
    const raw = config[entry.field]
    if (entry.map && Object.prototype.hasOwnProperty.call(entry.map, raw)) {
      return read(entry.map[raw])
    }
    const text = raw === undefined || raw === null ? "" : String(raw).trim()
    return text || entry.fallback || ""
  }
  return read(rule)
}

function buildMissingNodeSpec(node, scope, specs, missingPlugin = null, { dynamicInputs = true } = {}) {
  const inIds = new Map()
  const outIds = new Map()
  const byId = new Map((scope?.nodes ?? []).map((item) => [item.id, item]))
  const peerPortType = (nodeId, pinId, side) => {
    const peer = byId.get(nodeId)
    const peerSpec = peer && lookupSpec(specs, peer.typeId)
    const list = side === "in" ? peerSpec?.inputs : peerSpec?.outputs
    return list?.find((port) => port.id === pinId)?.type ?? null
  }
  for (const edge of scope?.edges ?? []) {
    if (edge?.to?.nodeId === node?.id && typeof edge.to.pinId === "string" && !inIds.has(edge.to.pinId)) {
      const peerType = peerPortType(edge.from?.nodeId, edge.from?.pinId, "out")
      const isExec = peerType === "Exec" || (!peerType && EXEC_PIN_HINTS.has(edge.to.pinId))
      inIds.set(edge.to.pinId, { id: edge.to.pinId, label: edge.to.pinId, type: isExec ? "Exec" : "Any", multiple: true })
    }
    if (edge?.from?.nodeId === node?.id && typeof edge.from.pinId === "string" && !outIds.has(edge.from.pinId)) {
      const peerType = peerPortType(edge.to?.nodeId, edge.to?.pinId, "in")
      const isExec = peerType === "Exec" || (!peerType && EXEC_PIN_HINTS.has(edge.from.pinId))
      outIds.set(edge.from.pinId, { id: edge.from.pinId, label: edge.from.pinId, type: isExec ? "Exec" : "Any", multiple: true })
    }
  }
  return {
    id: node?.typeId ?? "unknown",
    label: node?.name || ("缺失节点 · " + (node?.typeId ?? "unknown")),
    mode: "action",
    style: "missing",
    glyph: "alert",
    width: 248,
    version: Number.isInteger(node?.version) && node.version >= 1 ? node.version : 1,
    inputs: [...inIds.values()],
    outputs: [...outIds.values()],
    fields: [],
    defaults: {},
    steps: [],
    dynamicInputs,
    missing: true,
    missingPlugin: missingPlugin ? { ...missingPlugin } : null,
  }
}

const api = {
  CORE_EXEC_PINS,
  EXEC_PIN_HINTS,
  isArrayType,
  elementType,
  isGenericType,
  isConcreteType,
  acceptsMultiple,
  resolveType,
  typesCompatible,
  lookupSpec,
  isExecEdge,
  resolvePorts,
  inferTypeBindings,
  formatSummary,
  buildMissingNodeSpec,
}

if (typeof module === "object" && module.exports) module.exports = api
else globalThis.blueprintPorts = api
})()
