"use strict"
const { compileDocument, refKey } = require("./document.cjs")
const { asRecord, own, previewValue } = require("../sdk/node.cjs")
const { sanitizeOutputPreview } = require("../sdk/plugin.cjs")

class LoopBreak extends Error {}

function scope(parent = null, loopPath = parent?.loopPath ?? []) {
  return { parent, loopPath, outputs: new Map(), pure: new Map() }
}

async function runBlueprint(raw, options) {
  const {
    registry,
    services,
    signal = new AbortController().signal,
    onEvent = () => {},
    waitForResume,
    depth = 0,
    activeSubgraph = null,
    subgraphInputs = {},
    subgraphOutputsTarget = null,
  } = options
  if (depth > 16) throw new Error("子蓝图嵌套层级超过上限 (16)")
  const runId = options.runId ?? crypto.randomUUID()
  let sequence = 0
  let steps = 0
  let stepPausePending = false
  const send = (event) => onEvent({ runId, sequence: ++sequence, ...event })
  const { doc, variables, subgraphs, nodes, inputEdges, outputEdges, starts } = compileDocument(raw, registry, { activeSubgraph })
  if (starts.length !== 1) throw new Error(activeSubgraph ? "子蓝图需要一个「子蓝图输入」入口节点" : "运行需要一个「开始」节点")
  const root = scope()
  const visits = new Map()
  const failures = []
  const recentOutputs = []
  const variableValues = new Map([...variables].map(([id, variable]) => [id, structuredClone(variable.defaultValue)]))
  let variablesRevision = 0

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

  async function suspendExecution(pauseInfo, onPhaseChange) {
    if (typeof waitForResume !== "function") {
      throw new Error("流程在「" + pauseInfo.nodeLabel + "」处触发中断，但当前运行环境不支持人工恢复")
    }
    onPhaseChange("paused")
    send({ type: "paused", ...pauseInfo })
    send({
      type: "log",
      nodeId: pauseInfo.nodeId,
      activationId: pauseInfo.activationId,
      level: "info",
      message: "已中断，等待人工核查 · " + pauseInfo.title,
    })
    const decision = await waitForResume(pauseInfo, signal)
    signal.throwIfAborted()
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
      message: (action === "reject" ? "核查驳回" : stepPausePending ? "单步继续" : "核查通过，恢复执行")
        + " · " + pauseInfo.nodeLabel + (comment ? "（" + comment + "）" : ""),
    })
    onPhaseChange("running")
    return {
      action,
      comment,
      hasOverride: Boolean(decision && own(decision, "overrideValue")),
      overrideValue: decision?.overrideValue,
    }
  }

  async function read(indexed, id, frame, path, activationId) {
    const { node, spec, ports } = indexed
    const input = ports.in.find((port) => port.id === id && port.type !== "Exec")
    if (!input) throw new Error("缺少数据输入：" + spec.label + "." + id)
    const sources = inputEdges.get(refKey(node.id, id)) ?? []
    if (input.multiple) {
      const values = []
      for (const source of sources) {
        const value = await resolve(source, frame, path)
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
      value = await resolve(sources[0], frame, path)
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

  async function resolve(source, frame, path) {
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
      const result = await activate(indexed, frame, new Set(path).add(id))
      frame.pure.set(id, result.outputs)
    }
    return frame.pure.get(id)[source.pinId]
  }

  async function follow(indexed, exit, frame, active, activationId) {
    if (exit === undefined || exit === null) return
    if (!indexed.ports.out.some((port) => port.id === exit && port.type === "Exec")) {
      throw new Error("未声明的执行出口：" + exit)
    }
    for (const next of outputEdges.get(refKey(indexed.node.id, exit)) ?? []) {
      send({
        type: "edge", kind: "exec", from: { nodeId: indexed.node.id, pinId: exit }, to: next,
        activationId, loopPath: frame.loopPath,
      })
      await execute(nodes.get(next.nodeId), frame, active)
    }
  }

  async function activate(indexed, frame, path, active = new Set()) {
    signal.throwIfAborted()
    const { node, spec } = indexed
    const activationId = crypto.randomUUID()
    const visit = (visits.get(node.id) ?? 0) + 1
    visits.set(node.id, visit)
    const started = performance.now()
    const state = {
      phase: "running", active: -1, complete: 0, visit,
      steps: spec.steps.map(({ id, label }) => ({ id, label, phase: "idle" })),
    }
    const update = () => send({ type: "node", nodeId: node.id, activationId, loopPath: frame.loopPath,
      state: structuredClone(state) })
    const ctx = {
      signal, services, node, document: doc, runId, activationId, subgraph: activeSubgraph,
      portType(side, id) {
        return indexed.ports[side]?.find((port) => port.id === id)?.type
      },
      hasOutputEdge(exit) {
        return (outputEdges.get(refKey(node.id, exit))?.length ?? 0) > 0
      },
      async input(id) { return read(indexed, id, frame, path, activationId) },
      getVariable(id) {
        if (!variableValues.has(id)) throw new Error("找不到变量：" + id)
        return structuredClone(variableValues.get(id))
      },
      setVariable(id, value) {
        signal.throwIfAborted()
        if (spec.mode === "pure") throw new Error("纯计算节点不能写入变量")
        const variable = variables.get(id)
        if (!variable) throw new Error("找不到变量：" + id)
        if (!registry.accepts(variable.type, value)) throw new Error("赋值类型不匹配：" + variable.name)
        variableValues.set(id, structuredClone(value))
        variablesRevision++
      },
      log(message, level = "info") { send({ type: "log", nodeId: node.id, activationId, message, level }) },
      async step(id, work, describe) {
        signal.throwIfAborted()
        const index = state.steps.findIndex((item) => item.id === id)
        if (index < 0 || state.steps[index].phase !== "idle") throw new Error("执行步骤无效：" + id)
        state.active = index
        const item = state.steps[index]
        item.phase = "running"
        update()
        const report = (detail) => { item.detail = String(detail); update() }
        const result = await work(report)
        signal.throwIfAborted()
        if (describe) report(describe(result))
        item.phase = "completed"
        state.complete++
        update()
        return result
      },
      async pause(request = {}) {
        signal.throwIfAborted()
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
            if (phase === "paused") currentStep.detail = "等待人工核查与确认"
          }
          update()
        })
        let value = request.data
        if (decision.action === "resume" && decision.hasOverride && request.editable && request.dataType) {
          if (!registry.accepts(request.dataType, decision.overrideValue)) {
            throw new Error("核查修订值不符合 " + request.dataType + " 类型")
          }
          value = decision.overrideValue
        }
        return { action: decision.action, value, comment: decision.comment }
      },
      async loop(exit, index, outputs) {
        if (spec.mode !== "control") throw new Error("循环体只能由流程节点调度")
        const child = scope(frame, frame.loopPath.concat({ nodeId: node.id, index }))
        child.outputs.set(node.id, outputs)
        try {
          await follow(indexed, exit, child, active, activationId)
          return true
        } catch (error) {
          if (error instanceof LoopBreak) return false
          throw error
        }
      },
      async dispatch(exit) {
        if (spec.mode !== "control") throw new Error("多分支调度只能由流程节点调用")
        await follow(indexed, exit, frame, active, activationId)
      },
      async tryBranch(exit, attempt, outputs = {}) {
        if (spec.mode !== "control") throw new Error("重试分支只能由流程节点调度")
        const child = scope(frame, frame.loopPath.concat({ nodeId: node.id, index: attempt }))
        child.outputs.set(node.id, outputs)
        try {
          await follow(indexed, exit, child, active, activationId)
          return { ok: true }
        } catch (error) {
          if (signal.aborted || error instanceof LoopBreak) throw error
          return { ok: false, error }
        }
      },
      break() {
        if (!frame.loopPath.length) throw new Error("Break 必须位于循环中")
        throw new LoopBreak()
      },
      subgraphInputs() {
        return structuredClone(subgraphInputs)
      },
      setSubgraphOutputs(values) {
        if (subgraphOutputsTarget && asRecord(values)) Object.assign(subgraphOutputsTarget, values)
      },
      async runSubgraph(subgraphId, inputValues = {}) {
        const sg = subgraphs.get(subgraphId)
        if (!sg) throw new Error("找不到子蓝图：" + subgraphId)
        const captured = {}
        await runBlueprint({
          formatVersion: 1,
          name: sg.name,
          variables: sg.variables ?? [],
          subgraphs: doc.subgraphs ?? [],
          nodes: sg.nodes,
          edges: sg.edges,
        }, {
          runId,
          registry,
          services,
          signal,
          waitForResume,
          depth: depth + 1,
          activeSubgraph: sg,
          subgraphInputs: inputValues,
          subgraphOutputsTarget: captured,
          onEvent: (inner) => {
            if (inner.type === "node" || inner.type === "edge" || inner.type === "log" || inner.type === "paused" || inner.type === "resumed") {
              send({ ...inner, subgraphId: inner.subgraphId ?? subgraphId })
            }
          },
        })
        return captured
      },
    }
    update()
    try {
      const result = await spec.run(ctx)
      signal.throwIfAborted()
      const outputs = result?.outputs ?? {}
      if (!asRecord(outputs)) throw new Error(spec.label + " 输出无效")
      const previews = {}
      const previewImages = new Set()
      let outputPreview = sanitizeOutputPreview(result?.preview)
      for (const [id, value] of Object.entries(outputs)) {
        const definition = indexed.ports.out.find((port) => port.id === id && port.type !== "Exec")
        if (!definition) throw new Error("未声明的数据输出：" + id)
        checkValue(definition, value)
        previews[id] = previewValue(value)
        if (!outputPreview && asRecord(value) && value.kind === "preview") {
          outputPreview = sanitizeOutputPreview({ ...value, kind: value.format || value.previewKind })
        }
        for (const item of Array.isArray(value) ? value.slice(0, 3) : [value]) {
          if (previewImages.size >= 3) break
          if (item?.kind === "image" && typeof item.path === "string" && item.path) previewImages.add(item.path)
        }
      }
      if (Object.keys(previews).length) state.outputs = previews
      if (previewImages.size) state.outputImages = [...previewImages]
      if (outputPreview) state.outputPreview = outputPreview
      state.phase = "completed"
      return { outputs, next: result?.next, activationId }
    } catch (error) {
      state.phase = error instanceof LoopBreak ? "completed" : signal.aborted ? "stopped" : "failed"
      const step = state.steps[state.active]
      if (step && (step.phase === "running" || step.phase === "paused")) {
        step.phase = state.phase
        step.detail = signal.aborted ? "执行已停止" : error.message
      }
      if (state.phase === "failed") {
        state.error = error.message
        failures.push({ nodeId: node.id, activationId, message: error.message })
      }
      if (error && typeof error === "object" && !error.activationId) error.activationId = activationId
      throw error
    } finally {
      state.elapsed = performance.now() - started
      update()
    }
  }

  async function execute(indexed, frame, active) {
    signal.throwIfAborted()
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
        })
      } catch (error) {
        preState.phase = signal.aborted ? "stopped" : "failed"
        send({ type: "node", nodeId: id, activationId: preActivationId, loopPath: frame.loopPath, state: structuredClone(preState) })
        throw error
      }
    }

    let result
    try {
      result = await activate(indexed, frame, new Set(), current)
    } catch (error) {
      if (signal.aborted || error instanceof LoopBreak || !outputEdges.has(refKey(id, "failed"))) throw error
      send({ type: "log", nodeId: id, level: "error", message: error.message + "。转入失败分支" })
      const outputs = indexed.ports.out.some((port) => port.id === "error" && port.type === "Text")
        ? { error: error.message }
        : {}
      result = { outputs, next: "failed", activationId: error.activationId }
    }
    frame.outputs.set(id, result.outputs)
    recordRecentOutput(indexed, result.outputs)
    frame.pure.clear()
    await follow(indexed, result.next, frame, current, result.activationId)
  }

  await execute(starts[0], root, new Set())
  return { runId, failures }
}

module.exports = { runBlueprint }
