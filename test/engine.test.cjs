"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const path = require("node:path")
const { createRegistry } = require("../host/bootstrap.cjs")
const { runBlueprint } = require("../core/engine.cjs")
const { compileDocument } = require("../core/document.cjs")
const { inspectWorkflow } = require("../plugins/comfy.cjs")
const { createServices } = require("../host/services.cjs")
const sample = require("./fixtures/screenshot.blueprint.json")
const workflow = require("./fixtures/comfy-image.json")
const variablesExample = require("./fixtures/variables.blueprint.json")

const node = (id, typeId, config = {}, extra = {}) => ({ id, typeId, config, x: 0, y: 0, version: 1, ...extra })
const edge = (a, out, b, input) => ({ from: { nodeId: a, pinId: out }, to: { nodeId: b, pinId: input } })
const graph = (nodes, edges) => ({ formatVersion: 1, name: "test", nodes: [node("start", "flow.start"), ...nodes], edges })

test("a separate provider receives ordered image inputs and produces node and edge flow trace events", async () => {
  let request
  let report
  const events = []
  const services = createServices({ demo: true, codex: { async run(input) { request = input; return "finished" } } })
  services.writeText = async (_path, text) => { report = text }
  await runBlueprint(sample, { registry: createRegistry(), services, onEvent: (event) => events.push(event) })
  assert.deepEqual(request.images.map(({ path }) => path), ["design.png", "runtime.png"])
  assert.equal(report, "finished")
  const agent = events.filter((event) => event.nodeId === "agent" && event.type === "node")
  assert.equal(agent.at(-1).state.complete, 4)
  assert.equal(agent.at(-1).state.outputs.response, "finished")
  assert.equal(new Set(agent.map((event) => event.activationId)).size, 1)
  const edgeEvents = events.filter((event) => event.type === "edge")
  assert.ok(edgeEvents.some((event) => event.kind === "exec" && event.from.nodeId === "start" && event.to.nodeId === "agent"))
  assert.ok(edgeEvents.some((event) => event.kind === "data" && event.from.nodeId === "list" && event.to.nodeId === "agent" && event.preview === "2 张图片"))
  assert.ok(edgeEvents.some((event) => event.kind === "data" && event.from.nodeId === "agent" && event.to.nodeId === "write" && event.preview === "finished"))
  assert.ok(events.every((event, index) => event.sequence === index + 1))
})

test("an extra plugin runs inside ForEach without an engine change", async () => {
  const executed = []
  const plugin = {
    group: "外部插件", nodes: [{
      id: "test.capture", label: "记录行", mode: "action",
      inputs: [{ id: "in", type: "Exec", label: "执行" }, { id: "record", type: "Record", label: "数据行" }],
      outputs: [{ id: "done", type: "Exec", label: "完成" }],
      async run(ctx) { executed.push((await ctx.input("record")).库存); return { next: "done" } },
    }],
  }
  const job = graph([
    node("excel", "excel.read"), node("loop", "flow.foreach-records"), node("capture", "test.capture"), node("break", "flow.break"),
  ], [edge("start", "done", "excel", "in"), edge("excel", "done", "loop", "in"), edge("excel", "rows", "loop", "items"),
    edge("loop", "each", "capture", "in"), edge("loop", "item", "capture", "record"), edge("capture", "done", "break", "in")])
  const services = createServices({ demo: true })
  services.readExcel = async () => [{ 库存: 11 }, { 库存: 9 }]
  await runBlueprint(job, { registry: createRegistry([plugin]), services })
  assert.deepEqual(executed, [11])
})

