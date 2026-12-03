"use strict"
const { acceptsMultiple, asRecord } = require("../sdk/node.cjs")
const { resolvePorts, inferTypeBindings, typesCompatible } = require("../sdk/ports.js")

const validId = (value) => typeof value === "string" && /^[\w.-]{1,100}$/.test(value)
const validPinLabels = (pinLabels) => {
  if (pinLabels === undefined) return true
  if (!asRecord(pinLabels)) return false
  for (const [side, map] of Object.entries(pinLabels)) {
    if (side !== "in" && side !== "out") return false
    if (!asRecord(map)) return false
    for (const [pinId, label] of Object.entries(map)) {
      if (!validId(pinId) || typeof label !== "string") return false
    }
  }
  return true
}
const refKey = (node, pin) => node + "\0" + pin
const EXEC_PIN_HINTS = new Set(["in", "done", "failed", "loop", "each", "approved", "rejected", "then", "else"])

function findDeclaredPlugin(doc, typeId) {
  if (!Array.isArray(doc?.plugins) || typeof typeId !== "string") return null
  return doc.plugins.find((entry) =>
    (Array.isArray(entry?.nodeTypes) && entry.nodeTypes.includes(typeId))
    || (typeof entry?.namespace === "string" && entry.namespace && typeId.startsWith(entry.namespace + "."))
  ) ?? null
}

function formatMissingPluginError(typeId, declared) {
  if (!declared) return "找不到节点插件：" + typeId
  const label = declared.name || declared.id || typeId
  const ver = declared.version ? " v" + declared.version : ""
  const repo = declared.repository ? "，来源：" + declared.repository : ""
  return "找不到节点插件：" + typeId + "（需要扩展「" + label + "」" + ver + repo + "）"
}

function createMissingNodeSpec(node, doc, registry) {
  const inIds = new Map()
  const outIds = new Map()
  const byId = new Map((doc.nodes ?? []).map((item) => [item.id, item]))
  const peerPortType = (nodeId, pinId, side) => {
    const peer = byId.get(nodeId)
    const peerSpec = peer && registry.nodes.get(peer.typeId)
    const list = side === "in" ? peerSpec?.inputs : peerSpec?.outputs
    return list?.find((port) => port.id === pinId)?.type ?? null
  }
  for (const edge of doc.edges ?? []) {
    if (edge?.to?.nodeId === node.id && typeof edge.to.pinId === "string" && !inIds.has(edge.to.pinId)) {
      const peerType = peerPortType(edge.from?.nodeId, edge.from?.pinId, "out")
      const isExec = peerType === "Exec" || (!peerType && EXEC_PIN_HINTS.has(edge.to.pinId))
      inIds.set(edge.to.pinId, { id: edge.to.pinId, label: edge.to.pinId, type: isExec ? "Exec" : "Any", multiple: true })
    }
    if (edge?.from?.nodeId === node.id && typeof edge.from.pinId === "string" && !outIds.has(edge.from.pinId)) {
      const peerType = peerPortType(edge.to?.nodeId, edge.to?.pinId, "in")
      const isExec = peerType === "Exec" || (!peerType && EXEC_PIN_HINTS.has(edge.from.pinId))
      outIds.set(edge.from.pinId, { id: edge.from.pinId, label: edge.from.pinId, type: isExec ? "Exec" : "Any", multiple: true })
    }
  }
  const declared = findDeclaredPlugin(doc, node.typeId)
  return {
    id: node.typeId,
    label: node.name || ("缺失节点 · " + node.typeId),
    mode: "action",
    style: "missing",
    glyph: "alert",
    width: 248,
    version: Number.isInteger(node.version) && node.version >= 1 ? node.version : 1,
    inputs: [...inIds.values()],
    outputs: [...outIds.values()],
    fields: [],
    defaults: {},
    steps: [],
    dynamicInputs: true,
    missing: true,
    missingPlugin: declared ? { ...declared } : null,
  }
}

function upgradeLegacyNode(node, registry) {
  if (node.typeId === "openai.codex-agent" && !registry.nodes.has("openai.codex-agent") && registry.nodes.has("ai.agent")) {
    const old = node.config ?? {}
    node.typeId = "ai.agent"
    node.version = 1
    node.config = {
      agentId: "agent-codex",
      agentName: "Codex 代码助手",
      provider: "codex",
      model: old.model === "custom" ? String(old.modelId ?? "") : "",
      systemPrompt: "",
      skills: Array.isArray(old.skills) ? old.skills : [],
      mcpServers: Array.isArray(old.mcpServers) ? old.mcpServers : [],
      maxSteps: 8,
      prompt: typeof old.prompt === "string" ? old.prompt : "",
    }
    return
  }
  if (node.typeId === "flow.foreach-records" && !registry.nodes.has("flow.foreach-records") && registry.nodes.has("flow.foreach")) {
    node.typeId = "flow.foreach"
    node.version = 1
    return
  }
  if (node.typeId === "data.json" && !registry.nodes.has("data.json") && registry.nodes.has("json.parse")) {
    node.typeId = "json.parse"
    node.version = 1
  }
}

