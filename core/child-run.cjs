"use strict"
const { asRecord } = require("../sdk/node.cjs")
const {
  normalizeBlueprintToolMode,
  summarizePins,
  coerceBlueprintInputs,
  normalizeRunBlueprintArgs,
} = require("../sdk/blueprint-tool.cjs")
const { sanitizeTraceData } = require("./engine-helpers.cjs")

const FORWARD_CHILD_TYPES = new Set([
  "node",
  "node-trace",
  "edge",
  "log",
  "paused",
  "resumed",
  "child-run-start",
  "child-run-end",
])

function countRunnableNodes(nodes, registry) {
  const list = Array.isArray(nodes) ? nodes : []
  const runnable = list.filter((node) => {
    const spec = registry?.nodes?.get(node?.typeId)
    return !spec?.entry
  })
  return runnable.length || list.length
}

async function listAvailableBlueprints({ doc, blueprintLoader, mode = "off", baseDir = "", args = {} } = {}) {
  const effectiveMode = normalizeBlueprintToolMode(mode)
  if (effectiveMode === "off") {
    throw new Error("当前 AI Agent 未开启蓝图调度工具")
  }
  const subgraphs = (doc?.subgraphs ?? [])
    .filter((sg) => asRecord(sg) && typeof sg.id === "string" && sg.id)
    .map((sg) => ({
      id: sg.id,
      name: sg.name || sg.id,
      inputs: summarizePins(sg.inputs),
      outputs: summarizePins(sg.outputs),
    }))

  let blueprints = []
  let note = ""
  if (effectiveMode === "workspace") {
    if (typeof blueprintLoader?.list === "function") {
      const requestedDir = typeof args?.dir === "string" ? args.dir.trim() : ""
      const recursive = args?.recursive !== false
      const listed = await blueprintLoader.list({
        dir: requestedDir,
        baseDir: String(baseDir || "").trim(),
        recursive,
      })
      blueprints = Array.isArray(listed?.blueprints) ? listed.blueprints : (Array.isArray(listed) ? listed : [])
      if (typeof listed?.note === "string" && listed.note) note = listed.note
    } else {
      note = "当前运行环境尚未挂载工作区蓝图目录，仅列出当前文档内的子蓝图。"
    }
  }
  return {
    mode: effectiveMode,
    subgraphs,
    blueprints,
    ...(note ? { note } : {}),
  }
}