test("generic ForEach and MakeList infer concrete types and reject conflicting connections", async () => {
  const captured = []
  const plugin = {
    group: "测试", nodes: [
      {
        id: "test.const", label: "常量文本", mode: "pure", outputs: [{ id: "value", label: "值", type: "Text" }],
        defaults: { value: "" }, run: async (ctx) => ({ outputs: { value: ctx.node.config.value } }),
      },
      {
        id: "test.sink", label: "收集文本", mode: "action",
        inputs: [{ id: "in", label: "执行", type: "Exec" }, { id: "text", label: "文本", type: "Text" }, { id: "index", label: "索引", type: "Number" }],
        outputs: [{ id: "done", label: "完成", type: "Exec" }],
        async run(ctx) { captured.push([await ctx.input("index"), await ctx.input("text")]); return { next: "done" } },
      },
    ],
  }
  const registry = createRegistry([plugin])
  const job = graph([
    node("t1", "test.const", { value: "alpha" }),
    node("t2", "test.const", { value: "beta" }),
    node("list", "data.list", {}, { version: 2 }),
    node("loop", "flow.foreach"),
    node("sink", "test.sink"),
  ], [
    edge("t1", "value", "list", "images"),
    edge("t2", "value", "list", "images"),
    edge("start", "done", "loop", "in"),
    edge("list", "items", "loop", "items"),
    edge("loop", "each", "sink", "in"),
    edge("loop", "item", "sink", "text"),
    edge("loop", "index", "sink", "index"),
  ])
  const compiled = compileDocument(job, registry)
  assert.equal(compiled.bindings.get("list"), "Text")
  assert.equal(compiled.bindings.get("loop"), "Text")
  await runBlueprint(job, { registry, services: createServices({ demo: true }) })
  assert.deepEqual(captured, [[0, "alpha"], [1, "beta"]])

  const conflicting = structuredClone(job)
  conflicting.nodes.push(node("num", "data.add", { a: 1, b: 2 }))
  conflicting.edges.push(edge("num", "value", "list", "images"))
  assert.throws(() => compileDocument(conflicting, registry), /不兼容/)
})

test("failed branch receives error message via declared error output pin", async () => {
  let written = ""
  const services = createServices({
    demo: false,
    codex: { async run() { throw new Error("上游模型超时") } },
  })
  services.writeText = async (_path, text) => { written = text }
  const job = graph([
    node("agent", "ai.agent", { agentId: "agent-codex", prompt: "hello" }),
    node("write", "file.write", { filename: "error.log" }),
  ], [
    edge("start", "done", "agent", "in"),
    edge("agent", "failed", "write", "in"),
    edge("agent", "error", "write", "text"),
  ])
  const result = await runBlueprint(job, { registry: createRegistry(), services })
  assert.equal(result.failures.length, 1)
  assert.equal(written, "上游模型超时")
})

test("the same imported Comfy subgraph uses either backend and applies parameter bindings", async () => {
  const registry = createRegistry()
  const inspected = registry.inspectNode("comfy.workflow", { workflow, workflowName: "demo" })
  assert.equal(inspected.nodes.length, 7)
  assert.ok(inspected.edges.length > 5)
  assert.equal(inspected.bindable, true)
  const promptNode = inspected.nodes.find((item) => item.id === "6")
  assert.ok(promptNode.inputs.some((inp) => inp.name === "text" && !inp.linked))

  for (const [backend, deleteCloudImages] of [["local", true], ["cloud", false], ["cloud", true]]) {
    const calls = []
    const warnings = []
    let submittedJob
    let deliveredImage
    const implementation = {
      async submit(job) {
        submittedJob = job
        assert.equal(job.format, "api")
        calls.push("submit")
        return "job"
      },
      async wait(id, { report }) { assert.equal(id, "job"); report("采样"); calls.push("wait") },
      async images() { calls.push("images"); return [{ kind: "image", path: "render.png" }] },
      async deleteImages(id) {
        assert.equal(id, "job")
        calls.push("delete-images")
        return { deleted: 0, absent: 0, warnings: ["云端仍在引用图片"] }
      },
    }
    const services = createServices({ demo: true, comfy: new Map([[backend, implementation]]) })
    services.saveImage = async (image) => {
      calls.push("save")
      deliveredImage = image
      return image
    }
    const job = graph([
      node("comfy", "comfy.workflow", {
        workflow,
        backend,
        ...(deleteCloudImages ? { deleteCloudImages } : {}),
        bindings: { "bind-prompt": { nodeId: "6", input: "text" } },
        "bind-prompt": "neon cyberpunk street",
      }, { custom: [{ id: "bind-prompt", label: "正向提示词.text", type: "Text", multiple: false }] }),
      node("save", "file.save-image"),
    ], [
      edge("start", "done", "comfy", "in"),
      edge("comfy", "done", "save", "in"),
      edge("comfy", "image", "save", "image"),
    ])
    let imagePreview
    await runBlueprint(job, { registry, services, onEvent(event) {
      if (event.type === "log" && event.level === "warn") warnings.push(event.message)
      if (event.type === "node" && event.nodeId === "comfy" && event.state.phase === "completed") {
        imagePreview = event.state.outputImages
      }
    } })
    const cleanup = backend === "cloud" && deleteCloudImages
    assert.deepEqual(calls, ["submit", "wait", "images", ...(cleanup ? ["delete-images"] : []), "save"])
    assert.deepEqual(warnings, cleanup ? ["云端仍在引用图片"] : [])
    assert.deepEqual(deliveredImage, { kind: "image", path: "render.png" })
    assert.deepEqual(imagePreview, ["render.png"])
    assert.equal(submittedJob.workflow["6"].inputs.text, "neon cyberpunk street")
    assert.equal(workflow["6"].inputs.text, "mountain landscape at dusk")
  }
})

