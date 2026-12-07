"use strict"
const { asRecord } = require("../sdk/node.cjs")
const { resolvePorts, inferTypeBindings, typesCompatible, isGenericType } = require("../sdk/ports.js")
const { compileDocument, findDeclaredPlugin } = require("./document.cjs")

function findSubgraphCycles(subgraphs, registry) {
  const adj = new Map()
  for (const sg of subgraphs.values()) {
    const calls = new Set()
    for (const node of sg.nodes ?? []) {
      if (registry.nodes.get(node?.typeId)?.subgraphRole === "call" && node.config?.subgraphId) {
        calls.add(node.config.subgraphId)
      }
    }
    adj.set(sg.id, calls)
  }
  const state = new Map() // 0=unvisited, 1=visiting, 2=done
  const cyclicIds = new Set()
  function dfs(id, stack) {
    state.set(id, 1)
    stack.push(id)
    for (const next of adj.get(id) ?? []) {
      if (!adj.has(next)) continue
      if (state.get(next) === 1) {
        const idx = stack.indexOf(next)
        for (let i = idx; i < stack.length; i++) cyclicIds.add(stack[i])
      } else if (!state.get(next)) {
        dfs(next, stack)
      }
    }
    stack.pop()
    state.set(id, 2)
  }
  for (const id of adj.keys()) {
    if (!state.get(id)) dfs(id, [])
  }
  return cyclicIds
}

function isFieldActive(field, config) {
  if (!Array.isArray(field?.when) || field.when.length < 2) return true
  const [key, expected] = field.when
  return Array.isArray(expected) ? expected.includes(config[key]) : config[key] === expected
}

function isMissingRequiredValue(value) {
  return value === undefined || value === null || (typeof value === "string" && !value.trim())
}

function runFieldDiagnostics(spec, node, cfg, hasWire, label, scopePrefix, scopeTag, issues) {
  for (const field of spec.fields ?? []) {
    if (!field?.required || !isFieldActive(field, cfg)) continue
    const req = asRecord(field.required) ? field.required : {}
    const allowWire = req.allowWire !== false
    if (allowWire && hasWire(field.id)) continue
    if (!isMissingRequiredValue(cfg[field.id])) continue
    const msg = typeof field.required === "string"
      ? field.required
      : (typeof req.message === "string" && req.message.trim()
        ? req.message.trim()
        : ("尚未设置" + (field.label || field.id)))
    issues.push({
      severity: req.severity === "error" ? "error" : "warn",
      ...(typeof req.code === "string" && req.code ? { code: req.code } : {}),
      ...scopeTag,
      nodeId: node.id,
      message: scopePrefix + "「" + label + "」" + msg,
    })
  }
}

function runPluginDiagnostics(spec, node, cfg, hasWire, label, rawScope, rootDoc, scopePrefix, scopeTag, issues) {
  if (typeof spec.diagnose !== "function") return
  let reported
  try {
    reported = spec.diagnose({
      node,
      config: cfg,
      hasWire,
      label,
      scope: rawScope,
      document: rootDoc,
    })
  } catch (error) {
    issues.push({
      severity: "warn",
      code: "plugin-diagnose-error",
      ...scopeTag,
      nodeId: node.id,
      message: scopePrefix + "「" + label + "」插件自定义诊断执行异常：" + (error?.message || String(error)),
    })
    return
  }
  const list = Array.isArray(reported) ? reported : (reported ? [reported] : [])
  for (const item of list) {
    if (!asRecord(item) || typeof item.message !== "string" || !item.message.trim()) continue
    const text = item.message.trim()
    issues.push({
      severity: item.severity === "error" ? "error" : "warn",
      ...(typeof item.code === "string" && item.code ? { code: item.code } : {}),
      ...scopeTag,
      nodeId: node.id,
      message: text.startsWith(scopePrefix + "「" + label + "」") ? text : (scopePrefix + "「" + label + "」" + text),
    })
  }
}

