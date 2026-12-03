"use strict"

;(() => {
const GENERIC_TYPES = new Set(["T", "T[]", "Any", "Any[]"])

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

function resolvePorts(instance, spec, variable, binding = null, subgraph = null) {
  const ports = {
    in: [...(spec.inputs ?? []), ...(instance.custom ?? [])].map((port) => applyBinding(port, binding)),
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
  if (!specs) return undefined
  return typeof specs.get === "function" ? specs.get(typeId) : specs[typeId]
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
      const fromPorts = resolvePorts(fromNode, fromSpec, variables.get(fromNode.config?.variableId), bindings.get(fromNode.id), fromSg)
      const toPorts = resolvePorts(toNode, toSpec, variables.get(toNode.config?.variableId), bindings.get(toNode.id), toSg)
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

const api = {
  isArrayType,
  elementType,
  isGenericType,
  isConcreteType,
  acceptsMultiple,
  resolveType,
  typesCompatible,
  resolvePorts,
  inferTypeBindings,
  formatSummary,
}

if (typeof module === "object" && module.exports) module.exports = api
else globalThis.blueprintPorts = api
})()
