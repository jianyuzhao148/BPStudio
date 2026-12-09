"use strict"
const { asRecord } = require("./node.cjs")
const { lookupSpec, isExecEdge } = require("./ports.js")
const { primaryAliasForNode, buildScriptMeta } = require("./bp-script-aliases.cjs")

const RESERVED_VARS = new Set([
  "bp", "workflow", "subgraph", "if", "else", "for", "return", "break",
  "const", "let", "var", "try", "catch", "input", "err",
  "async", "await", "export", "default", "function", "true", "false", "null", "undefined",
])

function toSafeVar(id, used) {
  let base = String(id ?? "step").replace(/[^A-Za-z0-9_$]/g, "_")
  if (!/^[A-Za-z_$]/.test(base)) base = "n_" + base
  if (RESERVED_VARS.has(base)) base = "step_" + base
  let name = base
  let idx = 2
  while (used.has(name)) name = base + "_" + (idx++)
  used.add(name)
  return name
}

function formatKey(key) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key)
}

function formatLiteral(value) {
  return JSON.stringify(value)
}

function edgeSig(fromNodeId, fromPinId, toNodeId, toPinId) {
  return fromNodeId + "\0" + fromPinId + "\0" + toNodeId + "\0" + toPinId
}

function firstExecOutPin(spec) {
  return (spec?.outputs ?? []).find((p) => p.type === "Exec")?.id || "done"
}