test("import upgrades old image slots and rejects incompatible links", () => {
  const legacy = structuredClone(sample)
  legacy.nodes.find((item) => item.id === "list").version = 1
  legacy.edges[1].to.pinId = "first"
  legacy.edges[2].to.pinId = "second"
  const upgraded = compileDocument(legacy, createRegistry()).doc
  assert.deepEqual(upgraded.edges.filter(({ to }) => to.nodeId === "list").map(({ to }) => to.pinId), ["images", "images"])
  upgraded.edges.push(edge("reference", "image", "agent", "prompt"))
  assert.throws(() => compileDocument(upgraded, createRegistry()), /不兼容/)
})

test("local file adapters and math/comparison nodes handle round-trip Excel, XML, JSON and Image I/O", async () => {
  const root = await fs.mkdtemp(path.join(process.cwd(), ".blueprint-test-"))
  const srcImg = path.join(root, "src.png")
  try {
    await fs.writeFile(srcImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const services = createServices({ root })
    const registry = createRegistry()

    await services.writeExcel("stock.xlsx", [{ 名称: "样品", 库存: 7 }, { 名称: "备品", 库存: 3 }])
    assert.deepEqual(await services.readExcel("stock.xlsx"), [{ 名称: "样品", 库存: 7 }, { 名称: "备品", 库存: 3 }])

    await services.writeXml("stock.xml", { stock: { name: "样品", quantity: 7 } })
    assert.deepEqual(await services.readXml("stock.xml"), { stock: { name: "样品", quantity: 7 } })

    const saved = await services.saveImage({ kind: "image", path: srcImg }, "copy.png")
    assert.equal(path.basename(saved.path), "copy.png")
    assert.deepEqual(await fs.readFile(saved.path), Buffer.from([0x89, 0x50, 0x4e, 0x47]))

    const mathJob = graph([
      node("mul", "data.add", { op: "*", a: 6, b: 7 }),
      node("cmp", "data.greater", { op: "==", b: 42 }),
      node("branch", "flow.if"),
      node("write", "file.write", { filename: "ok.txt", text: "matched" }),
    ], [
      edge("mul", "value", "cmp", "a"),
      edge("cmp", "value", "branch", "value"),
      edge("start", "done", "branch", "in"),
      edge("branch", "true", "write", "in"),
    ])
    await runBlueprint(mathJob, { registry, services })
    assert.equal(await fs.readFile(path.join(root, "ok.txt"), "utf8"), "matched")
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("typed Get/Set share the current run and restart from the saved default", async () => {
  const job = structuredClone(variablesExample)
  job.variables[0].name = "重命名后的标题"
  const values = []
  const services = createServices({ demo: true })
  services.writeText = async (_file, value) => values.push(value)
  const registry = createRegistry()
  assert.equal(compileDocument(job, registry).nodes.get("get").ports.out[0].type, "Text")
  await runBlueprint(job, { registry, services })
  await runBlueprint(job, { registry, services })
  assert.deepEqual(values, ["初始标题", "已更新的标题", "初始标题", "已更新的标题"])
  assert.equal(job.variables[0].defaultValue, "初始标题")
  job.variables[0].type = "Number"
  assert.throws(() => compileDocument(job, registry), /默认值无效/)
  job.variables[0].defaultValue = 0
  assert.throws(() => compileDocument(job, registry), /不兼容的连线/)
})

test("deleted redundant nodes stay out of registry while legacy documents auto-migrate cleanly", async () => {
  const registry = createRegistry()
  for (const removed of ["openai.codex-agent", "view.preview", "data.column", "flow.foreach-records", "data.json"]) {
    assert.equal(registry.nodes.has(removed), false, removed + " should be removed from registry")
  }
  const legacyDoc = {
    formatVersion: 1,
    name: "legacy-codex",
    nodes: [
      node("start", "flow.start"),
      node("cfg", "data.json", { text: '{"env":"prod"}' }),
      node("agent", "openai.codex-agent", { prompt: "hi", model: "custom", modelId: "gpt-4.1" }),
      node("write", "file.write", { filename: "out.md" }),
    ],
    edges: [
      edge("start", "done", "agent", "in"),
      edge("cfg", "document", "agent", "context"),
      edge("agent", "done", "write", "in"),
      edge("agent", "response", "write", "text"),
    ],
  }
  const compiled = compileDocument(legacyDoc, registry)
  assert.equal(compiled.doc.nodes.find((n) => n.id === "cfg").typeId, "json.parse")
  const migrated = compiled.doc.nodes.find((n) => n.id === "agent")
  assert.equal(migrated.typeId, "ai.agent")
  assert.equal(migrated.config.provider, "codex")
  assert.equal(migrated.config.model, "gpt-4.1")
  assert.equal(migrated.config.prompt, "hi")
  let saved = ""
  const services = createServices({ demo: true, codex: { async run() { return "migrated ok" } } })
  services.writeText = async (_p, text) => { saved = text }
  await runBlueprint(legacyDoc, { registry, services })
  assert.equal(saved, "migrated ok")
})

test("breakpoint pauses after CodexAgent before the next node executes and resumes on approval", async () => {
  const pausedJob = structuredClone(sample)
  pausedJob.nodes.find((item) => item.id === "write").breakpoint = true
  let written = null
  const events = []
  let releaseReview
  const pauseReached = new Promise((resolve) => { releaseReview = resolve })
  let resolveDecision
  const services = createServices({ demo: true, codex: { async run() { return "AI 审查报告初稿" } } })
  services.writeText = async (_path, text) => { written = text }

  const runPromise = runBlueprint(pausedJob, {
    registry: createRegistry(),
    services,
    onEvent: (event) => events.push(event),
    waitForResume(pauseInfo) {
      releaseReview(pauseInfo)
      return new Promise((resolve) => { resolveDecision = resolve })
    },
  })

  const pauseInfo = await pauseReached
  assert.equal(pauseInfo.reason, "breakpoint")
  assert.equal(pauseInfo.nodeId, "write")
  assert.equal(written, null, "downstream write node must not execute before human approval")
  assert.equal(pauseInfo.snapshot.upstream[0].value, "AI 审查报告初稿")

  resolveDecision({ action: "resume" })
  await runPromise
  assert.equal(written, "AI 审查报告初稿")
  assert.ok(events.some((event) => event.type === "paused" && event.nodeId === "write"))
  assert.ok(events.some((event) => event.type === "resumed" && event.nodeId === "write" && event.action === "resume"))
})

test("human review gate supports inline data revision, reject branching, step-over and abort while paused", async () => {
  const registry = createRegistry()
  let approvedText = null
  let rejectedText = null
  const services = createServices({ demo: true, codex: { async run() { return "原始 AI 输出" } } })
  services.writeText = async (file, text) => {
    if (file === "approved.txt") approvedText = text
    if (file === "rejected.txt") rejectedText = text
  }

  const gateJob = graph([
    node("agent", "ai.agent", { agentId: "agent-codex", prompt: "check" }),
    node("review", "flow.pause", { note: "请人工核查 AI 输出" }),
    node("ok", "file.write", { filename: "approved.txt" }),
    node("reject", "file.write", { filename: "rejected.txt" }),
  ], [
    edge("start", "done", "agent", "in"),
    edge("agent", "done", "review", "in"),
    edge("agent", "response", "review", "data"),
    edge("review", "approved", "ok", "in"),
    edge("review", "value", "ok", "text"),
    edge("review", "rejected", "reject", "in"),
    edge("review", "comment", "reject", "text"),
  ])

  const compiled = compileDocument(gateJob, registry)
  assert.equal(compiled.bindings.get("review"), "Text")

  const seenPauses = []
  await runBlueprint(gateJob, {
    registry,
    services,
    async waitForResume(info) {
      seenPauses.push(info)
      if (info.nodeId === "review") {
        assert.equal(info.data, "原始 AI 输出")
        assert.equal(info.editable, true)
        assert.equal(info.hasRejectBranch, true)
        return { action: "resume", overrideValue: "人工修订后的最终文案", comment: "已核查", stepOver: true }
      }
      assert.equal(info.reason, "step")
      assert.equal(info.nodeId, "ok")
      return { action: "resume" }
    },
  })
  assert.equal(seenPauses.length, 2)
  assert.equal(approvedText, "人工修订后的最终文案")
  assert.equal(rejectedText, null)

  approvedText = null
  await runBlueprint(gateJob, {
    registry,
    services,
    async waitForResume() {
      return { action: "reject", comment: "内容不准确，需重生成" }
    },
  })
  assert.equal(approvedText, null)
  assert.equal(rejectedText, "内容不准确，需重生成")

  const abort = new AbortController()
  await assert.rejects(runBlueprint(gateJob, {
    registry,
    services,
    signal: abort.signal,
    waitForResume(_info, signal) {
      queueMicrotask(() => abort.abort())
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("运行已停止")), { once: true })
      })
    },
  }), /停止/)
})

