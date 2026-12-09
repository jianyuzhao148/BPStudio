"use strict"
const { compileDocument, resolveEntryNode, refKey } = require("./document.cjs")
const { scopeServicesForNode } = require("./permissions.cjs")
const { listAvailableBlueprints, executeChildBlueprint } = require("./child-run.cjs")
const {
  MAX_TRACE_EVENTS,
  MAX_TRACE_TEXT,
  ALLOWED_TRACE_KINDS,
  trimText,
  sanitizeTraceData,
  formatOutputDetail,
} = require("./engine-helpers.cjs")
const { asRecord, own, previewValue } = require("../sdk/node.cjs")
const { sanitizeOutputPreview } = require("../sdk/plugin.cjs")

class LoopBreak extends Error {}

function scope(parent = null, loopPath = parent?.loopPath ?? [], loopState = parent?.loopState ?? null, caughtError = parent?.caughtError ?? "") {
  return { parent, loopPath, loopState, caughtError, outputs: new Map(), pure: new Map() }
}

async function runBlueprint(raw, options) {
  const {
    registry,
    services,
    signal = new AbortController().signal,
    onEvent = () => {},
    waitForResume,
    pinnedOutputs = null,
    trigger = null,
    depth = 0,
    activeSubgraph = null,
    subgraphInputs = {},
    subgraphOutputsTarget = null,
    workflowInputs = {},
    workflowOutputsTarget = null,
    callId = "",
    blueprintLoader = null,
  } = options
  const capturedWorkflowOutputs = workflowOutputsTarget ?? {}
  if (depth > 16) throw new Error("子蓝图嵌套层级超过上限 (16)")
  const runId = options.runId ?? crypto.randomUUID()
  let sequence = 0
  let steps = 0
  let stepPausePending = false
  const send = (event) => onEvent({ runId, sequence: ++sequence, ...event })
  const replay = options.nodeRun ?? options.singleNode
  const downstream = replay?.mode === "from"
  const single = downstream ? null : replay
  const historicalOutputs = new Map()
  const reusableReplayPins = new Set()
  let dispatchDepth = 0
  let pauseQueue = Promise.resolve()

  function createLinkedAbort(parentSignal) {
    const controller = new AbortController()
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason)
      return { controller, cleanup: () => {} }
    }
    const onAbort = () => controller.abort(parentSignal.reason)
    parentSignal.addEventListener("abort", onAbort, { once: true })
    return {
      controller,
      cleanup: () => parentSignal.removeEventListener("abort", onAbort),
    }
  }

  function resolvePinnedOutput(indexed) {
    if (!asRecord(pinnedOutputs) || !indexed) return null
    const { node, spec } = indexed
    if (spec.entry || spec.mode === "control" || spec.subgraphRole) return null
    if (single && single.nodeId === node.id) return null
    const scopeKey = activeSubgraph ? (activeSubgraph.id + "\0" + node.id) : node.id
    const entry = own(pinnedOutputs, scopeKey) ? pinnedOutputs[scopeKey] : null
    if (!asRecord(entry) || entry.typeId !== node.typeId || !asRecord(entry.outputs)) return null
    if ((entry.version ?? 1) !== (node.version ?? 1)) return null
    return entry
  }
  if (single?.subgraphId && !activeSubgraph) {
    const sg = raw.subgraphs?.find(({ id }) => id === single.subgraphId)
    if (!sg) throw new Error("找不到历史执行所在的子蓝图")
    return runBlueprint({ ...raw, nodes: sg.nodes, edges: sg.edges, variables: sg.variables ?? [] }, {
      ...options, activeSubgraph: sg, onEvent: (event) => onEvent({ ...event, subgraphId: sg.id }),
    })
  }
  let { doc, variables, subgraphs, nodes, inputEdges, outputEdges, starts } = compileDocument(raw, registry, { activeSubgraph })
  let entryNode = replay ? null : resolveEntryNode(starts, { activeSubgraph, trigger })
  const root = scope()
  const visits = new Map()
  const failures = []
  const recentOutputs = []
  const variableValues = new Map([...variables].map(([id, variable]) => [id, structuredClone(variable.defaultValue)]))
  let variablesRevision = 0

  function prepareGraphUpdate(graph) {
    const scope = activeSubgraph && graph.subgraphs?.find(({ id }) => id === activeSubgraph.id)
    if (activeSubgraph && !scope) throw new Error("请保留执行中的子蓝图")
    if (scope && ["inputs", "outputs"].some((side) =>
      JSON.stringify(scope[side] ?? []) !== JSON.stringify(activeSubgraph[side] ?? []))) {
      throw new Error("请保留执行中的子蓝图输入和输出")
    }
    const next = compileDocument(scope
      ? { ...graph, nodes: scope.nodes, edges: scope.edges, variables: scope.variables ?? [] }
      : graph, registry, { activeSubgraph: scope })
    const nextEntry = entryNode ? next.starts.find((item) => item.node.id === entryNode.node.id) : null
    if (!nextEntry || (!scope && next.starts.filter((item) => !item.spec?.trigger).length > 1)) throw new Error("请保留本次运行的入口")
    for (const id of visits.keys()) {
      const before = nodes.get(id)
      const after = next.nodes.get(id)
      if (after?.node.typeId !== before.node.typeId || after.node.version !== before.node.version) {
        throw new Error("请保留已执行节点及其类型：" + id)
      }
    }
    for (const [id, variable] of variables) {
      if (next.variables.get(id)?.type !== variable.type) throw new Error("请保留运行中的变量及其类型：" + variable.name)
    }
    const commitParent = options.prepareParentUpdate?.(graph)
    return () => {
      commitParent?.()
      doc = next.doc
      variables = next.variables
      subgraphs = next.subgraphs
      nodes = next.nodes
      inputEdges = next.inputEdges
      outputEdges = next.outputEdges
      starts = next.starts
      entryNode = nextEntry
      for (const [id, variable] of variables) {
        if (!variableValues.has(id)) variableValues.set(id, structuredClone(variable.defaultValue))
      }
      variablesRevision++
    }
  }

  function rememberOutput(record) {
    if (options.shareReplayOutputs) {
      const key = crypto.randomUUID()
      send({ type: "replay-output", key, record })
      historicalOutputs.set(record.nodeId, key)
    } else {
      historicalOutputs.set(record.nodeId, record)
    }
  }

  function supportsSingle(spec) {
    return !spec.entry && !spec.subgraphRole && spec.mode !== "control"
  }

  function connections(indexed) {
    return Object.fromEntries(indexed.ports.in.filter((pin) => pin.type !== "Exec").map((pin) => [
      pin.id, (inputEdges.get(refKey(indexed.node.id, pin.id)) ?? []).map(({ nodeId, pinId }) => [nodeId, pinId]),
    ]))
  }

  function checkValue(definition, value) {
    if (value === undefined) return
    if (!registry.accepts(definition.type, value)) {
      throw new Error(definition.label + " 需要 " + definition.type + " 类型")
    }
  }

  function recordRecentOutput(indexed, outputs) {
    const entries = Object.entries(outputs)
    if (!entries.length) return
    const item = {
      nodeId: indexed.node.id,
      nodeLabel: indexed.node.name || indexed.spec.label,
      outputs: Object.fromEntries(entries.map(([key, value]) => [key, {
        value: structuredClone(value),
        preview: previewValue(value),
      }])),
    }
    const existing = recentOutputs.findIndex((entry) => entry.nodeId === item.nodeId)
    if (existing >= 0) recentOutputs.splice(existing, 1)
    recentOutputs.push(item)
    if (recentOutputs.length > 6) recentOutputs.shift()
  }

  function captureSnapshot(indexed, frame) {
    const vars = [...variables.values()].map((variable) => {
      const value = variableValues.get(variable.id)
      return {
        id: variable.id,
        name: variable.name,
        type: variable.type,
        value: structuredClone(value),
        preview: previewValue(value),
      }
    })
    const upstream = []
    const seen = new Set()
    for (const port of indexed.ports.in) {
      if (port.type === "Exec") continue
      for (const source of inputEdges.get(refKey(indexed.node.id, port.id)) ?? []) {
        for (let current = frame; current; current = current.parent) {
          if (!current.outputs.has(source.nodeId)) continue
          const value = current.outputs.get(source.nodeId)[source.pinId]
          if (value === undefined) break
          const key = source.nodeId + "\0" + source.pinId
          if (seen.has(key)) break
          seen.add(key)
          const srcNode = nodes.get(source.nodeId)
          upstream.push({
            nodeId: source.nodeId,
            nodeLabel: srcNode?.node.name || srcNode?.spec.label || source.nodeId,
            pinId: source.pinId,
            toPinId: port.id,
            toPinLabel: port.label,
            type: port.type,
            value: structuredClone(value),
            preview: previewValue(value),
          })
          break
        }
      }
    }
    return {
      variables: vars,
      upstream,
      recent: recentOutputs.slice(-4).reverse().map((item) => structuredClone(item)),
    }
  }

  async function suspendExecution(pauseInfo, onPhaseChange, activeSignal = signal) {
    if (typeof waitForResume !== "function") {
      throw new Error("流程在「" + pauseInfo.nodeLabel + "」处触发中断，但当前运行环境不支持人工恢复")
    }
    const runPause = async () => {
      activeSignal.throwIfAborted()
      onPhaseChange("paused")
      send({ type: "paused", ...pauseInfo })
      send({
        type: "log",
        nodeId: pauseInfo.nodeId,
        activationId: pauseInfo.activationId,
        level: "info",
        message: (pauseInfo.reason === "question" ? "Agent 提问，等待用户回复 · " : "已中断，等待人工核查 · ") + pauseInfo.title,
      })
      let decision
      for (;;) {
        decision = await waitForResume(pauseInfo, activeSignal)
        activeSignal.throwIfAborted()
        if (!decision?.graph || pauseInfo.reason !== "gate" || single || callId) break
        try {
          prepareGraphUpdate(decision.graph)()
          break
        } catch (error) {
          pauseInfo = { ...pauseInfo, pauseId: crypto.randomUUID(), updateError: error.message }
          send({ type: "paused", ...pauseInfo })
        }
      }
      const action = decision?.action === "reject" ? "reject" : "resume"
      const comment = typeof decision?.comment === "string" ? decision.comment : ""
      stepPausePending = action === "resume" && Boolean(decision?.stepOver)
      send({
        type: "resumed",
        pauseId: pauseInfo.pauseId,
        nodeId: pauseInfo.nodeId,
        activationId: pauseInfo.activationId,
        action,
        comment,
        stepOver: stepPausePending,
      })
      send({
        type: "log",
        nodeId: pauseInfo.nodeId,
        activationId: pauseInfo.activationId,
        level: "info",
        message: (pauseInfo.reason === "question"
          ? (action === "reject" ? "已跳过 Agent 提问" : "已回复 Agent 提问，继续执行")
          : (action === "reject" ? "核查驳回" : stepPausePending ? "单步继续" : "核查通过，恢复执行"))
          + " · " + pauseInfo.nodeLabel + (comment ? "（" + comment + "）" : ""),
      })
      onPhaseChange("running")
      return {
        action,
        comment,
        answer: typeof decision?.answer === "string" ? decision.answer : "",
        answers: Array.isArray(decision?.answers) ? structuredClone(decision.answers) : undefined,
        hasOverride: Boolean(decision && own(decision, "overrideValue")),
        overrideValue: decision?.overrideValue,
      }
    }
    const pending = pauseQueue.then(runPause, runPause)
    pauseQueue = pending.then(() => undefined, () => undefined)
    return pending
  }

  async function read(indexed, id, frame, path, activationId, activeSignal = signal) {
    const { node, spec, ports } = indexed
    const input = ports.in.find((port) => port.id === id && port.type !== "Exec")
    if (!input) throw new Error("缺少数据输入：" + spec.label + "." + id)
    const sources = inputEdges.get(refKey(node.id, id)) ?? []
    if (downstream) {
      for (const source of sources) {
        if (nodes.get(source.nodeId)?.spec.mode === "pure") continue
        let available = false
        for (let current = frame; current; current = current.parent) {
          if (current.outputs.has(source.nodeId)) {
            available = own(current.outputs.get(source.nodeId), source.pinId)
            break
          }
        }
        if (!available) throw new Error((node.name || spec.label) + " › " + input.label
          + " 缺少上游输出：" + source.nodeId + "." + source.pinId)
      }
    }
    if (input.multiple) {
      const values = []
      for (const source of sources) {
        const value = await resolve(source, frame, path, activeSignal)
        checkValue(input, value)
        send({
          type: "edge", kind: "data", from: source, to: { nodeId: node.id, pinId: id },
          dataType: input.type, preview: previewValue(value), activationId, loopPath: frame.loopPath,
        })
        values.push(value)
      }
      return values
    }
    let value
    if (sources.length) {
      value = await resolve(sources[0], frame, path, activeSignal)
      checkValue(input, value)
      send({
        type: "edge", kind: "data", from: sources[0], to: { nodeId: node.id, pinId: id },
        dataType: input.type, preview: previewValue(value), activationId, loopPath: frame.loopPath,
      })
      return value
    }
    value = own(node.config, id) ? node.config[id] : spec.defaults[id]
    if (typeof value === "string") {
      if (input.type === "Number" && value.trim() && Number.isFinite(Number(value))) value = Number(value)
      if (input.type === "Boolean" && (value === "true" || value === "false")) value = value === "true"
    }
    checkValue(input, value)
    return value
  }

  async function resolve(source, frame, path, activeSignal = signal) {
    const indexed = nodes.get(source.nodeId)
    const id = indexed.node.id
    for (let current = frame; current; current = current.parent) {
      if (current.outputs.has(id)) return current.outputs.get(id)[source.pinId]
    }
    if (indexed.spec.mode !== "pure") throw new Error(indexed.spec.label + " 的输出尚不可用")
    if (path.has(id)) throw new Error("检测到数据连线循环")
    if (frame.variablesRevision !== variablesRevision) {
      frame.pure.clear()
      frame.variablesRevision = variablesRevision
    }
    if (!frame.pure.has(id)) {
      const result = await activate(indexed, frame, new Set(path).add(id), new Set(), activeSignal)
      frame.pure.set(id, result.outputs)
    }
    return frame.pure.get(id)[source.pinId]
  }

  async function follow(indexed, exit, frame, active, activationId, activeSignal = signal) {
    if (exit === undefined || exit === null) return
    if (!indexed.ports.out.some((port) => port.id === exit && port.type === "Exec")) {
      throw new Error("未声明的执行出口：" + exit)
    }
    for (const next of outputEdges.get(refKey(indexed.node.id, exit)) ?? []) {
      send({
        type: "edge", kind: "exec", from: { nodeId: indexed.node.id, pinId: exit }, to: next,
        activationId, loopPath: frame.loopPath,
      })
      await execute(nodes.get(next.nodeId), frame, active, activeSignal)
    }
  }

  async function activate(indexed, frame, path, active = new Set(), activeSignal = signal) {
    activeSignal.throwIfAborted()
    const { node, spec } = indexed
    const activationId = crypto.randomUUID()
    const visit = (visits.get(node.id) ?? 0) + 1
    visits.set(node.id, visit)
    const canContinue = !single && !activeSubgraph && frame === root && !dispatchDepth
      && !spec.entry && spec.mode !== "pure" && indexed.ports.out.some((pin) => pin.type === "Exec")
    const capture = options.captureInputs && (supportsSingle(spec) || canContinue) ? {
      nodeId: node.id, typeId: node.typeId, version: node.version, subgraphId: activeSubgraph?.id ?? "",
      connections: connections(indexed), inputs: Object.create(null), variables: Object.create(null),
    } : null
    if (capture && canContinue) {
      capture.continuation = {
        variables: structuredClone(Object.fromEntries(variableValues)),
        outputs: [...historicalOutputs.values()],
      }
    }
    const snapshot = node.id === replay?.nodeId ? replay.snapshot : null
    const readCounts = new Map()
    const started = performance.now()
    let traceSeq = 0
    const state = {
      phase: "running", active: -1, complete: 0, visit,
      steps: spec.steps.map(({ id, label }) => ({ id, label, phase: "idle" })),
    }
    const update = () => send({ type: "node", nodeId: node.id, activationId, loopPath: frame.loopPath,
      state: structuredClone(state) })
    const emitTrace = (rawEntry) => {
      if (!asRecord(rawEntry)) return
      traceSeq++
      if (traceSeq > MAX_TRACE_EVENTS) {
        state.traceTruncated = traceSeq - MAX_TRACE_EVENTS
        return
      }
      const kind = ALLOWED_TRACE_KINDS.has(rawEntry.kind) ? rawEntry.kind : "info"
      const detail = typeof rawEntry.detail === "string" && rawEntry.detail
        ? trimText(rawEntry.detail, MAX_TRACE_TEXT).text
        : ""
      const entry = {
        id: typeof rawEntry.id === "string" && rawEntry.id ? rawEntry.id : (activationId + ":" + traceSeq),
        seq: traceSeq,
        ts: Date.now(),
        elapsedMs: Math.round(performance.now() - started),
        kind,
        title: String(rawEntry.title || kind).slice(0, 160),
        ...(typeof rawEntry.status === "string" && rawEntry.status ? { status: rawEntry.status } : {}),
        ...(Number.isFinite(rawEntry.turn) ? { turn: rawEntry.turn } : {}),
        ...(typeof rawEntry.summary === "string" && rawEntry.summary ? { summary: rawEntry.summary.slice(0, 240) } : {}),
        ...(detail ? { detail } : {}),
        ...(rawEntry.data !== undefined ? { data: sanitizeTraceData(rawEntry.data) } : {}),
      }
      state.traceCount = traceSeq
      send({
        type: "node-trace",
        nodeId: node.id,
        activationId,
        loopPath: frame.loopPath,
        entry,
      })
    }
    const replayFilter = (node.id === replay?.nodeId && Array.isArray(replay?.onlyIndices))
      ? new Set(replay.onlyIndices.map((idx) => Number(idx)).filter((idx) => Number.isInteger(idx) && idx >= 0))
      : null
    const scoped = scopeServicesForNode(services, spec, registry)
    const ctx = {
      signal: activeSignal, services: scoped.services, pluginConfig: scoped.pluginConfig, node, document: doc, runId, activationId, subgraph: activeSubgraph,
      replayFilter, trigger,
      setBatchFailures(failedIndices) {
        if (Array.isArray(failedIndices) && failedIndices.length) {
          state.batchFailures = { failedIndices: [...failedIndices], failedCount: failedIndices.length }
        } else {
          delete state.batchFailures
        }
      },
      portType(side, id) {
        return indexed.ports[side]?.find((port) => port.id === id)?.type
      },
      isTypeEditable(typeId) {
        if (!typeId) return false
        const typeSpec = registry.types.get(typeId)
        if (typeof typeSpec?.editable === "boolean") return typeSpec.editable
        if (typeSpec?.variable?.editor) {
          return ["text", "number", "boolean", "json"].includes(typeSpec.variable.editor)
        }
        return ["Text", "Number", "Boolean", "JSON", "Record", "Record[]", "XML"].includes(typeId)
      },
      hasOutputEdge(exit) {
        return !single && (outputEdges.get(refKey(node.id, exit))?.length ?? 0) > 0
      },
      isOutputConnected(pinId) {
        return (outputEdges.get(refKey(node.id, pinId))?.length ?? 0) > 0
      },
      async input(id) {
        const connected = inputEdges.has(refKey(node.id, id))
        let value
        if (snapshot && connected && reusableReplayPins.has(id)) {
          const index = readCounts.get(id) ?? 0
          const pin = indexed.ports.in.find((port) => port.id === id)
          const reads = snapshot?.inputs?.[id]
          if (!Array.isArray(reads) || index >= reads.length) throw new Error("缺少历史输入：" + pin.label)
          value = structuredClone(reads[index])
          for (const item of pin.multiple ? value : [value]) checkValue(pin, item)
          readCounts.set(id, index + 1)
        } else {
          value = await read(indexed, id, frame, path, activationId, activeSignal)
        }
        if (capture && connected) (capture.inputs[id] ??= []).push(structuredClone(value))
        return value
      },
      getVariable(id) {
        if (!variableValues.has(id)) throw new Error("找不到变量：" + id)
        if (capture && !own(capture.variables, id)) capture.variables[id] = structuredClone(variableValues.get(id))
        return structuredClone(variableValues.get(id))
      },
      setVariable(id, value) {
        activeSignal.throwIfAborted()
        if (spec.mode === "pure") throw new Error("纯计算节点不能写入变量")
        const variable = variables.get(id)
        if (!variable) throw new Error("找不到变量：" + id)
        if (!registry.accepts(variable.type, value)) throw new Error("赋值类型不匹配：" + variable.name)
        variableValues.set(id, structuredClone(value))
        variablesRevision++
      },
      log(message, level = "info") { send({ type: "log", nodeId: node.id, activationId, message, level }) },
      trace(entry) { emitTrace(entry) },
      async step(id, work, describe) {
        activeSignal.throwIfAborted()
        const index = state.steps.findIndex((item) => item.id === id)
        if (index < 0 || state.steps[index].phase !== "idle") throw new Error("执行步骤无效：" + id)
        state.active = index
        const item = state.steps[index]
        item.phase = "running"
        update()
        const report = (detail) => { item.detail = String(detail); update() }
        const result = await work(report)
        activeSignal.throwIfAborted()
        if (describe) report(describe(result))
        item.phase = "completed"
        state.complete++
        update()
        return result
      },
      canPause: typeof waitForResume === "function",
      async pause(request = {}) {
        activeSignal.throwIfAborted()
        if (spec.mode === "pure") throw new Error("纯计算节点不支持中断等待")
        const nodeLabel = node.name || spec.label
        const pauseInfo = {
          pauseId: crypto.randomUUID(),
          runId,
          nodeId: node.id,
          nodeLabel,
          activationId,
          loopPath: frame.loopPath,
          reason: request.reason ?? "gate",
          title: request.title ?? ("人工核查 · " + nodeLabel),
          note: request.note ?? "",
          ...(Array.isArray(request.questions) ? { questions: structuredClone(request.questions) } : {}),
          data: request.data !== undefined ? structuredClone(request.data) : undefined,
          dataType: request.dataType ?? null,
          dataPreview: request.data !== undefined ? previewValue(request.data) : "",
          editable: Boolean(request.editable),
          hasRejectBranch: Boolean(request.hasRejectBranch),
          snapshot: captureSnapshot(indexed, frame),
        }
        const decision = await suspendExecution(pauseInfo, (phase) => {
          state.phase = phase
          const currentStep = state.steps[state.active]
          if (currentStep) {
            currentStep.phase = phase
            if (phase === "paused") {
              currentStep.detail = pauseInfo.reason === "question" ? "等待用户回复 Agent 提问" : "等待人工核查与确认"
            }
          }
          update()
        }, activeSignal)
        let value = request.data
        if (decision.action === "resume" && decision.hasOverride && request.editable && request.dataType) {
          if (!registry.accepts(request.dataType, decision.overrideValue)) {
            throw new Error("核查修订值不符合 " + request.dataType + " 类型")
          }
          value = decision.overrideValue
        }
        return {
          action: decision.action,
          value,
          comment: decision.comment,
          answer: decision.answer,
          answers: decision.answers,
        }
      },
      async loop(exit, index, outputs, loopStateRef = null) {
        if (spec.mode !== "control") throw new Error("循环体只能由流程节点调度")
        const child = scope(frame, frame.loopPath.concat({ nodeId: node.id, index }), loopStateRef ?? frame.loopState)
        child.outputs.set(node.id, outputs)
        try {
          await follow(indexed, exit, child, new Set(active), activationId, activeSignal)
          return true
        } catch (error) {
          if (error instanceof LoopBreak) return false
          throw error
        }
      },
      async tryLoop(exit, index, outputs, loopSignal = activeSignal, loopStateRef = null) {
        if (spec.mode !== "control") throw new Error("循环体只能由流程节点调度")
        const child = scope(frame, frame.loopPath.concat({ nodeId: node.id, index }), loopStateRef ?? frame.loopState)
        child.outputs.set(node.id, outputs)
        try {
          await follow(indexed, exit, child, new Set(active), activationId, loopSignal)
          return { ok: true, broke: false }
        } catch (error) {
          if (error instanceof LoopBreak) return { ok: true, broke: true }
          if (activeSignal.aborted) throw error
          return { ok: false, error }
        }
      },
      setLoopState(value) {
        activeSignal.throwIfAborted()
        if (!frame.loopState) throw new Error("更新循环状态必须位于循环中")
        frame.loopState.hasValue = true
        frame.loopState.value = structuredClone(value)
        variablesRevision++
      },
      getLoopState() {
        return frame.loopState?.hasValue ? structuredClone(frame.loopState.value) : undefined
      },
      getCaughtError() { return typeof frame.caughtError === "string" ? frame.caughtError : "" },
      async dispatch(exit) {
        if (spec.mode !== "control") throw new Error("多分支调度只能由流程节点调用")
        dispatchDepth++
        try {
          await follow(indexed, exit, frame, new Set(active), activationId, activeSignal)
        } finally {
          dispatchDepth--
        }
      },
      async parallel(exits, { failFast = true } = {}) {
        if (spec.mode !== "control") throw new Error("并行分支只能由流程节点调度")
        const list = Array.isArray(exits) ? exits.filter((exit) => outputEdges.has(refKey(node.id, exit))) : []
        if (!list.length) return { ok: true, errors: [] }
        const { controller, cleanup } = createLinkedAbort(activeSignal)
        const branchErrors = []
        dispatchDepth++
        try {
          await Promise.all(list.map(async (exit, branchIndex) => {
            const child = scope(frame, frame.loopPath.concat({ nodeId: node.id, index: branchIndex }))
            try {
              await follow(indexed, exit, child, new Set(active), activationId, controller.signal)
              for (const [prodId, prodOut] of child.outputs.entries()) {
                if (prodId !== node.id) frame.outputs.set(prodId, prodOut)
              }
            } catch (error) {
              if (error instanceof LoopBreak) return
              if (activeSignal.aborted) throw error
              const abortedBySibling = failFast && controller.signal.aborted && branchErrors.length > 0
              if (!abortedBySibling) {
                branchErrors.push({ exit, branchIndex, message: error?.message || String(error) })
                if (failFast && !controller.signal.aborted) controller.abort(error)
              }
            }
          }))
          activeSignal.throwIfAborted()
          branchErrors.sort((a, b) => a.branchIndex - b.branchIndex)
          return { ok: branchErrors.length === 0, errors: branchErrors }
        } finally {
          dispatchDepth--
          cleanup()
        }
      },
      async tryBranch(exit, attempt, outputs = {}) {
        if (spec.mode !== "control") throw new Error("重试分支只能由流程节点调度")
        const child = scope(frame, frame.loopPath.concat({ nodeId: node.id, index: attempt }))
        child.outputs.set(node.id, outputs)
        try {
          await follow(indexed, exit, child, new Set(active), activationId, activeSignal)
          return { ok: true }
        } catch (error) {
          if (activeSignal.aborted || error instanceof LoopBreak) throw error
          return { ok: false, error }
        }
      },
      break() {
        if (!frame.loopPath.length) throw new Error("Break 必须位于循环中")
        throw new LoopBreak()
      },
      workflowInputs() { return structuredClone(workflowInputs) },
      setWorkflowOutputs(values) {
        if (asRecord(values)) Object.assign(capturedWorkflowOutputs, values)
      },
      subgraphInputs() {
        return structuredClone(subgraphInputs)
      },
      setSubgraphOutputs(values) {
        if (subgraphOutputsTarget && asRecord(values)) Object.assign(subgraphOutputsTarget, values)
      },
      listBlueprints(opts = {}) {
        return listAvailableBlueprints({ doc, blueprintLoader, ...opts })
      },
      runChildBlueprint(request, opts = {}) {
        return executeChildBlueprint({
          runBlueprint, doc, subgraphs, registry, services, activeSignal, waitForResume, pinnedOutputs,
          depth, runId, parentNodeId: node.id, parentActivationId: activationId,
          parentScopeId: activeSubgraph?.id ?? "", parentCallId: callId, send, blueprintLoader,
          mode: opts.mode, baseDir: opts.baseDir, request, onChildEvent: opts.onChildEvent,
        })
      },
      async runSubgraph(subgraphId, inputValues = {}) {
        if (single) throw new Error("单节点运行不能调用子蓝图")
        const sg = subgraphs.get(subgraphId)
        if (!sg) throw new Error("找不到子蓝图：" + subgraphId)
        const captured = {}
        await runBlueprint({
          formatVersion: 1, name: sg.name, variables: sg.variables ?? [], subgraphs: doc.subgraphs ?? [],
          nodes: sg.nodes, edges: sg.edges,
        }, {
          runId, registry, services, signal: activeSignal, waitForResume, pinnedOutputs, depth: depth + 1,
          callId, blueprintLoader, prepareParentUpdate: prepareGraphUpdate, captureInputs: options.captureInputs,
          activeSubgraph: sg, subgraphInputs: inputValues, subgraphOutputsTarget: captured,
          onEvent: (inner) => {
            if (["node", "node-trace", "edge", "log", "paused", "resumed", "child-run-start", "child-run-end"].includes(inner.type)) {
              send(inner.callId && inner.callId !== callId ? inner : { ...inner, subgraphId: inner.subgraphId ?? subgraphId })
            }
          },
        })
        return captured
      },
    }
    update()
    try {
      const pinned = resolvePinnedOutput(indexed)
      let result
      if (pinned) {
        const defaultNext = indexed.ports.out.some((port) => port.id === "done" && port.type === "Exec")
          ? "done"
          : (indexed.ports.out.find((port) => port.type === "Exec")?.id ?? null)
        result = {
          outputs: structuredClone(pinned.outputs),
          next: pinned.next !== undefined ? pinned.next : defaultNext,
        }
        for (const stepItem of state.steps) {
          stepItem.phase = "completed"
          stepItem.detail = "命中锁定缓存（跳过执行）"
        }
        state.complete = state.steps.length
        state.pinnedHit = true
        ctx.log("命中锁定缓存 · " + (node.name || spec.label) + "（跳过执行）")
        emitTrace({
          kind: "info",
          status: "completed",
          title: "命中锁定缓存 (Pin)",
          summary: "跳过真实执行，直接复用已锁定输出",
          data: result.outputs,
        })
      } else {
        result = await spec.run(ctx)
      }
      activeSignal.throwIfAborted()
      const outputs = result?.outputs ?? {}
      if (!asRecord(outputs)) throw new Error(spec.label + " 输出无效")
      const previews = {}
      const outputDetails = {}
      const previewImages = new Set()
      let outputPreview = sanitizeOutputPreview(result?.preview)
      for (const [id, value] of Object.entries(outputs)) {
        const definition = indexed.ports.out.find((port) => port.id === id && port.type !== "Exec")
        if (!definition) throw new Error("未声明的数据输出：" + id)
        checkValue(definition, value)
        previews[id] = previewValue(value, registry.types.get(definition.type))
        const detail = formatOutputDetail(value)
        if (detail) outputDetails[id] = detail
        if (!outputPreview && asRecord(value) && value.kind === "preview") {
          outputPreview = sanitizeOutputPreview({ ...value, kind: value.format || value.previewKind })
        }
        for (const item of Array.isArray(value) ? value.slice(0, 3) : [value]) {
          if (previewImages.size >= 3) break
          if (item?.kind === "image" && typeof item.path === "string" && item.path) previewImages.add(item.path)
        }
      }
      if (Object.keys(previews).length) state.outputs = previews
      if (Object.keys(outputDetails).length) state.outputDetails = outputDetails
      if (previewImages.size) state.outputImages = [...previewImages]
      if (outputPreview) state.outputPreview = outputPreview
      if (capture) {
        capture.outputValues = structuredClone(outputs)
        capture.outputNext = result?.next ?? null
      }
      state.phase = "completed"
      return { outputs, next: result?.next, activationId }
    } catch (error) {
      state.phase = error instanceof LoopBreak ? "completed" : activeSignal.aborted ? "stopped" : "failed"
      const step = state.steps[state.active]
      if (step && (step.phase === "running" || step.phase === "paused")) {
        step.phase = state.phase
        step.detail = activeSignal.aborted ? "执行已停止" : error.message
      }
      if (state.phase === "failed") {
        state.error = error.message
        failures.push({ nodeId: node.id, activationId, message: error.message })
      }
      if (error && typeof error === "object" && !error.activationId) error.activationId = activationId
      throw error
    } finally {
      if (capture) state.replaySnapshot = capture
      state.elapsed = performance.now() - started
      update()
    }
  }

  async function execute(indexed, frame, active, activeSignal = signal) {
    activeSignal.throwIfAborted()
    const id = indexed.node.id
    if (active.has(id) || ++steps > 10000) throw new Error("检测到执行线循环或超过本次执行步数上限")
    const current = new Set(active).add(id)

    if (!indexed.spec.entry && (indexed.node.breakpoint === true || stepPausePending)) {
      const isBreakpoint = indexed.node.breakpoint === true
      stepPausePending = false
      const preActivationId = crypto.randomUUID()
      const nodeLabel = indexed.node.name || indexed.spec.label
      const preState = {
        phase: "paused",
        active: -1,
        complete: 0,
        visit: (visits.get(id) ?? 0) + 1,
        steps: indexed.spec.steps.map(({ id: stepId, label }) => ({ id: stepId, label, phase: "idle" })),
      }
      try {
        await suspendExecution({
          pauseId: crypto.randomUUID(),
          runId,
          nodeId: id,
          nodeLabel,
          activationId: preActivationId,
          loopPath: frame.loopPath,
          reason: isBreakpoint ? "breakpoint" : "step",
          title: (isBreakpoint ? "节点断点 · " : "单步中断 · ") + nodeLabel,
          note: "执行即将进入「" + nodeLabel + "」，请核查上游产出与当前变量，确认无误后恢复执行。",
          data: undefined,
          dataType: null,
          dataPreview: "",
          editable: false,
          hasRejectBranch: false,
          snapshot: captureSnapshot(indexed, frame),
        }, (phase) => {
          preState.phase = phase
          send({ type: "node", nodeId: id, activationId: preActivationId, loopPath: frame.loopPath, state: structuredClone(preState) })
        }, activeSignal)
      } catch (error) {
        preState.phase = activeSignal.aborted ? "stopped" : "failed"
        send({ type: "node", nodeId: id, activationId: preActivationId, loopPath: frame.loopPath, state: structuredClone(preState) })
        throw error
      }
    }

    let result
    let caughtMessage = null
    try {
      result = await activate(indexed, frame, new Set(), current, activeSignal)
    } catch (error) {
      if (activeSignal.aborted || error instanceof LoopBreak || !outputEdges.has(refKey(id, "failed"))) throw error
      send({ type: "log", nodeId: id, level: "error", message: error.message + "。转入失败分支" })
      caughtMessage = typeof error?.message === "string" ? error.message : String(error ?? "")
      const outputs = indexed.ports.out.some((port) => port.id === "error" && port.type === "Text")
        ? { error: error.message }
        : {}
      result = { outputs, next: "failed", activationId: error.activationId }
    }
    frame.outputs.set(id, result.outputs)
    if (options.captureInputs && !activeSubgraph && frame === root && !single) {
      historicalOutputs.delete(id)
      if (Object.keys(result.outputs).length) {
        const record = { nodeId: id, typeId: indexed.node.typeId, version: indexed.node.version,
          values: structuredClone(result.outputs) }
        // Workers transfer each output once. Activations share it until the run ends.
        rememberOutput(record)
      }
    }
    recordRecentOutput(indexed, result.outputs)
    frame.pure.clear()
    if (result.next === "failed") frame.caughtError = typeof result.outputs?.error === "string" ? result.outputs.error : (caughtMessage ?? "")
    await follow(indexed, result.next, frame, current, result.activationId, activeSignal)
  }

  // Before starting side effects, check the straight-line prefix. A branch's
  // inputs are checked when the engine actually takes that branch.
  function checkReplayPrefix(target) {
    const available = new Set(root.outputs.keys())
    const visited = new Set()
    let current = target
    while (current && !visited.has(current.node.id)) {
      visited.add(current.node.id)
      if (current !== target) {
        const pending = [current]
        const checked = new Set()
        while (pending.length) {
          const consumer = pending.pop()
          if (checked.has(consumer.node.id)) continue
          checked.add(consumer.node.id)
          for (const pin of consumer.ports.in.filter((port) => port.type !== "Exec")) {
            for (const source of inputEdges.get(refKey(consumer.node.id, pin.id)) ?? []) {
              const producer = nodes.get(source.nodeId)
              if (producer.spec.mode === "pure") pending.push(producer)
              else if (!available.has(source.nodeId) && !resolvePinnedOutput(producer)) {
                throw new Error((consumer.node.name || consumer.spec.label) + " › " + pin.label
                  + " 缺少上游输出：" + source.nodeId + "." + source.pinId)
              }
            }
          }
        }
      }
      available.add(current.node.id)
      const exits = current.ports.out.filter((port) => port.type === "Exec")
      if (current.spec.mode === "control" || exits.length !== 1) return
      const next = outputEdges.get(refKey(current.node.id, exits[0].id)) ?? []
      current = next.length === 1 ? nodes.get(next[0].nodeId) : null
    }
  }

  function validateDynamicSources(consumer, pinId, sources, availableIds) {
    const label = consumer.ports.in.find((port) => port.id === pinId)?.label ?? pinId
    const pending = []
    const checked = new Set()
    for (const entry of sources) {
      const sourceNodeId = Array.isArray(entry) ? entry[0] : entry?.nodeId
      const sourcePinId = Array.isArray(entry) ? entry[1] : entry?.pinId
      const producer = nodes.get(sourceNodeId)
      if (!producer) throw new Error((consumer.node.name || consumer.spec.label) + " › " + label + " 缺少上游节点：" + sourceNodeId)
      if (producer.spec.mode === "pure") pending.push(producer)
      else if (!availableIds.has(sourceNodeId)) {
        throw new Error((consumer.node.name || consumer.spec.label) + " › " + label
          + " 缺少上游输出：" + sourceNodeId + "." + sourcePinId)
      }
    }
    while (pending.length) {
      const pureNode = pending.pop()
      if (checked.has(pureNode.node.id)) continue
      checked.add(pureNode.node.id)
      for (const pin of pureNode.ports.in.filter((port) => port.type !== "Exec")) {
        for (const source of inputEdges.get(refKey(pureNode.node.id, pin.id)) ?? []) {
          const producer = nodes.get(source.nodeId)
          if (producer.spec.mode === "pure") pending.push(producer)
          else if (!availableIds.has(source.nodeId)) {
            throw new Error((consumer.node.name || consumer.spec.label) + " › " + label
              + " 缺少上游输出：" + source.nodeId + "." + source.pinId)
          }
        }
      }
    }
  }

  if (replay) {
    const target = nodes.get(replay.nodeId)
    const snapshot = replay.snapshot
    if (downstream) {
      if (!target || activeSubgraph || replay.subgraphId || !snapshot?.continuation || target.spec.entry
          || target.spec.mode === "pure" || !target.ports.out.some((pin) => pin.type === "Exec")) {
        throw new Error("请选择主蓝图执行节点在循环或调用之外的历史执行")
      }
    } else if (!target || !supportsSingle(target.spec)) throw new Error("该节点不支持单独运行")
    if (snapshot && (snapshot.nodeId !== replay.nodeId || snapshot.typeId !== target.node.typeId
        || snapshot.version !== target.node.version || snapshot.subgraphId !== (activeSubgraph?.id ?? ""))) {
      throw new Error("历史执行与当前节点不匹配")
    }
    if (!activeSubgraph) {
      for (const indexedNode of nodes.values()) {
        if (indexedNode.node.id === target.node.id) continue
        const pinned = resolvePinnedOutput(indexedNode)
        if (pinned) root.outputs.set(indexedNode.node.id, structuredClone(pinned.outputs))
      }
      for (const record of snapshot?.continuation?.outputs ?? []) {
        const producer = nodes.get(record.nodeId)
        if (!producer || producer.node.typeId !== record.typeId || producer.node.version !== record.version) continue
        if (!root.outputs.has(record.nodeId)) root.outputs.set(record.nodeId, structuredClone(record.values))
        if (downstream) rememberOutput(record)
      }
    }
    const availableIds = new Set(root.outputs.keys())
    const current = connections(target)
    for (const id of new Set([...Object.keys(current), ...Object.keys(snapshot?.connections ?? {})])) {
      const sources = current[id] ?? []
      const old = snapshot?.connections?.[id] ?? []
      const unchanged = JSON.stringify(sources) === JSON.stringify(old)
      const label = target.ports.in.find((port) => port.id === id)?.label ?? id
      if (unchanged) {
        if (sources.length && Array.isArray(snapshot?.inputs?.[id])) {
          reusableReplayPins.add(id)
        } else if (sources.length && !snapshot) {
          validateDynamicSources(target, id, sources, availableIds)
        }
        continue
      }
      if (!snapshot) {
        if (sources.length) validateDynamicSources(target, id, sources, availableIds)
        continue
      }
      if (!downstream && old.length > 0 && sources.length === 0) {
        throw new Error("输入连线已变更：" + label)
      }
      if (sources.length > 0) {
        validateDynamicSources(target, id, sources, availableIds)
      }
    }
    const savedVariables = downstream ? snapshot.continuation.variables : snapshot?.variables
    for (const [id, value] of Object.entries(savedVariables ?? {})) {
      const variable = variables.get(id)
      if (!variable || !registry.accepts(variable.type, value)) throw new Error("历史变量已失效：" + id)
      variableValues.set(id, structuredClone(value))
    }
    if (downstream) {
      checkReplayPrefix(target)
      await execute(target, root, new Set())
    } else {
      await activate(target, root, new Set())
    }
  } else {
    await execute(entryNode, root, new Set())
  }
  return { runId, failures, outputs: capturedWorkflowOutputs }
}

module.exports = { runBlueprint }