function diagnoseScope(rawScope, rootDoc, registry, subgraphs, activeSubgraph = null) {
  const issues = []
  const scopeTag = activeSubgraph ? { subgraphId: activeSubgraph.id } : {}
  const scopePrefix = activeSubgraph ? "子蓝图「" + activeSubgraph.name + "」：" : ""
  const nodes = rawScope.nodes ?? []
  const edges = rawScope.edges ?? []
  const variables = new Map((rawScope.variables ?? []).map((v) => [v?.id, v]))
  const bindings = inferTypeBindings({ ...rawScope, subgraphs: rootDoc.subgraphs ?? [] }, registry.nodes, undefined, activeSubgraph)
  const incomingPins = new Set(edges.map((e) => e?.to?.nodeId + "\0" + e?.to?.pinId))

  const entryLabel = activeSubgraph ? "子蓝图输入" : "开始"
  const starts = nodes.filter((node) => {
    const spec = registry.nodes.get(node?.typeId)
    if (!spec?.entry) return false
    return activeSubgraph ? spec.subgraphRole === "input" : !spec.subgraphRole
  })
  if (activeSubgraph) {
    if (starts.length === 0) {
      issues.push({ severity: "error", ...scopeTag, message: scopePrefix + "缺少「" + entryLabel + "」节点，无法运行" })
    } else if (starts.length > 1) {
      for (const start of starts.slice(1)) {
        issues.push({ severity: "error", ...scopeTag, nodeId: start.id, message: scopePrefix + "存在多个「" + entryLabel + "」节点，请只保留一个" })
      }
    }
    for (const node of nodes) {
      const nSpec = registry.nodes.get(node?.typeId)
      if (nSpec?.trigger) {
        issues.push({ severity: "error", ...scopeTag, nodeId: node.id, message: scopePrefix + "触发器节点只能放在主蓝图中，不能放在子蓝图内" })
      }
      if (nSpec?.workflowRole) {
        issues.push({ severity: "error", ...scopeTag, nodeId: node.id, message: scopePrefix + "主蓝图入口/出口节点不能放在子蓝图内" })
      }
    }
  } else {
    const manualStarts = starts.filter((node) => !registry.nodes.get(node?.typeId)?.trigger)
    if (starts.length === 0) {
      issues.push({ severity: "error", ...scopeTag, message: scopePrefix + "缺少「" + entryLabel + "」或触发器入口节点，无法运行" })
    } else if (manualStarts.length > 1) {
      for (const start of manualStarts.slice(1)) {
        issues.push({ severity: "error", ...scopeTag, nodeId: start.id, message: scopePrefix + "存在多个「" + entryLabel + "」节点，请只保留一个" })
      }
    }
  }

  let hasMissingPlugin = false
  for (const node of nodes) {
    const spec = registry.nodes.get(node?.typeId)
    if (!spec) {
      hasMissingPlugin = true
      const declared = findDeclaredPlugin(rootDoc, node?.typeId)
      const hint = declared
        ? "（需要扩展「" + (declared.name || declared.id) + "」"
          + (declared.version ? " v" + declared.version : "")
          + (declared.repository ? "，来源：" + declared.repository : "") + "）"
        : ""
      issues.push({
        severity: "error",
        code: "missing-plugin",
        ...scopeTag,
        nodeId: node?.id,
        plugin: declared ? { ...declared } : null,
        message: scopePrefix + "找不到节点插件：" + node?.typeId + hint,
      })
      continue
    }
    const label = node.name || spec.label
    if (spec.variableAccess && !variables.has(node.config?.variableId)) {
      issues.push({ severity: "error", ...scopeTag, nodeId: node.id, message: scopePrefix + "「" + label + "」引用的变量不存在" })
    }
    if (spec.subgraphRole === "call") {
      const targetId = String(node.config?.subgraphId ?? "").trim()
      if (!targetId) {
        issues.push({ severity: "warn", ...scopeTag, nodeId: node.id, message: scopePrefix + "「" + label + "」尚未选择要调用的子蓝图" })
      } else if (!subgraphs.has(targetId)) {
        issues.push({ severity: "error", ...scopeTag, nodeId: node.id, message: scopePrefix + "「" + label + "」引用的子蓝图不存在：" + targetId })
      }
    }
    const hasWire = (pinId) => incomingPins.has(node.id + "\0" + pinId)
    const cfg = { ...(spec.defaults ?? {}), ...(node.config ?? {}) }
    runFieldDiagnostics(spec, node, cfg, hasWire, label, scopePrefix, scopeTag, issues)
    runPluginDiagnostics(spec, node, cfg, hasWire, label, rawScope, rootDoc, scopePrefix, scopeTag, issues)
    const targetSg = spec.subgraphRole === "call"
      ? (subgraphs.get(node.config?.subgraphId) ?? null)
      : (spec.subgraphRole ? activeSubgraph : null)
    const wfDoc = activeSubgraph ? null : rootDoc
    const resolved = resolvePorts(node, spec, variables.get(node.config?.variableId), bindings.get(node.id) ?? null, targetSg, wfDoc)
    const hasUnboundGeneric = [...resolved.in, ...resolved.out].some((p) => p.type === "T" || p.type === "T[]")
    if (hasUnboundGeneric && edges.some((e) => e?.from?.nodeId === node.id || e?.to?.nodeId === node.id)) {
      const genericInIds = new Set(resolved.in.filter((p) => p.type === "T" || p.type === "T[]").map((p) => p.id))
      const genericOutIds = new Set(resolved.out.filter((p) => p.type === "T" || p.type === "T[]").map((p) => p.id))
      const genericEdges = edges.filter((e) =>
        (e?.to?.nodeId === node.id && genericInIds.has(e.to.pinId))
        || (e?.from?.nodeId === node.id && genericOutIds.has(e.from.pinId))
      )
      const satisfiedByAny = genericEdges.some((e) => {
        const peerRef = e.to?.nodeId === node.id ? e.from : e.to
        const peerSide = e.to?.nodeId === node.id ? "out" : "in"
        const peerNode = nodes.find((n) => n.id === peerRef?.nodeId)
        const peerSpec = peerNode && registry.nodes.get(peerNode.typeId)
        if (!peerSpec) return false
        const peerSg = peerSpec.subgraphRole === "call"
          ? (subgraphs.get(peerNode.config?.subgraphId) ?? null)
          : (peerSpec.subgraphRole ? activeSubgraph : null)
        const peerPort = resolvePorts(peerNode, peerSpec, variables.get(peerNode.config?.variableId), bindings.get(peerNode.id) ?? null, peerSg, wfDoc)[peerSide]
          .find((p) => p.id === peerRef.pinId)
        return peerPort?.type === "Any" || peerPort?.type === "Any[]"
      })
      if (genericEdges.length > 0 && !satisfiedByAny) {
        issues.push({ severity: "warn", ...scopeTag, nodeId: node.id, message: scopePrefix + "「" + label + "」的泛型引脚尚未确定具体数据类型" })
      }
    }
    for (const port of [...resolved.in, ...resolved.out]) {
      if (!isGenericType(port.type) && !registry.hasType(port.type)) {
        issues.push({ severity: "error", ...scopeTag, nodeId: node.id, message: scopePrefix + "「" + label + "」包含未知引脚类型：" + port.type })
      }
    }
  }

  const byId = new Map(nodes.map((node) => [node.id, node]))
  for (const edge of edges) {
    const fromNode = byId.get(edge?.from?.nodeId)
    const toNode = byId.get(edge?.to?.nodeId)
    if (!fromNode || !toNode) {
      issues.push({ severity: "error", ...scopeTag, message: scopePrefix + "存在悬空连线（引用了已删除节点）" })
      continue
    }
    const fromSpec = registry.nodes.get(fromNode.typeId)
    const toSpec = registry.nodes.get(toNode.typeId)
    if (!fromSpec || !toSpec) continue
    const fromSg = fromSpec.subgraphRole === "call"
      ? (subgraphs.get(fromNode.config?.subgraphId) ?? null)
      : (fromSpec.subgraphRole ? activeSubgraph : null)
    const toSg = toSpec.subgraphRole === "call"
      ? (subgraphs.get(toNode.config?.subgraphId) ?? null)
      : (toSpec.subgraphRole ? activeSubgraph : null)
    const wfDoc = activeSubgraph ? null : rootDoc
    const outPort = resolvePorts(fromNode, fromSpec, variables.get(fromNode.config?.variableId), bindings.get(fromNode.id) ?? null, fromSg, wfDoc)
      .out.find((p) => p.id === edge.from.pinId)
    const inPort = resolvePorts(toNode, toSpec, variables.get(toNode.config?.variableId), bindings.get(toNode.id) ?? null, toSg, wfDoc)
      .in.find((p) => p.id === edge.to.pinId)
    if (!outPort || !inPort || !typesCompatible(outPort.type, inPort.type)) {
      issues.push({ severity: "error", ...scopeTag, nodeId: toNode.id, message: scopePrefix + "连线类型不兼容：" + (fromNode.name || fromSpec.label) + " → " + (toNode.name || toSpec.label) })
    }
  }

  return { issues, hasMissingPlugin }
}

