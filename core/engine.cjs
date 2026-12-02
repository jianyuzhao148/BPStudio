"use strict"
const { compileDocument, refKey } = require("./document.cjs")
const { asRecord, own, previewValue } = require("../sdk/node.cjs")

class LoopBreak extends Error {}

function scope(parent = null, loopPath = parent?.loopPath ?? []) {
  return { parent, loopPath, outputs: new Map(), pure: new Map() }
}

async function runBlueprint(raw, options) {
  const { registry, services, signal = new AbortController().signal, onEvent = () => {} } = options
  const runId = options.runId ?? crypto.randomUUID()
  let sequence = 0
  let steps = 0
  const send = (event) => onEvent({ runId, sequence: ++sequence, ...event })
  const { doc, variables, nodes, inputEdges, outputEdges, starts } = compileDocument(raw, registry)
  if (starts.length !== 1) throw new Error("运行需要一个「开始」节点")
  const root = scope()
  const visits = new Map()
  const failures = []
  const variableValues = new Map([...variables].map(([id, variable]) => [id, structuredClone(variable.defaultValue)]))
  let variablesRevision = 0

  function checkValue(definition, value) {
    if (value === undefined) return
    if (!registry.accepts(definition.type, value)) {
      throw new Error(definition.label + " 需要 " + definition.type + " 类型")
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
      signal, services, node, document: doc, runId, activationId,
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
      break() {
        if (!frame.loopPath.length) throw new Error("Break 必须位于循环中")
        throw new LoopBreak()
      },
    }
    update()
    try {
      const result = await spec.run(ctx)
      signal.throwIfAborted()
      const outputs = result?.outputs ?? {}
      if (!asRecord(outputs)) throw new Error(spec.label + " 输出无效")
      const previews = {}
      for (const [id, value] of Object.entries(outputs)) {
        const definition = indexed.ports.out.find((port) => port.id === id && port.type !== "Exec")
        if (!definition) throw new Error("未声明的数据输出：" + id)
        checkValue(definition, value)
        previews[id] = previewValue(value)
      }
      if (Object.keys(previews).length) state.outputs = previews
      state.phase = "completed"
      return { outputs, next: result?.next, activationId }
    } catch (error) {
      state.phase = error instanceof LoopBreak ? "completed" : signal.aborted ? "stopped" : "failed"
      const step = state.steps[state.active]
      if (step?.phase === "running") {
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
    frame.pure.clear()
    await follow(indexed, result.next, frame, current, result.activationId)
  }

  await execute(starts[0], root, new Set())
  return { runId, failures }
}

module.exports = { runBlueprint }