function compileDocument(raw, registry, options = {}) {
  if (!asRecord(raw) || raw.formatVersion !== 1 || !Array.isArray(raw.nodes) || !Array.isArray(raw.edges)) {
    throw new Error("蓝图文件格式无效")
  }
  const allowMissingPlugins = options.allowMissingPlugins === true
  const doc = structuredClone(raw)
  doc.variables ??= []
  if (!Array.isArray(doc.variables)) throw new Error("蓝图变量列表无效")
  if (doc.comments !== undefined && !Array.isArray(doc.comments)) throw new Error("蓝图注释列表无效")
  if (doc.subgraphs !== undefined && !Array.isArray(doc.subgraphs)) throw new Error("子蓝图列表无效")
  if (doc.plugins !== undefined && !Array.isArray(doc.plugins)) throw new Error("蓝图插件依赖列表无效")
  const subgraphs = new Map()
  for (const sg of doc.subgraphs ?? []) {
    if (!asRecord(sg) || !validId(sg.id) || subgraphs.has(sg.id) || typeof sg.name !== "string" || !sg.name.trim()
        || !Array.isArray(sg.nodes) || !Array.isArray(sg.edges)) {
      throw new Error("子蓝图声明无效")
    }
    sg.inputs ??= []
    sg.outputs ??= []
    sg.variables ??= []
    sg.comments ??= []
    subgraphs.set(sg.id, sg)
  }
  const activeSubgraph = options.activeSubgraph ?? null
  const variables = new Map()
  const variableNames = new Set()
  for (const variable of doc.variables) {
    const name = typeof variable?.name === "string" ? variable.name.trim() : ""
    const type = registry.types.get(variable?.type)
    const missingVarType = !type && allowMissingPlugins && typeof variable?.type === "string" && variable.type.trim()
    if (!validId(variable?.id) || variables.has(variable.id) || !name || variableNames.has(name.toLowerCase())
        || (!missingVarType && (!type?.variable || !registry.accepts(variable.type, variable.defaultValue)))) {
      throw new Error("变量的名称、类型或默认值无效：" + (name || "未命名变量"))
    }
    variable.name = name
    variables.set(variable.id, variable)
    variableNames.add(name.toLowerCase())
  }
  const prepared = []
  const seenNodeIds = new Set()
  const missingNodes = []
  const missingSpecs = new Map()
  for (const node of doc.nodes) {
    if (!asRecord(node) || !validId(node.id) || seenNodeIds.has(node.id) || !Number.isFinite(node.x) || !Number.isFinite(node.y)
        || !asRecord(node.config) || (node.name !== undefined && typeof node.name !== "string")
        || (node.breakpoint !== undefined && typeof node.breakpoint !== "boolean")
        || !validPinLabels(node.pinLabels)) {
      throw new Error("节点坐标、配置或 ID 无效")
    }
    seenNodeIds.add(node.id)
    upgradeLegacyNode(node, registry)
    let spec = registry.nodes.get(node.typeId)
    if (!spec) {
      const declared = findDeclaredPlugin(doc, node.typeId)
      if (!allowMissingPlugins) throw new Error(formatMissingPluginError(node.typeId, declared))
      spec = createMissingNodeSpec(node, doc, registry)
      const prevSpec = missingSpecs.get(node.typeId)
      if (prevSpec) {
        const mergePorts = (a, b) => {
          const map = new Map(a.map((p) => [p.id, p]))
          for (const p of b) if (!map.has(p.id)) map.set(p.id, p)
          return [...map.values()]
        }
        missingSpecs.set(node.typeId, {
          ...prevSpec,
          inputs: mergePorts(prevSpec.inputs, spec.inputs),
          outputs: mergePorts(prevSpec.outputs, spec.outputs),
        })
      } else {
        missingSpecs.set(node.typeId, spec)
      }
      missingNodes.push({ nodeId: node.id, typeId: node.typeId, plugin: declared })
      node.custom ??= []
      if (!Array.isArray(node.custom)) throw new Error("节点自定义引脚无效")
      prepared.push({ node, spec, variable: undefined, subgraph: null })
      continue
    }
    if (!Number.isInteger(node.version) || node.version < 1 || node.version > spec.version) {
      throw new Error("不支持该节点版本：" + node.typeId + " v" + node.version)
    }
    while (node.version < spec.version) {
      const migrate = spec.migrations?.[node.version]
      if (!migrate) throw new Error("找不到节点迁移：" + node.typeId + " v" + node.version)
      migrate(node, doc)
      node.version++
    }
    node.custom ??= []
    if (!Array.isArray(node.custom) || (!spec.dynamicInputs && node.custom.length)) throw new Error("节点自定义引脚无效")
    const variable = spec.variableAccess ? variables.get(node.config.variableId) : undefined
    if (spec.variableAccess && !variable) throw new Error("变量节点引用了不存在的变量")
    const subgraph = spec.subgraphRole === "call"
      ? subgraphs.get(node.config.subgraphId)
      : spec.subgraphRole ? activeSubgraph : null
    if (spec.subgraphRole === "call" && node.config.subgraphId && !subgraph) {
      throw new Error("找不到引用的子蓝图：" + node.config.subgraphId)
    }
    prepared.push({ node, spec, variable, subgraph })
  }
  const effectiveSpecs = missingSpecs.size ? new Map([...registry.nodes, ...missingSpecs]) : registry.nodes
  const bindings = inferTypeBindings(doc, effectiveSpecs, undefined, activeSubgraph)
  const nodes = new Map()
  const inputEdges = new Map()
  const outputEdges = new Map()
  const starts = []
  for (const { node, spec, variable, subgraph } of prepared) {
    const binding = bindings.get(node.id) ?? null
    const bySide = resolvePorts(node, spec, variable, binding, subgraph)
    const customIds = new Set(node.custom.map((port) => port?.id))
    for (const ports of Object.values(bySide)) {
      const ids = new Set()
      for (const port of ports) {
        const allowUnknownType = allowMissingPlugins && (spec.missing || Boolean(spec.subgraphRole) || (variable && !registry.hasType(variable.type)))
        if (!asRecord(port) || !validId(port.id) || ids.has(port.id) || typeof port.label !== "string"
            || (!allowUnknownType && !registry.hasType(port.type)) || (customIds.has(port.id) && port.type === "Exec")
            || (port.multiple !== undefined && typeof port.multiple !== "boolean")) {
          throw new Error("引脚声明无效：" + node.typeId)
        }
        ids.add(port.id)
      }
    }
    const indexed = { node, spec, ports: bySide, binding }
    nodes.set(node.id, indexed)
    if (spec.entry) starts.push(indexed)
  }
  const existing = new Set()
  for (const edge of doc.edges) {
    const from = edge?.from
    const to = edge?.to
    const fromIndexed = nodes.get(from?.nodeId)
    const toIndexed = nodes.get(to?.nodeId)
    const output = fromIndexed?.ports.out.find((port) => port.id === from.pinId)
    const input = toIndexed?.ports.in.find((port) => port.id === to.pinId)
    const touchesMissing = Boolean(fromIndexed?.spec.missing || toIndexed?.spec.missing)
    if (!output || !input || from.nodeId === to.nodeId || (!touchesMissing && !typesCompatible(output.type, input.type))) {
      throw new Error("蓝图包含不兼容的连线")
    }
    const sourceKey = refKey(from.nodeId, from.pinId)
    const targetKey = refKey(to.nodeId, to.pinId)
    const pair = JSON.stringify([sourceKey, targetKey])
    const incoming = inputEdges.get(targetKey) ?? []
    const outgoing = outputEdges.get(sourceKey) ?? []
    if (existing.has(pair)
        || (!touchesMissing && ((incoming.length && !acceptsMultiple(input, "in")) || (outgoing.length && !acceptsMultiple(output, "out"))))) {
      throw new Error("连线重复或超出引脚容量")
    }
    existing.add(pair)
    incoming.push(from)
    outgoing.push(to)
    inputEdges.set(targetKey, incoming)
    outputEdges.set(sourceKey, outgoing)
  }
  if (typeof registry.collectRequiredPlugins === "function") {
    const required = registry.collectRequiredPlugins(doc)
    if (required.length) doc.plugins = required
    else if (raw.plugins !== undefined) delete doc.plugins
  }
  const missingPlugins = []
  const seenMissingIds = new Set()
  for (const item of missingNodes) {
    const key = item.plugin?.id || item.typeId
    if (seenMissingIds.has(key)) continue
    seenMissingIds.add(key)
    missingPlugins.push(item.plugin ? { ...item.plugin } : { id: item.typeId, name: item.typeId, nodeTypes: [item.typeId] })
  }
  return { doc, variables, subgraphs, nodes, inputEdges, outputEdges, starts, bindings, missingNodes, missingPlugins }
}

module.exports = { compileDocument, refKey, findDeclaredPlugin, createMissingNodeSpec }