function diagnoseDocument(raw, registry) {
  if (!asRecord(raw) || !Array.isArray(raw.nodes) || !Array.isArray(raw.edges)) {
    return [{ severity: "error", message: "蓝图文档结构无效" }]
  }
  const subgraphs = new Map()
  for (const sg of raw.subgraphs ?? []) {
    if (asRecord(sg) && typeof sg.id === "string" && sg.id) subgraphs.set(sg.id, sg)
  }

  const rootRes = diagnoseScope(raw, raw, registry, subgraphs, null)
  const issues = [...rootRes.issues]
  let hasMissingPlugin = rootRes.hasMissingPlugin

  const cyclicIds = findSubgraphCycles(subgraphs, registry)
  for (const sg of subgraphs.values()) {
    if (cyclicIds.has(sg.id)) {
      issues.push({
        severity: "error",
        subgraphId: sg.id,
        message: "子蓝图「" + (sg.name || sg.id) + "」存在循环递归调用，运行时会触发嵌套上限",
      })
    }
    const subRes = diagnoseScope(sg, raw, registry, subgraphs, sg)
    issues.push(...subRes.issues)
    if (subRes.hasMissingPlugin) hasMissingPlugin = true
  }

  if (!issues.some((item) => item.severity === "error") || hasMissingPlugin) {
    try { compileDocument(raw, registry, { allowMissingPlugins: hasMissingPlugin }) } catch (error) {
      issues.push({ severity: "error", message: error.message })
    }
    for (const sg of subgraphs.values()) {
      try {
        compileDocument({
          formatVersion: 1,
          name: sg.name,
          variables: sg.variables ?? [],
          subgraphs: raw.subgraphs ?? [],
          plugins: raw.plugins ?? [],
          nodes: sg.nodes ?? [],
          edges: sg.edges ?? [],
        }, registry, { activeSubgraph: sg, allowMissingPlugins: hasMissingPlugin })
      } catch (error) {
        issues.push({ severity: "error", subgraphId: sg.id, message: "子蓝图「" + (sg.name || sg.id) + "」：" + error.message })
      }
    }
  }
  return issues
}

module.exports = { diagnoseDocument }