function decompileScope(scope, registry, {
  indent = "  ",
  isSubgraph = false,
  sgVarMap = new Map(),
  subgraphsById = new Map(),
  includeMeta = false,
} = {}) {
  const nodes = scope.nodes ?? []
  const edges = scope.edges ?? []
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const execOut = new Map()
  const execIn = new Map()
  const dataIn = new Map()
  const outEdgeCount = new Map()
  const usedVars = new Set(["bp", "input"])
  const varNameByNode = new Map()
  let autoBranchCount = 0
  let autoBreakCount = 0
  let autoCatchCount = 0

  for (const node of nodes) {
    varNameByNode.set(node.id, toSafeVar(node.id, usedVars))
  }

  for (const edge of edges) {
    outEdgeCount.set(edge.from.nodeId, (outEdgeCount.get(edge.from.nodeId) ?? 0) + 1)
    if (isExecEdge(edge, byId, registry)) {
      const key = edge.from.nodeId + "\0" + edge.from.pinId
      if (!execOut.has(key)) execOut.set(key, [])
      execOut.get(key).push(edge.to.nodeId)
      if (!execIn.has(edge.to.nodeId)) execIn.set(edge.to.nodeId, [])
      execIn.get(edge.to.nodeId).push({ fromNodeId: edge.from.nodeId, fromPinId: edge.from.pinId, toPinId: edge.to.pinId })
    } else {
      const key = edge.to.nodeId + "\0" + edge.to.pinId
      if (!dataIn.has(key)) dataIn.set(key, [])
      dataIn.get(key).push(edge.from)
    }
  }

  const emittedNodes = new Set()
  const completedActionNodes = new Set()
  const emittedEdges = new Set()
  const lines = []
  const lineTags = []

  const dataConsumersBySource = new Map()
  const dataSourcesByTarget = new Map()
  for (const edge of edges) {
    if (isExecEdge(edge, byId, registry)) continue
    let cset = dataConsumersBySource.get(edge.from.nodeId)
    if (!cset) { cset = new Set(); dataConsumersBySource.set(edge.from.nodeId, cset) }
    cset.add(edge.to.nodeId)
    let slist = dataSourcesByTarget.get(edge.to.nodeId)
    if (!slist) { slist = []; dataSourcesByTarget.set(edge.to.nodeId, slist) }
    slist.push(edge.from)
  }

  function isSharedPureReady(nodeId, localPins, visiting = new Set()) {
    if (visiting.has(nodeId)) return false
    const node = byId.get(nodeId)
    if (!node) return false
    const spec = lookupSpec(registry, node.typeId)
    if (spec?.mode !== "pure" || spec?.variableAccess) return false
    visiting.add(nodeId)
    for (const ref of dataSourcesByTarget.get(nodeId) ?? []) {
      const key = ref.nodeId + "\0" + ref.pinId
      if (localPins.has(key)) continue
      const src = byId.get(ref.nodeId)
      if (!src) return false
      if (src.typeId === "subgraph.input" || (!isSubgraph && src.typeId === "flow.start")) continue
      const srcSpec = lookupSpec(registry, src.typeId)
      if (srcSpec?.mode === "pure") {
        if (!emittedNodes.has(src.id) && !isSharedPureReady(src.id, localPins, visiting)) return false
      } else {
        if (!completedActionNodes.has(src.id)) return false
      }
    }
    visiting.delete(nodeId)
    return true
  }

  function hoistReadySharedPureNodes(pad, localPins) {
    let progressed = true
    while (progressed) {
      progressed = false
      for (const node of nodes) {
        if (emittedNodes.has(node.id)) continue
        const consumers = dataConsumersBySource.get(node.id)
        if (!consumers || consumers.size < 2) continue
        if (canInlineLiteral(node)) continue
        if (!isSharedPureReady(node.id, localPins)) continue
        emittedNodes.add(node.id)
        const pureInlined = []
        const expr = buildCallExpr(node, localPins, pad, { hasVarBinding: true, inlinedCollector: pureInlined })
        pushLine(pad + "const " + varNameByNode.get(node.id) + " = " + expr, [node.id, ...pureInlined])
        progressed = true
      }
    }
  }

  const pushLine = (text, nodeIds = []) => {
    lines.push(text)
    lineTags.push(nodeIds.filter(Boolean))
  }

  const markEdge = (fNode, fPin, tNode, tPin) => {
    emittedEdges.add(edgeSig(fNode, fPin, tNode, tPin))
  }

  function canInlineLiteral(srcNode) {
    if (includeMeta) return false
    if (!srcNode || srcNode.name || srcNode.breakpoint || srcNode.pinLabels) return false
    if ((outEdgeCount.get(srcNode.id) ?? 0) !== 1) return false
    if (srcNode.typeId === "data.text" && !dataIn.has(srcNode.id + "\0text")) return true
    if (srcNode.typeId === "data.number") return true
    if (srcNode.typeId === "data.boolean") return true
    if (srcNode.typeId === "json.parse" && !dataIn.has(srcNode.id + "\0text")) {
      try { JSON.parse(String(srcNode.config?.text ?? "{}")); return true } catch { return false }
    }
    return false
  }

  function exprForPin(ref, localPins, targetNodeId, targetPinId, pad = indent, inlinedCollector = null) {
    markEdge(ref.nodeId, ref.pinId, targetNodeId, targetPinId)
    const key = ref.nodeId + "\0" + ref.pinId
    if (localPins.has(key)) return localPins.get(key)
    const srcNode = byId.get(ref.nodeId)
    if (!srcNode) return "null"
    if (srcNode.typeId === "subgraph.input") return "input." + ref.pinId
    if (!isSubgraph && srcNode.typeId === "flow.start" && ref.pinId !== "done") return "input." + ref.pinId
    const srcSpec = lookupSpec(registry, srcNode.typeId)
    if (srcSpec?.mode === "pure") {
      if (canInlineLiteral(srcNode)) {
        emittedNodes.add(srcNode.id)
        if (inlinedCollector) inlinedCollector.push(srcNode.id)
        if (srcNode.typeId === "data.text") return formatLiteral(srcNode.config?.text ?? "")
        if (srcNode.typeId === "data.number") return formatLiteral(Number(srcNode.config?.value ?? 0))
        if (srcNode.typeId === "data.boolean") return formatLiteral(Boolean(srcNode.config?.value))
        if (srcNode.typeId === "json.parse") return JSON.stringify(JSON.parse(String(srcNode.config?.text ?? "{}")))
      }
      if (!emittedNodes.has(srcNode.id)) {
        emittedNodes.add(srcNode.id)
        const pureInlined = []
        const expr = buildCallExpr(srcNode, localPins, pad, { hasVarBinding: true, inlinedCollector: pureInlined })
        pushLine(pad + "const " + varNameByNode.get(srcNode.id) + " = " + expr, [srcNode.id, ...pureInlined])
      }
    }
    return varNameByNode.get(ref.nodeId) + "." + ref.pinId
  }

  function buildConfigPairs(node, spec, localPins, pad, {
    skipWired = false,
    hasVarBinding = false,
    skipPins = null,
    inlinedCollector = null,
  } = {}) {
    const pairs = []
    const defaults = spec?.defaults ?? {}
    if (node.id && (!hasVarBinding || node.id !== varNameByNode.get(node.id))) {
      pairs.push("id: " + formatLiteral(node.id))
    }
    if (node.breakpoint === true) pairs.push("breakpoint: true")
    if (Number.isFinite(node.version) && node.version !== (spec?.version ?? 1)) {
      pairs.push("version: " + node.version)
    }
    if (Array.isArray(node.custom) && node.custom.length) {
      pairs.push("custom: " + formatLiteral(node.custom))
    }

    const wiredPins = new Set()
    if (!skipWired) {
      const knownInputs = [...(spec?.inputs ?? []), ...(node.custom ?? [])]
      if (spec?.variableAccess === "set") knownInputs.push({ id: "value", type: "Any" })
      if (spec?.subgraphRole === "call") {
        const targetSg = subgraphsById.get(node.config?.subgraphId)
        for (const p of targetSg?.inputs ?? []) knownInputs.push(p)
      }
      const seenPinIds = new Set()
      for (const port of knownInputs) {
        if (port.type === "Exec" || seenPinIds.has(port.id) || skipPins?.has(port.id)) continue
        seenPinIds.add(port.id)
        const sources = dataIn.get(node.id + "\0" + port.id)
        if (!sources?.length) continue
        // 仅当全部源节点已被输出或为 pure 时内联引用，否则留给末尾 bp.wire 无损保真
        const allReady = sources.every((s) => {
          const sn = byId.get(s.nodeId)
          if (!sn) return false
          if (sn.typeId === "subgraph.input" || (!isSubgraph && sn.typeId === "flow.start")) return true
          if (localPins.has(s.nodeId + "\0" + s.pinId)) return true
          if (emittedNodes.has(s.nodeId)) return true
          return lookupSpec(registry, sn.typeId)?.mode === "pure"
        })
        if (!allReady) continue
        wiredPins.add(port.id)
        const expr = sources.length === 1
          ? exprForPin(sources[0], localPins, node.id, port.id, pad, inlinedCollector)
          : "[" + sources.map((s) => exprForPin(s, localPins, node.id, port.id, pad, inlinedCollector)).join(", ") + "]"
        pairs.push(formatKey(port.id) + ": " + expr)
      }
    }

    for (const [k, v] of Object.entries(node.config ?? {})) {
      if (wiredPins.has(k) || skipPins?.has(k)) continue
      if (node.typeId === "flow.subgraph" && k === "subgraphId") continue
      if (spec && JSON.stringify(v) === JSON.stringify(defaults[k])) continue
      pairs.push(formatKey(k) + ": " + formatLiteral(v))
    }
    return pairs
  }

  function buildCallExpr(node, localPins, pad, opts = {}) {
    const spec = lookupSpec(registry, node.typeId)
    const pairs = buildConfigPairs(node, spec, localPins, pad, opts)
    const objStr = pairs.length ? "{ " + pairs.join(", ") + " }" : ""
    const nameArg = node.name ? formatLiteral(node.name) : ""
    if (node.typeId === "flow.subgraph") {
      const sgId = node.config?.subgraphId ?? ""
      const target = sgVarMap.get(sgId) || formatLiteral(sgId)
      const parts = [nameArg, target, objStr].filter(Boolean)
      return "bp.call(" + parts.join(", ") + ")"
    }
    const alias = primaryAliasForNode(registry, node.typeId)
    if (alias && spec) {
      // 有业务名称但参数对象为空时必须显式输出 {}，避免重编译时将单字符串误判为位置输入
      const parts = nameArg ? [nameArg, objStr || "{}"] : (objStr ? [objStr] : [])
      return "bp." + alias + "(" + parts.join(", ") + ")"
    }
    const parts = nameArg
      ? [formatLiteral(node.typeId), nameArg, objStr || "{}"]
      : (objStr ? [formatLiteral(node.typeId), objStr] : [formatLiteral(node.typeId)])
    const fnName = spec?.mode === "pure" ? "bp.pure" : "bp.node"
    return fnName + "(" + parts.join(", ") + ")"
  }

  function hasDataConsumers(nodeId) {
    return edges.some((e) => e.from.nodeId === nodeId && !isExecEdge(e, byId, registry))
  }

  function chainHasFailable(startIds) {
    const queue = [...startIds]
    const seen = new Set()
    while (queue.length) {
      const id = queue.shift()
      if (seen.has(id)) continue
      seen.add(id)
      const n = byId.get(id)
      if (!n) continue
      const sp = lookupSpec(registry, n.typeId)
      if ((sp?.outputs ?? []).some((p) => p.id === "failed" && p.type === "Exec")) return true
      for (const p of sp?.outputs ?? []) {
        if (p.type !== "Exec") continue
        for (const nxt of execOut.get(id + "\0" + p.id) ?? []) queue.push(nxt)
      }
    }
    return false
  }

  function collectTryReachable(startIds, stopIds) {
    const visited = new Set()
    const queue = [...startIds]
    while (queue.length) {
      const id = queue.shift()
      if (!id || visited.has(id) || stopIds.has(id)) continue
      const n = byId.get(id)
      if (!n) continue
      const sp = lookupSpec(registry, n.typeId)
      if (!sp || sp.mode === "pure") continue
      visited.add(id)
      const nextPins = (n.typeId === "flow.foreach" || n.typeId === "flow.for-range"
        || n.typeId === "flow.retry" || n.typeId === "flow.parallel")
        ? ["done"]
        : (sp.outputs ?? []).filter((p) => p.type === "Exec" && p.id !== "failed").map((p) => p.id)
      for (const p of nextPins) {
        for (const nxt of execOut.get(id + "\0" + p) ?? []) queue.push(nxt)
      }
    }
    return visited
  }

  function collectExecReachable(startIds) {
    const visited = new Set()
    const queue = [...startIds]
    while (queue.length) {
      const id = queue.shift()
      if (!id || visited.has(id) || emittedNodes.has(id)) continue
      const n = byId.get(id)
      if (!n) continue
      const sp = lookupSpec(registry, n.typeId)
      if (!sp || sp.mode === "pure") continue
      visited.add(id)
      for (const p of sp.outputs ?? []) {
        if (p.type !== "Exec") continue
        for (const nxt of execOut.get(id + "\0" + p.id) ?? []) queue.push(nxt)
      }
    }
    return visited
  }

  function allDataConsumersInScope(sourceId, allowedActionIds) {
    const queue = [...(dataConsumersBySource.get(sourceId) ?? [])]
    const seen = new Set()
    while (queue.length) {
      const cid = queue.shift()
      if (seen.has(cid)) continue
      seen.add(cid)
      const cn = byId.get(cid)
      if (!cn) return false
      const csp = lookupSpec(registry, cn.typeId)
      if (csp?.mode === "pure") {
        for (const nextC of dataConsumersBySource.get(cid) ?? []) queue.push(nextC)
      } else if (!allowedActionIds.has(cid)) {
        return false
      }
    }
    return true
  }

  function canCollapseSharedCatch(node, spec, failedIds, nextIds, activeCatchId) {
    if (activeCatchId || failedIds.length !== 1 || !spec || spec.missing) return null
    const catchNode = byId.get(failedIds[0])
    if (!catchNode || catchNode.typeId !== "flow.catch" || emittedNodes.has(catchNode.id)) return null
    if (catchNode.name || catchNode.breakpoint || catchNode.pinLabels || catchNode.custom?.length) return null
    const expectedCatchId = autoCatchCount === 0 ? "catch" : "catch_" + (autoCatchCount + 1)
    if (catchNode.id !== expectedCatchId) return null
    const inEdges = execIn.get(catchNode.id) ?? []
    if (!inEdges.length || !inEdges.every((e) => e.fromPinId === "failed" && e.toPinId === "in")) return null
    const nodeHasErrorPin = (spec.outputs ?? []).some((p) => p.id === "error" && p.type === "Text")
    if (inEdges.length === 1 && nodeHasErrorPin) return null
    const stopIds = new Set(emittedNodes)
    stopIds.add(catchNode.id)
    const bodyReachable = collectTryReachable(nextIds, stopIds)
    const trySet = new Set([node.id, ...bodyReachable])
    if (!inEdges.every((e) => trySet.has(e.fromNodeId))) return null
    for (const id of bodyReachable) {
      const n = byId.get(id)
      const sp = lookupSpec(registry, n?.typeId)
      if (!sp || sp.missing) return null
      if ((sp.outputs ?? []).some((p) => p.id === "failed" && p.type === "Exec")) {
        const fIds = execOut.get(id + "\0failed") ?? []
        if (fIds.length !== 1 || fIds[0] !== catchNode.id) return null
      }
    }
    const catchDoneIds = execOut.get(catchNode.id + "\0done") ?? []
    const catchReachable = collectExecReachable(catchDoneIds)
    if (!allDataConsumersInScope(catchNode.id, catchReachable)) return null
    return catchNode
  }

  function emitCatchTail(node, failedIds, nextIds, pad, localPins, emitBody) {
    const tryPad = pad + "  "
    pushLine(pad + "try {")
    emitBody(tryPad)
    if (nextIds.length) {
      emitChain(node.id, "done", nextIds, tryPad, localPins, null)
    }
    pushLine(pad + "} catch (err) {")
    const catchPins = new Map(localPins)
    catchPins.set(node.id + "\0error", "err")
    emitChain(node.id, "failed", failedIds, tryPad, catchPins, null)
    pushLine(pad + "}")
  }

  function emitSharedCatchTail(node, catchNode, nextIds, pad, localPins, emitBody) {
    autoCatchCount += 1
    emittedNodes.add(catchNode.id)
    markEdge(node.id, "failed", catchNode.id, "in")
    const tryPad = pad + "  "
    pushLine(pad + "try {")
    emitBody(tryPad)
    if (nextIds.length) {
      emitChain(node.id, "done", nextIds, tryPad, localPins, catchNode.id)
    }
    pushLine(pad + "} catch (err) {")
    const catchPins = new Map(localPins)
    catchPins.set(catchNode.id + "\0error", "err")
    completedActionNodes.add(catchNode.id)
    hoistReadySharedPureNodes(tryPad, catchPins)
    const catchDoneIds = execOut.get(catchNode.id + "\0done") ?? []
    emitChain(catchNode.id, "done", catchDoneIds, tryPad, catchPins, null)
    pushLine(pad + "}")
  }

  function handleCatchOrMark(node, spec, failedIds, nextIds, pad, localPins, emitBody, activeCatchId) {
    if (activeCatchId && failedIds.length === 1 && failedIds[0] === activeCatchId) {
      markEdge(node.id, "failed", activeCatchId, "in")
      return false
    }
    const sharedCatch = canCollapseSharedCatch(node, spec, failedIds, nextIds, activeCatchId)
    if (sharedCatch) {
      emitSharedCatchTail(node, sharedCatch, nextIds, pad, localPins, emitBody)
      return true
    }
    if (!activeCatchId && failedIds.length && spec && (!nextIds.length || !chainHasFailable(nextIds))) {
      emitCatchTail(node, failedIds, nextIds, pad, localPins, emitBody)
      return true
    }
    return false
  }

  function emitChain(fromNodeId, exitPin, startNodeIds, pad, localPins, activeCatchId = null) {
    for (const startId of startNodeIds) {
      let prevId = fromNodeId
      let prevExit = exitPin
      let curId = startId
      while (curId && !emittedNodes.has(curId)) {
        const node = byId.get(curId)
        if (!node) break
        const spec = lookupSpec(registry, node.typeId)
        if (spec?.mode === "pure") break
        if (prevId && prevExit) markEdge(prevId, prevExit, curId, "in")
        emittedNodes.add(curId)

        if (node.typeId === "subgraph.output" || node.typeId === "flow.output") {
          const retInlined = []
          const outPairs = []
          for (const pin of scope.outputs ?? []) {
            const sources = dataIn.get(node.id + "\0" + pin.id)
            if (sources?.length) {
              outPairs.push(formatKey(pin.id) + ": " + exprForPin(sources[0], localPins, node.id, pin.id, pad, retInlined))
            }
          }
          if (outPairs.length) {
            pushLine(pad + "return { " + outPairs.join(", ") + " }", [node.id, ...retInlined])
          } else if (pad.length > indent.length || node.breakpoint || node.name) {
            pushLine(pad + "return {}", [node.id])
          }
          break
        }

        if (node.typeId === "flow.break") {
          const expectedBreakId = autoBreakCount === 0 ? "break" : "break_" + (autoBreakCount + 1)
          if (!node.name && !node.breakpoint && !node.pinLabels && node.id === expectedBreakId) {
            autoBreakCount += 1
            pushLine(pad + "break", [node.id])
          } else {
            const inlined = []
            pushLine(pad + buildCallExpr(node, localPins, pad, { hasVarBinding: false, inlinedCollector: inlined }), [node.id, ...inlined])
          }
          break
        }

        if (node.typeId === "flow.if") {
          const condInlined = []
          const condSources = dataIn.get(node.id + "\0value")
          const condExpr = condSources?.length
            ? exprForPin(condSources[0], localPins, node.id, "value", pad, condInlined)
            : formatLiteral(Boolean(node.config?.value))
          const trueIds = execOut.get(node.id + "\0true") ?? []
          const falseIds = execOut.get(node.id + "\0false") ?? []
          const expectedBranchId = autoBranchCount === 0 ? "branch" : "branch_" + (autoBranchCount + 1)
          if (!node.name && !node.breakpoint && !node.pinLabels && !node.custom?.length && node.id === expectedBranchId) {
            autoBranchCount += 1
            pushLine(pad + "if (" + condExpr + ") {", [node.id, ...condInlined])
            emitChain(node.id, "true", trueIds, pad + "  ", localPins, activeCatchId)
            if (falseIds.length) {
              pushLine(pad + "} else {")
              emitChain(node.id, "false", falseIds, pad + "  ", localPins, activeCatchId)
            }
            pushLine(pad + "}")
          } else {
            const metaPairs = ["id: " + formatLiteral(node.id)]
            if (node.breakpoint === true) metaPairs.push("breakpoint: true")
            const namePrefix = node.name ? formatLiteral(node.name) + ", " : ""
            pushLine(pad + "bp.branch(" + namePrefix + condExpr + ", { " + metaPairs.join(", ") + " }, () => {", [node.id, ...condInlined])
            emitChain(node.id, "true", trueIds, pad + "  ", localPins, activeCatchId)
            if (falseIds.length) {
              pushLine(pad + "}, () => {")
              emitChain(node.id, "false", falseIds, pad + "  ", localPins, activeCatchId)
            }
            pushLine(pad + "})")
          }
          break
        }

        if (node.typeId === "flow.foreach") {
          const v = varNameByNode.get(node.id)
          const inlined = []
          const itemsSrc = dataIn.get(node.id + "\0items")
          const itemsExpr = itemsSrc?.length
            ? exprForPin(itemsSrc[0], localPins, node.id, "items", pad, inlined)
            : "undefined"
          const needVar = hasDataConsumers(node.id)
          const pairs = buildConfigPairs(node, spec, localPins, pad, {
            hasVarBinding: needVar,
            skipPins: new Set(["items"]),
            inlinedCollector: inlined,
          })
          const optStr = pairs.length ? ", { " + pairs.join(", ") + " }" : ""
          const namePrefix = node.name ? formatLiteral(node.name) + ", " : ""
          const eachIds = execOut.get(node.id + "\0each") ?? []
          const subPins = new Map(localPins)
          subPins.set(node.id + "\0item", "item")
          subPins.set(node.id + "\0index", "index")
          subPins.set(node.id + "\0state", "state")
          pushLine(pad + (needVar ? "const " + v + " = " : "") + "bp.forEach(" + namePrefix + itemsExpr + optStr + ", (item, index, state) => {", [node.id, ...inlined])
          emitChain(node.id, "each", eachIds, pad + "  ", subPins, null)
          pushLine(pad + "})")
          completedActionNodes.add(node.id)
          hoistReadySharedPureNodes(pad, localPins)
          const nextIds = execOut.get(node.id + "\0done") ?? []
          prevId = node.id
          prevExit = "done"
          curId = nextIds[0] ?? null
          if (nextIds.length > 1) emitChain(node.id, "done", nextIds.slice(1), pad, localPins, activeCatchId)
          continue
        }

        if (node.typeId === "flow.for-range") {
          const v = varNameByNode.get(node.id)
          const inlined = []
          const needVar = hasDataConsumers(node.id)
          const pairs = buildConfigPairs(node, spec, localPins, pad, { hasVarBinding: needVar, inlinedCollector: inlined })
          const optStr = "{ " + pairs.join(", ") + " }"
          const namePrefix = node.name ? formatLiteral(node.name) + ", " : ""
          const eachIds = execOut.get(node.id + "\0each") ?? []
          const subPins = new Map(localPins)
          subPins.set(node.id + "\0index", "index")
          subPins.set(node.id + "\0state", "state")
          pushLine(pad + (needVar ? "const " + v + " = " : "") + "bp.forRange(" + namePrefix + optStr + ", (index, state) => {", [node.id, ...inlined])
          emitChain(node.id, "each", eachIds, pad + "  ", subPins, null)
          pushLine(pad + "})")
          completedActionNodes.add(node.id)
          hoistReadySharedPureNodes(pad, localPins)
          const nextIds = execOut.get(node.id + "\0done") ?? []
          prevId = node.id
          prevExit = "done"
          curId = nextIds[0] ?? null
          if (nextIds.length > 1) emitChain(node.id, "done", nextIds.slice(1), pad, localPins, activeCatchId)
          continue
        }

        if (node.typeId === "flow.retry") {
          const v = varNameByNode.get(node.id)
          const needVar = hasDataConsumers(node.id)
          const failedIds = execOut.get(node.id + "\0failed") ?? []
          const nextIds = execOut.get(node.id + "\0done") ?? []
          const tryIds = execOut.get(node.id + "\0try") ?? []
          const subPins = new Map(localPins)
          subPins.set(node.id + "\0attempt", "attempt")
          const emitRetry = (curPad) => {
            const inlined = []
            const pairs = buildConfigPairs(node, spec, localPins, curPad, { hasVarBinding: needVar, inlinedCollector: inlined })
            const optStr = pairs.length ? "{ " + pairs.join(", ") + " }, " : ""
            const namePrefix = node.name ? formatLiteral(node.name) + ", " : ""
            pushLine(curPad + (needVar ? "const " + v + " = " : "") + "bp.retry(" + namePrefix + optStr + "(attempt) => {", [node.id, ...inlined])
            emitChain(node.id, "try", tryIds, curPad + "  ", subPins, null)
            pushLine(curPad + "})")
          }
          if (handleCatchOrMark(node, spec, failedIds, nextIds, pad, localPins, emitRetry, activeCatchId)) {
            break
          }
          emitRetry(pad)
          prevId = node.id
          prevExit = "done"
          curId = nextIds[0] ?? null
          if (nextIds.length > 1) emitChain(node.id, "done", nextIds.slice(1), pad, localPins, activeCatchId)
          continue
        }

        if (node.typeId === "flow.parallel") {
          const v = varNameByNode.get(node.id)
          const needVar = hasDataConsumers(node.id)
          const failedIds = execOut.get(node.id + "\0failed") ?? []
          const nextIds = execOut.get(node.id + "\0done") ?? []
          const allBranchPins = ["branch0", "branch1", "branch2"]
          let maxBranchIdx = -1
          allBranchPins.forEach((p, idx) => {
            if ((execOut.get(node.id + "\0" + p) ?? []).length > 0) maxBranchIdx = idx
          })
          const branchPins = maxBranchIdx >= 0 ? allBranchPins.slice(0, maxBranchIdx + 1) : []
          const emitParallel = (curPad) => {
            const inlined = []
            const pairs = buildConfigPairs(node, spec, localPins, curPad, { hasVarBinding: needVar, inlinedCollector: inlined })
            const optStr = pairs.length ? "{ " + pairs.join(", ") + " }, " : ""
            const namePrefix = node.name ? formatLiteral(node.name) + ", " : ""
            if (!branchPins.length) {
              pushLine(curPad + (needVar ? "const " + v + " = " : "") + "bp.parallel(" + namePrefix + optStr + "[])", [node.id, ...inlined])
              return
            }
            pushLine(curPad + (needVar ? "const " + v + " = " : "") + "bp.parallel(" + namePrefix + optStr + "[", [node.id, ...inlined])
            for (const bpPin of branchPins) {
              const targets = execOut.get(node.id + "\0" + bpPin) ?? []
              if (!targets.length) {
                pushLine(curPad + "  () => {},")
              } else {
                pushLine(curPad + "  () => {")
                emitChain(node.id, bpPin, targets, curPad + "    ", localPins, null)
                pushLine(curPad + "  },")
              }
            }
            pushLine(curPad + "])")
          }
          if (handleCatchOrMark(node, spec, failedIds, nextIds, pad, localPins, emitParallel, activeCatchId)) {
            break
          }
          emitParallel(pad)
          prevId = node.id
          prevExit = "done"
          curId = nextIds[0] ?? null
          if (nextIds.length > 1) emitChain(node.id, "done", nextIds.slice(1), pad, localPins, activeCatchId)
          continue
        }

        if (node.typeId === "flow.pause") {
          const v = varNameByNode.get(node.id)
          const inlined = []
          const callStr = buildCallExpr(node, localPins, pad, { hasVarBinding: true, inlinedCollector: inlined })
          pushLine(pad + "const " + v + " = " + callStr, [node.id, ...inlined])
          const approvedIds = execOut.get(node.id + "\0approved") ?? []
          const rejectedIds = execOut.get(node.id + "\0rejected") ?? []
          if (approvedIds.length || rejectedIds.length) {
            pushLine(pad + "if (" + v + ".approved) {")
            emitChain(node.id, "approved", approvedIds, pad + "  ", localPins, activeCatchId)
            if (rejectedIds.length) {
              pushLine(pad + "} else {")
              emitChain(node.id, "rejected", rejectedIds, pad + "  ", localPins, activeCatchId)
            }
            pushLine(pad + "}")
          }
          break
        }

        const failedIds = execOut.get(node.id + "\0failed") ?? []
        const nextIds = execOut.get(node.id + "\0done") ?? []
        const v = varNameByNode.get(node.id)
        const needVar = hasDataConsumers(node.id)
        const emitAction = (curPad) => {
          const inlined = []
          const callStr = buildCallExpr(node, localPins, curPad, { hasVarBinding: needVar, inlinedCollector: inlined })
          pushLine(curPad + (needVar ? "const " + v + " = " : "") + callStr, [node.id, ...inlined])
          completedActionNodes.add(node.id)
          hoistReadySharedPureNodes(curPad, localPins)
        }
        if (handleCatchOrMark(node, spec, failedIds, nextIds, pad, localPins, emitAction, activeCatchId)) {
          break
        }

        emitAction(pad)
        prevId = node.id
        prevExit = "done"
        curId = nextIds[0] ?? null
        if (nextIds.length > 1) emitChain(node.id, "done", nextIds.slice(1), pad, localPins, activeCatchId)
      }
    }
  }

  // 提升被多个目标节点共享、且不依赖动作输出的纯数据节点（如共享图片/常量输入），
  // 防止被首次消费它的 if/else/try 子块捕获而导致同级或后续分支引用越界。
  hoistReadySharedPureNodes(indent, new Map())

  const entryNodes = nodes.filter((n) => lookupSpec(registry, n.typeId)?.entry)
  const manualEntries = entryNodes.filter((n) => !lookupSpec(registry, n.typeId)?.trigger)
  const triggerEntries = entryNodes.filter((n) => Boolean(lookupSpec(registry, n.typeId)?.trigger))

  if (manualEntries.length) {
    const primary = manualEntries[0]
    emittedNodes.add(primary.id)
    completedActionNodes.add(primary.id)
    const entryOutPin = firstExecOutPin(lookupSpec(registry, primary.typeId))
    emitChain(primary.id, entryOutPin, execOut.get(primary.id + "\0" + entryOutPin) ?? [], indent, new Map())
  }

  for (const trig of triggerEntries) {
    emittedNodes.add(trig.id)
    completedActionNodes.add(trig.id)
    const spec = lookupSpec(registry, trig.typeId)
    const method = primaryAliasForNode(registry, trig.typeId)
    const inlined = []
    const pairs = buildConfigPairs(trig, spec, new Map(), indent, { hasVarBinding: false, inlinedCollector: inlined })
    const optStr = pairs.length ? "{ " + pairs.join(", ") + " }, " : ""
    const namePrefix = trig.name ? formatLiteral(trig.name) + ", " : ""
    const evVar = varNameByNode.get(trig.id)
    if (method) {
      pushLine(indent + "bp." + method + "(" + namePrefix + optStr + "(" + evVar + ") => {", [trig.id, ...inlined])
    } else {
      pushLine(indent + "bp.onTrigger(" + formatLiteral(trig.typeId) + ", " + namePrefix + optStr + "(" + evVar + ") => {", [trig.id, ...inlined])
    }
    hoistReadySharedPureNodes(indent + "  ", new Map())
    const trigOutPin = firstExecOutPin(spec)
    emitChain(trig.id, trigOutPin, execOut.get(trig.id + "\0" + trigOutPin) ?? [], indent + "  ", new Map())
    pushLine(indent + "})")
  }

  // 无损保真：将未连到入口的草稿/孤立/次入口节点输出到 bp.draft(() => { ... })
  const unvisited = nodes.filter((n) => !emittedNodes.has(n.id))
  if (unvisited.length) {
    pushLine(indent + "bp.draft(() => {")
    for (const node of unvisited) {
      emittedNodes.add(node.id)
      const v = varNameByNode.get(node.id)
      const callStr = buildCallExpr(node, new Map(), indent + "  ", { skipWired: true, hasVarBinding: true })
      pushLine(indent + "  const " + v + " = " + callStr, [node.id])
    }
    pushLine(indent + "})")
  }

  // 无损保真：补齐任何尚未由控制流或参数隐式表达的残余边
  for (const edge of edges) {
    const sig = edgeSig(edge.from.nodeId, edge.from.pinId, edge.to.nodeId, edge.to.pinId)
    if (emittedEdges.has(sig)) continue
    pushLine(indent + "bp.wire("
      + formatLiteral(edge.from.nodeId) + ", "
      + formatLiteral(edge.from.pinId) + ", "
      + formatLiteral(edge.to.nodeId) + ", "
      + formatLiteral(edge.to.pinId) + ")", [edge.from.nodeId, edge.to.nodeId])
  }

  return {
    lines,
    lineTags,
    manualEntry: manualEntries[0] ?? null,
    hasTrigger: triggerEntries.length > 0,
  }
}