test("review applies new branches in the same run and a failed edit can be corrected", async () => {
  const job = graph([node("gate", "flow.pause"), node("end", "flow.delay")], [
    edge("start", "done", "gate", "in"), edge("gate", "approved", "end", "in"),
  ])
  for (const action of ["resume", "reject"]) {
    const edited = structuredClone(job)
    edited.nodes.push(node("inserted", "flow.delay"))
    edited.edges.splice(1, 1, edge("gate", action === "reject" ? "rejected" : "approved", "inserted", "in"),
      edge("inserted", "done", "end", "in"))
    const completed = []
    const pauses = []
    await runBlueprint(job, {
      registry: createRegistry(), services: { sleep: async () => {} },
      onEvent(event) {
        if (event.state?.phase === "completed") completed.push(event.nodeId)
      },
      waitForResume(info) {
        pauses.push(info)
        return { action, graph: pauses.length === 1 ? { ...edited, nodes: [] } : edited }
      },
    })
    assert.equal(pauses.length, 2)
    assert.ok(pauses[1].updateError)
    assert.notEqual(pauses[0].pauseId, pauses[1].pauseId)
    assert.deepEqual(completed, ["start", "gate", "inserted", "end"])
  }
})

test("single-node replay uses the selected loop activation and current configuration without dispatching", async () => {
  const job = graph([
    node("range", "flow.for-range", { start: 4, end: 6 }),
    node("math", "data.add", { b: 2 }),
    node("delay", "flow.delay"),
    node("after", "flow.delay", { ms: 1 }),
  ], [
    edge("start", "done", "range", "in"),
    edge("range", "each", "delay", "in"),
    edge("range", "index", "math", "a"),
    edge("math", "value", "delay", "ms"),
    edge("delay", "done", "after", "in"),
  ])
  const events = []
  const services = createServices({ demo: true })
  services.sleep = async () => {}
  const options = { registry: createRegistry(), services, captureInputs: true, onEvent: (event) => events.push(event) }
  await runBlueprint(job, options)
  const history = events.filter((e) => e.nodeId === "math" && e.state?.replaySnapshot)
  assert.deepEqual(history.map((e) => e.state.replaySnapshot.inputs.a), [[4], [5]])
  job.nodes.find((n) => n.id === "math").config = { op: "*", b: 3 }
  const singleNode = { nodeId: "math", snapshot: history[0].state.replaySnapshot }
  events.length = 0
  await runBlueprint(job, { ...options, singleNode })
  assert.deepEqual([...new Set(events.map((e) => e.nodeId))], ["math"])
  assert.equal(events.at(-1).state.outputs.value, "12")
  const delayRecord = { nodeId: "delay", snapshot: { ...singleNode.snapshot, nodeId: "delay" } }
  await assert.rejects(runBlueprint(job, { ...options, singleNode: delayRecord }), /不匹配/)
  job.edges = job.edges.filter((e) => e.to.nodeId !== "math")
  await assert.rejects(runBlueprint(job, { ...options, singleNode }), /连线已变更/)
  await assert.rejects(runBlueprint(job, { ...options, singleNode: { nodeId: "range" } }), /不支持单独/)
})