async function executeChildBlueprint({
  runBlueprint,
  doc,
  subgraphs,
  registry,
  services,
  activeSignal,
  waitForResume,
  pinnedOutputs,
  depth = 0,
  runId,
  parentNodeId,
  parentActivationId,
  parentScopeId = "",
  parentCallId = "",
  send,
  blueprintLoader,
  mode = "off",
  baseDir = "",
  request = {},
  onChildEvent,
}) {
  activeSignal?.throwIfAborted?.()
  const effectiveMode = normalizeBlueprintToolMode(mode)
  if (effectiveMode === "off") {
    throw new Error("当前 AI Agent 未开启蓝图调度工具")
  }
  if (depth >= 16) {
    throw new Error("子蓝图/外部蓝图嵌套层级超过上限 (16)")
  }
  const normalized = normalizeRunBlueprintArgs(request)
  if (normalized.targetType === "blueprint" && effectiveMode !== "workspace") {
    throw new Error("当前 AI Agent 仅允许调用当前文档内子蓝图；如需调用工作区外部蓝图，请在节点属性中将「蓝图调度工具」设为「当前子蓝图 + 工作区蓝图」")
  }

  let targetDoc
  let activeSubgraph = null
  let declaredInputs = []
  let graphSnapshot
  let targetMeta

  if (normalized.targetType === "subgraph") {
    if (!normalized.subgraphId) {
      const names = [...subgraphs.values()].map((s) => s.id + "(" + s.name + ")").join("、")
      throw new Error("缺少 subgraphId" + (names ? "，当前可用子蓝图：" + names : "（当前蓝图未定义子蓝图）"))
    }
    const sg = subgraphs.get(normalized.subgraphId)
    if (!sg) {
      const names = [...subgraphs.values()].map((s) => s.id + "(" + s.name + ")").join("、")
      throw new Error("找不到子蓝图：" + normalized.subgraphId + (names ? "。可用子蓝图：" + names : ""))
    }
    activeSubgraph = sg
    declaredInputs = sg.inputs ?? []
    targetDoc = {
      formatVersion: 1,
      name: sg.name,
      variables: sg.variables ?? [],
      subgraphs: doc.subgraphs ?? [],
      plugins: doc.plugins ?? [],
      nodes: sg.nodes ?? [],
      edges: sg.edges ?? [],
    }
    graphSnapshot = {
      formatVersion: 1,
      name: sg.name || sg.id,
      inputs: structuredClone(sg.inputs ?? []),
      outputs: structuredClone(sg.outputs ?? []),
      variables: structuredClone(sg.variables ?? []),
      comments: structuredClone(sg.comments ?? []),
      subgraphs: structuredClone(doc.subgraphs ?? []),
      nodes: structuredClone(sg.nodes ?? []),
      edges: structuredClone(sg.edges ?? []),
    }
    targetMeta = {
      targetKind: "subgraph",
      name: sg.name || sg.id,
      subgraphId: sg.id,
      file: "",
      relPath: "",
    }
  } else {
    if (!normalized.path) {
      throw new Error("调用外部蓝图需要提供相对路径 path（可先调用 list_blueprints 查看）")
    }
    if (typeof blueprintLoader?.load !== "function") {
      throw new Error("当前运行环境尚未挂载工作区目录，无法加载外部蓝图：" + normalized.path)
    }
    const loaded = await blueprintLoader.load(normalized.path, { baseDir: String(baseDir || "").trim() })
    if (!loaded?.doc) throw new Error("无法加载外部蓝图：" + normalized.path)
    const extDoc = loaded.doc
    const relPath = loaded.relPath || normalized.path
    if (normalized.subgraphId) {
      const extSg = (extDoc.subgraphs ?? []).find((item) => item.id === normalized.subgraphId)
      if (!extSg) {
        const names = (extDoc.subgraphs ?? []).map((s) => s.id).join("、")
        throw new Error("外部蓝图「" + relPath + "」中找不到子蓝图：" + normalized.subgraphId + (names ? "（可用：" + names + "）" : ""))
      }
      activeSubgraph = extSg
      declaredInputs = extSg.inputs ?? []
      targetDoc = {
        formatVersion: 1,
        name: extSg.name,
        variables: extSg.variables ?? [],
        subgraphs: extDoc.subgraphs ?? [],
        plugins: extDoc.plugins ?? [],
        nodes: extSg.nodes ?? [],
        edges: extSg.edges ?? [],
      }
      graphSnapshot = {
        formatVersion: 1,
        name: (extDoc.name || relPath) + " · " + (extSg.name || extSg.id),
        inputs: structuredClone(extSg.inputs ?? []),
        outputs: structuredClone(extSg.outputs ?? []),
        variables: structuredClone(extSg.variables ?? []),
        comments: structuredClone(extSg.comments ?? []),
        subgraphs: structuredClone(extDoc.subgraphs ?? []),
        nodes: structuredClone(extSg.nodes ?? []),
        edges: structuredClone(extSg.edges ?? []),
      }
      targetMeta = {
        targetKind: "blueprint",
        name: (extDoc.name || relPath) + " · " + (extSg.name || extSg.id),
        subgraphId: extSg.id,
        file: loaded.file || "",
        relPath,
      }
    } else {
      declaredInputs = extDoc.inputs ?? []
      targetDoc = extDoc
      graphSnapshot = structuredClone(extDoc)
      targetMeta = {
        targetKind: "blueprint",
        name: extDoc.name || relPath,
        subgraphId: "",
        file: loaded.file || "",
        relPath,
      }
    }
  }

  const coercedInputs = coerceBlueprintInputs(declaredInputs, normalized.inputs)
  const callId = crypto.randomUUID()
  const totalNodes = countRunnableNodes(graphSnapshot.nodes, registry)
  const startedAt = Date.now()
  const startedPerf = performance.now()
  const logs = []

  const startEvent = {
    type: "child-run-start",
    callId,
    parentNodeId,
    parentActivationId,
    parentScopeId: parentScopeId || "",
    parentCallId: parentCallId || "",
    targetKind: targetMeta.targetKind,
    name: targetMeta.name,
    file: targetMeta.file,
    relPath: targetMeta.relPath,
    subgraphId: targetMeta.subgraphId,
    inputs: sanitizeTraceData(coercedInputs),
    graphSnapshot,
    totalNodes,
    startedAt,
  }
  send(startEvent)
  onChildEvent?.(startEvent)

  const captured = {}
  try {
    await runBlueprint(targetDoc, {
      runId,
      registry,
      services,
      signal: activeSignal,
      waitForResume,
      pinnedOutputs: null,
      depth: depth + 1,
      callId,
      blueprintLoader,
      captureInputs: false,
      activeSubgraph,
      ...(activeSubgraph
        ? { subgraphInputs: coercedInputs, subgraphOutputsTarget: captured }
        : { workflowInputs: coercedInputs, workflowOutputsTarget: captured }),
      onEvent: (inner) => {
        if (!FORWARD_CHILD_TYPES.has(inner.type)) return
        if (inner.type === "log" && typeof inner.message === "string" && logs.length < 40) {
          logs.push(inner.message.slice(0, 300))
        }
        const forwarded = {
          ...inner,
          callId: inner.callId || callId,
          ...(inner.callId && inner.callId !== callId
            ? {}
            : (parentCallId ? { parentCallId } : {})),
          ...(inner.type === "paused" && !inner.childRunName
            ? {
              childRunName: targetMeta.name,
              childRunKind: targetMeta.targetKind,
              childRunFile: targetMeta.file,
              childRunRelPath: targetMeta.relPath,
            }
            : {}),
        }
        send(forwarded)
        onChildEvent?.(forwarded)
      },
    })
    const durationMs = Math.round(performance.now() - startedPerf)
    const endEvent = {
      type: "child-run-end",
      callId,
      parentNodeId,
      parentActivationId,
      phase: "completed",
      durationMs,
      outputs: sanitizeTraceData(captured),
      finishedAt: Date.now(),
    }
    send(endEvent)
    onChildEvent?.(endEvent)
    return {
      ok: true,
      callId,
      target: targetMeta,
      durationMs,
      outputs: captured,
      logs,
    }
  } catch (error) {
    const durationMs = Math.round(performance.now() - startedPerf)
    const phase = activeSignal?.aborted ? "stopped" : "failed"
    const endEvent = {
      type: "child-run-end",
      callId,
      parentNodeId,
      parentActivationId,
      phase,
      durationMs,
      error: error?.message || String(error),
      finishedAt: Date.now(),
    }
    send(endEvent)
    onChildEvent?.(endEvent)
    throw error
  }
}

module.exports = {
  listAvailableBlueprints,
  executeChildBlueprint,
}
