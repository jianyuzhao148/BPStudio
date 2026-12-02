"use strict"
const { acceptsMultiple, asRecord } = require("../sdk/node.cjs")
const { resolvePorts, inferTypeBindings, typesCompatible } = require("../sdk/ports.js")

const validId = (value) => typeof value === "string" && /^[\w.-]{1,100}$/.test(value)
const refKey = (node, pin) => node + "\0" + pin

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
  }
}

function compileDocument(raw, registry, options = {}) {
  if (!asRecord(raw) || raw.formatVersion !== 1 || !Array.isArray(raw.nodes) || !Array.isArray(raw.edges)) {
    throw new Error("蓝图文件格式无效")
  }
  const doc = structuredClone(raw)
  doc.variables ??= []
  if (!Array.isArray(doc.variables)) throw new Error("蓝图变量列表无效")
  if (doc.comments !== undefined && !Array.isArray(doc.comments)) throw new Error("蓝图注释列表无效")
  if (doc.subgraphs !== undefined && !Array.isArray(doc.subgraphs)) throw new Error("子蓝图列表无效")
  const subgraphs = new Map()
  for (const sg of doc.subgraphs ?? []) {
    if (!asRecord(sg) || !validId(sg.id) || subgraphs.has(sg.id) || typeof sg.name !== "string" || !sg.name.trim()
        || !Array.isArray(sg.nodes) || !Array.isArray(sg.edges)) {
      throw new Error("子蓝图声明无效")
    }
    subgraphs.set(sg.id, sg)
  }
  const activeSubgraph = options.activeSubgraph ?? null
  const variables = new Map()
  const variableNames = new Set()
  for (const variable of doc.variables) {
    const name = typeof variable?.name === "string" ? variable.name.trim() : ""
    const type = registry.types.get(variable?.type)
    if (!validId(variable?.id) || variables.has(variable.id) || !name || variableNames.has(name.toLowerCase())
        || !type?.variable || !registry.accepts(variable.type, variable.defaultValue)) {
      throw new Error("变量的名称、类型或默认值无效：" + (name || "未命名变量"))
    }
    variable.name = name
    variables.set(variable.id, variable)
    variableNames.add(name.toLowerCase())
  }
  const prepared = []
  const seenNodeIds = new Set()
  for (const node of doc.nodes) {
    if (!asRecord(node) || !validId(node.id) || seenNodeIds.has(node.id) || !Number.isFinite(node.x) || !Number.isFinite(node.y)
        || !asRecord(node.config) || (node.name !== undefined && typeof node.name !== "string")
        || (node.breakpoint !== undefined && typeof node.breakpoint !== "boolean")) {
      throw new Error("节点坐标、配置或 ID 无效")
    }
    seenNodeIds.add(node.id)
    upgradeLegacyNode(node, registry)
    const spec = registry.nodes.get(node.typeId)
    if (!spec) throw new Error("找不到节点插件：" + node.typeId)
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
  const bindings = inferTypeBindings(doc, registry.nodes, undefined, activeSubgraph)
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
        if (!asRecord(port) || !validId(port.id) || ids.has(port.id) || typeof port.label !== "string"
            || !registry.hasType(port.type) || (customIds.has(port.id) && port.type === "Exec")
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
    const output = nodes.get(from?.nodeId)?.ports.out.find((port) => port.id === from.pinId)
    const input = nodes.get(to?.nodeId)?.ports.in.find((port) => port.id === to.pinId)
    if (!output || !input || from.nodeId === to.nodeId || !typesCompatible(output.type, input.type)) {
      throw new Error("蓝图包含不兼容的连线")
    }
    const sourceKey = refKey(from.nodeId, from.pinId)
    const targetKey = refKey(to.nodeId, to.pinId)
    const pair = JSON.stringify([sourceKey, targetKey])
    const incoming = inputEdges.get(targetKey) ?? []
    const outgoing = outputEdges.get(sourceKey) ?? []
    if (existing.has(pair) || (incoming.length && !acceptsMultiple(input, "in")) || (outgoing.length && !acceptsMultiple(output, "out"))) {
      throw new Error("连线重复或超出引脚容量")
    }
    existing.add(pair)
    incoming.push(from)
    outgoing.push(to)
    inputEdges.set(targetKey, incoming)
    outputEdges.set(sourceKey, outgoing)
  }
  return { doc, variables, subgraphs, nodes, inputEdges, outputEdges, starts, bindings }
}

module.exports = { compileDocument, refKey }