test("failed node inputs remain available for an isolated retry", async () => {
  const events = []
  let attempts = 0
  let writes = 0
  const services = createServices({ demo: true, codex: { async run() {
    if (!attempts++) throw new Error("retry me")
    return "retried"
  } } })
  services.writeText = async () => { writes++ }
  const options = { registry: createRegistry(), services, captureInputs: true, onEvent: (event) => events.push(event) }
  await assert.rejects(runBlueprint(sample, options), /retry me/)
  const snapshot = events.find((e) => e.nodeId === "agent" && e.state?.phase === "failed").state.replaySnapshot
  events.length = 0
  await runBlueprint(sample, { ...options, singleNode: { nodeId: "agent", snapshot } })
  assert.equal(writes, 0)
  assert.deepEqual([...new Set(events.map((e) => e.nodeId))], ["agent"])
  assert.equal(events.at(-1).state.outputs.response, "retried")
})

test("desktop worker runs a configured pure node with no activation of its neighbors", async () => {
  const { Worker } = require("node:worker_threads")
  const worker = new Worker(path.join(__dirname, "../desktop/worker.cjs"), { workerData: {
    id: "one-node", workspace: process.cwd(), doc: graph([node("math", "data.add", { a: 2, b: 5 })], []),
    singleNode: { nodeId: "math" },
  } })
  const events = []
  worker.on("message", (event) => events.push(event))
  await new Promise((resolve, reject) => {
    worker.once("error", reject)
    worker.once("exit", (code) => code === 0 ? resolve() : reject(new Error("worker exit " + code)))
  })
  assert.equal(events.at(-1).phase, "completed")
  const activations = events.filter((e) => e.state?.replaySnapshot)
  assert.deepEqual(activations.map((e) => [e.nodeId, e.state.outputs.value]), [["math", "7"]])
})