function decompileBlueprintWithMap(doc, registry, { includeMeta = false } = {}) {
  if (!asRecord(doc) || !Array.isArray(doc.nodes) || !Array.isArray(doc.edges)) {
    throw new Error("无法导出蓝图脚本：蓝图文档结构无效")
  }
  const out = []
  const lineMap = []
  const sgVarMap = new Map()
  const subgraphsById = new Map((doc.subgraphs ?? []).filter((sg) => asRecord(sg) && sg.id).map((sg) => [sg.id, sg]))
  const usedSgVars = new Set(["workflow", "subgraph", "bp"])

  const appendOut = (text, scopeId = null, nodeIds = []) => {
    out.push(text)
    if (nodeIds.length) {
      lineMap.push({ line: out.length, scopeId, nodeIds: [...new Set(nodeIds)] })
    }
  }

  const formatPinEntry = (p) => formatKey(p.id) + ": "
    + (p.label && p.label !== p.id ? "{ type: " + formatLiteral(p.type) + ", label: " + formatLiteral(p.label) + " }" : formatLiteral(p.type))

  for (const sg of doc.subgraphs ?? []) {
    const sgVar = toSafeVar(sg.id || sg.name || "sub", usedSgVars)
    sgVarMap.set(sg.id, sgVar)
    const sgRes = decompileScope(sg, registry, { indent: "  ", isSubgraph: true, sgVarMap, subgraphsById, includeMeta })
    const inEntries = (sg.inputs ?? []).map(formatPinEntry).join(", ")
    const outEntries = (sg.outputs ?? []).map(formatPinEntry).join(", ")
    const sgOutNode = (sg.nodes ?? []).find((n) => n.typeId === "subgraph.output")
    const sigParts = [
      "id: " + formatLiteral(sg.id),
      ...(inEntries ? ["inputs: { " + inEntries + " }"] : []),
      ...(outEntries ? ["outputs: { " + outEntries + " }"] : []),
      ...(Array.isArray(sg.variables) && sg.variables.length ? ["variables: " + JSON.stringify(sg.variables)] : []),
      ...(!sgRes.manualEntry ? ["noInput: true"] : (sgRes.manualEntry.id !== "sg_in" ? ["inputId: " + formatLiteral(sgRes.manualEntry.id)] : [])),
      ...(sgOutNode && sgOutNode.id !== "sg_out" ? ["outputId: " + formatLiteral(sgOutNode.id)] : []),
    ]
    appendOut(
      "const " + sgVar + " = subgraph(" + formatLiteral(sg.name || sg.id) + ", { " + sigParts.join(", ") + " }, (bp, input) => {",
      sg.id,
      sgRes.manualEntry ? [sgRes.manualEntry.id] : []
    )
    let sgOutMapped = false
    for (let i = 0; i < sgRes.lines.length; i++) {
      const tags = sgRes.lineTags[i] ?? []
      if (sgOutNode && tags.includes(sgOutNode.id)) sgOutMapped = true
      appendOut(sgRes.lines[i], sg.id, tags)
    }
    appendOut("})", sg.id, sgOutNode && !sgOutMapped ? [sgOutNode.id] : [])
    appendOut("")
  }

  const rootRes = decompileScope(doc, registry, { indent: "  ", isSubgraph: false, sgVarMap, subgraphsById, includeMeta })
  const wfOutNode = (doc.nodes ?? []).find((n) => n.typeId === "flow.output")
  const wfInEntries = (doc.inputs ?? []).map(formatPinEntry).join(", ")
  const wfOutEntries = (doc.outputs ?? []).map(formatPinEntry).join(", ")
  const wfOpts = []
  if (typeof doc.description === "string" && doc.description.trim()) {
    wfOpts.push("description: " + formatLiteral(doc.description.trim()))
  }
  if (doc.demo === true) wfOpts.push("demo: true")
  if (wfInEntries) wfOpts.push("inputs: { " + wfInEntries + " }")
  if (wfOutEntries) wfOpts.push("outputs: { " + wfOutEntries + " }")
  if (Array.isArray(doc.variables) && doc.variables.length) {
    wfOpts.push("variables: " + JSON.stringify(doc.variables))
  }
  if (!rootRes.manualEntry) {
    wfOpts.push("noStart: true")
  } else if (rootRes.manualEntry.id !== "start") {
    wfOpts.push("startId: " + formatLiteral(rootRes.manualEntry.id))
  }
  if (wfOutNode && wfOutNode.id !== "wf_out") {
    wfOpts.push("outputId: " + formatLiteral(wfOutNode.id))
  }
  const optArg = wfOpts.length ? ", { " + wfOpts.join(", ") + " }" : ""
  const wfFnParams = wfInEntries ? "(bp, input)" : "(bp)"
  appendOut(
    "export default workflow(" + formatLiteral(doc.name || "未命名蓝图") + optArg + ", " + wfFnParams + " => {",
    null,
    rootRes.manualEntry ? [rootRes.manualEntry.id] : []
  )
  let wfOutMapped = false
  for (let i = 0; i < rootRes.lines.length; i++) {
    const tags = rootRes.lineTags[i] ?? []
    if (wfOutNode && tags.includes(wfOutNode.id)) wfOutMapped = true
    appendOut(rootRes.lines[i], null, tags)
  }
  appendOut("})", null, wfOutNode && !wfOutMapped ? [wfOutNode.id] : [])

  if (includeMeta) {
    const meta = buildScriptMeta(doc)
    if (meta) appendOut("// @bp-meta " + JSON.stringify(meta))
  }
  return {
    script: out.join("\n") + "\n",
    lineMap,
  }
}

function decompileBlueprintToScript(doc, registry, options = {}) {
  return decompileBlueprintWithMap(doc, registry, options).script
}

module.exports = {
  decompileBlueprintToScript,
  decompileBlueprintWithMap,
}
