"use strict"
const { asRecord } = require("../sdk/node.cjs")
const { resolvePorts, inferTypeBindings, typesCompatible, isGenericType } = require("../sdk/ports.js")
const { compileDocument, findDeclaredPlugin } = require("./document.cjs")

function diagnoseDocument(raw, registry) {
  const issues = []
  if (!asRecord(raw) || !Array.isArray(raw.nodes) || !Array.isArray(raw.edges)) {
    return [{ severity: "error", message: "蓝图文档结构无效" }]
  }
  const nodes = raw.nodes
  const edges = raw.edges
  const variables = new Map((raw.variables ?? []).map((v) => [v?.id, v]))
  const bindings = inferTypeBindings(raw, registry.nodes)
  const incomingPins = new Set(edges.map((e) => e?.to?.nodeId + "\0" + e?.to?.pinId))

  const starts = nodes.filter((node) => registry.nodes.get(node?.typeId)?.entry)
  if (starts.length === 0) {
    issues.push({ severity: "error", message: "缺少「开始」节点，无法运行此蓝图" })
  } else if (starts.length > 1) {
    for (const start of starts.slice(1)) {
      issues.push({ severity: "error", nodeId: start.id, message: "存在多个「开始」节点，请只保留一个" })
    }
  }

  let hasMissingPlugin = false
  for (const node of nodes) {
    const spec = registry.nodes.get(node?.typeId)
    if (!spec) {
      hasMissingPlugin = true
      const declared = findDeclaredPlugin(raw, node?.typeId)
      const hint = declared
        ? "（需要扩展「" + (declared.name || declared.id) + "」"
          + (declared.version ? " v" + declared.version : "")
          + (declared.repository ? "，来源：" + declared.repository : "") + "）"
        : ""
      issues.push({
        severity: "error",
        code: "missing-plugin",
        nodeId: node?.id,
        plugin: declared ? { ...declared } : null,
        message: "找不到节点插件：" + node?.typeId + hint,
      })
      continue
    }
    const label = node.name || spec.label
    if (spec.variableAccess && !variables.has(node.config?.variableId)) {
      issues.push({ severity: "error", nodeId: node.id, message: "「" + label + "」引用的变量不存在" })
    }
    const hasWire = (pinId) => incomingPins.has(node.id + "\0" + pinId)
    const cfg = { ...(spec.defaults ?? {}), ...(node.config ?? {}) }
    if (node.typeId === "ai.agent" && !hasWire("prompt") && !String(cfg.prompt ?? "").trim()) {
      issues.push({ severity: "warn", nodeId: node.id, message: "「" + label + "」提示词为空且未连接输入" })
    }
    if (node.typeId === "json.parse" && !hasWire("text")) {
      try {
        const cleaned = String(cfg.text ?? "{}").trim()
          .replace(/^\uFEFF/, "")
          .replace(/^```(?:json)?\s*/i, "")
          .replace(/\s*```$/, "")
        JSON.parse(cleaned)
      } catch {
        issues.push({ severity: "error", nodeId: node.id, message: "「" + label + "」不是合法的 JSON 文本" })
      }
    }
    if (node.typeId === "comfy.workflow" && !cfg.workflow) {
      issues.push({ severity: "warn", nodeId: node.id, message: "「" + label + "」尚未导入 Comfy 工作流 JSON" })
    }
    if (node.typeId === "net.http" && !hasWire("url") && !String(cfg.url ?? "").trim()) {
      issues.push({ severity: "warn", nodeId: node.id, message: "「" + label + "」尚未填写 HTTP 请求地址" })
    }
    if (node.typeId === "system.exec" && !hasWire("command") && !String(cfg.command ?? "").trim()) {
      issues.push({ severity: "warn", nodeId: node.id, message: "「" + label + "」尚未填写本地命令" })
    }
    if (node.typeId === "file.image" && !String(cfg.filename ?? "").trim()) {
      issues.push({ severity: "warn", nodeId: node.id, message: "「" + label + "」尚未设置图片路径" })
    }
    if (["file.read", "file.json", "excel.read", "xml.load", "file.reference"].includes(node.typeId)
        && !hasWire("path") && !String(cfg.path ?? "").trim()) {
      issues.push({ severity: "warn", nodeId: node.id, message: "「" + label + "」尚未设置文件路径" })
    }
    const resolved = resolvePorts(node, spec, variables.get(node.config?.variableId), bindings.get(node.id) ?? null)
    const hasUnboundGeneric = [...resolved.in, ...resolved.out].some((p) => p.type === "T" || p.type === "T[]")
    if (hasUnboundGeneric && edges.some((e) => e?.from?.nodeId === node.id || e?.to?.nodeId === node.id)) {
      const onlyExec = edges.filter((e) => e?.from?.nodeId === node.id || e?.to?.nodeId === node.id)
        .every((e) => e.from?.pinId === "in" || e.to?.pinId === "in" || e.from?.pinId === "done" || e.from?.pinId === "approved" || e.from?.pinId === "rejected")
      if (!onlyExec) {
        issues.push({ severity: "warn", nodeId: node.id, message: "「" + label + "」的泛型引脚尚未确定具体数据类型" })
      }
    }
    for (const port of [...resolved.in, ...resolved.out]) {
      if (!isGenericType(port.type) && !registry.hasType(port.type)) {
        issues.push({ severity: "error", nodeId: node.id, message: "「" + label + "」包含未知引脚类型：" + port.type })
      }
    }
  }

  const byId = new Map(nodes.map((node) => [node.id, node]))
  for (const edge of edges) {
    const fromNode = byId.get(edge?.from?.nodeId)
    const toNode = byId.get(edge?.to?.nodeId)
    if (!fromNode || !toNode) {
      issues.push({ severity: "error", message: "存在悬空连线（引用了已删除节点）" })
      continue
    }
    const fromSpec = registry.nodes.get(fromNode.typeId)
    const toSpec = registry.nodes.get(toNode.typeId)
    if (!fromSpec || !toSpec) continue
    const outPort = resolvePorts(fromNode, fromSpec, variables.get(fromNode.config?.variableId), bindings.get(fromNode.id) ?? null)
      .out.find((p) => p.id === edge.from.pinId)
    const inPort = resolvePorts(toNode, toSpec, variables.get(toNode.config?.variableId), bindings.get(toNode.id) ?? null)
      .in.find((p) => p.id === edge.to.pinId)
    if (!outPort || !inPort || !typesCompatible(outPort.type, inPort.type)) {
      issues.push({ severity: "error", nodeId: toNode.id, message: "连线类型不兼容：" + (fromNode.name || fromSpec.label) + " → " + (toNode.name || toSpec.label) })
    }
  }

  if (!issues.some((item) => item.severity === "error") || hasMissingPlugin) {
    try { compileDocument(raw, registry, { allowMissingPlugins: hasMissingPlugin }) } catch (error) {
      issues.push({ severity: "error", message: error.message })
    }
  }
  return issues
}

module.exports = { diagnoseDocument }