test("from-node replay restores entry variables and upstream outputs and follows the newly chosen branch", async () => {
  const job = graph([
    node("read", "file.read", { path: "source.txt" }),
    node("seed", "data.variable.set", { variableId: "v", value: "historical" }),
    node("choose", "flow.if", { value: false }),
    node("yes", "file.write", { filename: "yes" }),
    node("after", "file.write", { filename: "after" }),
    node("no", "file.write", { filename: "no", text: "no" }),
    node("get", "data.variable.get", { variableId: "v" }),
  ], [edge("start", "done", "read", "in"), edge("read", "done", "seed", "in"), edge("seed", "done", "choose", "in"),
    edge("choose", "false", "no", "in"), edge("choose", "true", "yes", "in"), edge("yes", "done", "after", "in"),
    edge("get", "value", "yes", "text"), edge("read", "text", "after", "text")])
  job.variables = [{ id: "v", name: "v", type: "Text", defaultValue: "default" }]
  const events = []
  const writes = []
  const options = { registry: createRegistry(), captureInputs: true, onEvent: (e) => events.push(e),
    services: { readText: async () => "original file", writeText: async (name, text) => writes.push([name, text]) } }
  await runBlueprint(job, options)
  const snapshot = events.find((e) => e.nodeId === "choose" && e.state?.replaySnapshot).state.replaySnapshot
  job.nodes.find((n) => n.id === "choose").config.value = true
  job.variables[0].defaultValue = "new default"
  options.services.readText = () => assert.fail("upstream file read repeated")
  const nodeRun = { mode: "from", nodeId: "choose", snapshot }
  await runBlueprint(job, { ...options, nodeRun })
  assert.deepEqual(writes, [["no", "no"], ["yes", "historical"], ["after", "original file"]])
  await assert.rejects(runBlueprint(job, { ...options, nodeRun: { ...nodeRun, snapshot: null } }), /历史执行/)
})

test("from-node uses historical target input, new target output and the real failure route", async () => {
  const job = structuredClone(sample)
  const events = []
  let calls = 0
  const writes = []
  const services = createServices({ demo: true, codex: { async run(req) {
    assert.deepEqual(req.images.map((i) => i.path), ["design.png", "runtime.png"])
    if (++calls === 3) throw Error("expected provider failure")
    return "response " + calls
  } } })
  services.writeText = async (name, value) => writes.push(value)
  job.nodes.push(node("failure", "file.write"))
  job.edges.push(edge("agent", "failed", "failure", "in"), edge("agent", "error", "failure", "text"))
  const options = { registry: createRegistry(), services, captureInputs: true, onEvent: (e) => events.push(e) }
  await runBlueprint(job, options)
  const nodeRun = { mode: "from", nodeId: "agent", snapshot: events.find((e) => e.nodeId === "agent" && e.state?.replaySnapshot).state.replaySnapshot }
  services.image = () => assert.fail("repeated upstream image read")
  await runBlueprint(job, { ...options, nodeRun })
  const result = await runBlueprint(job, { ...options, nodeRun })
  assert.deepEqual(writes, ["response 1", "response 2", "expected provider failure"])
  assert.equal(result.failures.length, 1)
})

test("desktop worker from-node replay and a second replay retain the selected entry's outputs", async () => {
  const { Worker } = require("node:worker_threads")
  const doc = graph([
    node("set", "data.variable.set", { variableId: "v", value: "old" }),
    node("gate", "flow.if", { value: true }),
    node("write", "file.write"),
  ], [edge("start", "done", "set", "in"), edge("set", "done", "gate", "in"),
    edge("gate", "true", "write", "in"), edge("set", "value", "write", "text")])
  doc.demo = true
  doc.variables = [{ id: "v", name: "v", type: "Text", defaultValue: "" }]
  async function run(singleNode) {
    const worker = new Worker(path.join(__dirname, "../desktop/worker.cjs"), { workerData: {
      id: crypto.randomUUID(), doc, singleNode, workspace: process.cwd(),
    } })
    const events = []
    worker.on("message", (e) => events.push(e))
    await new Promise((resolve, reject) => {
      worker.once("error", reject)
      worker.once("exit", resolve)
    })
    assert.equal(events.at(-1).phase, "completed", events.at(-1).message)
    const records = new Map(events.filter((e) => e.type === "replay-output").map((e) => [e.key, e.record]))
    const nodeEvents = events.filter((e) => e.state?.replaySnapshot)
    const snapshot = nodeEvents.find((e) => e.nodeId === "gate").state.replaySnapshot
    snapshot.continuation.outputs = snapshot.continuation.outputs.map((key) => records.get(key))
    assert.deepEqual(nodeEvents.find((e) => e.nodeId === "write").state.replaySnapshot.inputs.text, ["old"])
    if (singleNode) assert.deepEqual(nodeEvents.map((e) => e.nodeId), ["gate", "write"])
    return { mode: "from", nodeId: "gate", snapshot }
  }
  const source = await run()
  doc.nodes.find((n) => n.id === "set").config.value = "new"
  await run(await run(source))
})

test("from-node preflight identifies missing cross-boundary data before an earlier write", async () => {
  const job = graph([
    node("cut", "file.write", { text: "first" }), node("tail", "file.write", { text: "second" }),
    node("skipped", "file.read"),
  ], [edge("start", "done", "cut", "in"), edge("cut", "done", "tail", "in")])
  const events = []
  const writes = []
  const options = { registry: createRegistry(), captureInputs: true, onEvent: (e) => events.push(e),
    services: { writeText: async (name, value) => writes.push(value) } }
  await runBlueprint(job, options)
  const snapshot = events.find((e) => e.nodeId === "cut" && e.state?.replaySnapshot).state.replaySnapshot
  job.edges.push(edge("skipped", "text", "tail", "text"))
  await assert.rejects(runBlueprint(job, { ...options, nodeRun: { mode: "from", nodeId: "cut", snapshot } }), /内容.*skipped.text/)
  assert.deepEqual(writes, ["first", "second"])
})
