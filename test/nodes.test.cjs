"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const path = require("node:path")
const { createRegistry } = require("../host/bootstrap.cjs")
const { compileBlueprintScript } = require("../sdk/bp-script.cjs")
const { runBlueprint } = require("../core/engine.cjs")
const { createServices } = require("../host/services.cjs")

const node = (id, typeId, config = {}, extra = {}) => ({ id, typeId, config, x: 0, y: 0, version: 1, ...extra })
const edge = (a, out, b, input) => ({ from: { nodeId: a, pinId: out }, to: { nodeId: b, pinId: input } })
const graph = (nodes, edges) => ({ formatVersion: 1, name: "phase1", nodes: [node("start", "flow.start"), ...nodes], edges })

test("debug.log passes through generic values, and text/json/select/length/now glue nodes compose cleanly", async () => {
  const logs = []
  let written = ""
  const services = createServices({ demo: true })
  services.writeText = async (_file, text) => { written = text }
  const job = graph([
    node("parse", "json.parse", { text: '```json\n{"risk":{"level":"high","score":9.5,"items":["a","b","c"]}}\n```' }),
    node("get", "json.get", { path: "risk.items" }),
    node("score", "json.get", { path: "risk.score" }),
    node("scoreAdd", "data.add", { op: "+", b: 0.5 }),
    node("len", "data.length"),
    node("cmp", "data.greater", { op: ">=", b: 3 }),
    node("sel", "data.select", { whenTrue: "HIGH", whenFalse: "LOW" }),
    node("join", "text.join", { separator: "," }),
    node("tpl", "text.template", { template: "[{{a}}] score={{score}} count={{count}} items={{b}}" }, {
      custom: [
        { id: "c1", label: "count", type: "Number", multiple: false },
        { id: "c2", label: "score", type: "Number", multiple: false },
      ],
    }),
    node("log", "debug.log", { label: "摘要", level: "warn" }),
    node("assert", "debug.assert", { message: "必须达标" }),
    node("write", "file.write", { filename: "summary.txt" }),
  ], [
    edge("parse", "document", "get", "source"),
    edge("parse", "document", "score", "source"),
    edge("score", "number", "scoreAdd", "a"),
    edge("get", "value", "len", "value"),
    edge("len", "length", "cmp", "a"),
    edge("cmp", "value", "sel", "condition"),
    edge("get", "value", "join", "items"),
    edge("sel", "value", "tpl", "a"),
    edge("join", "text", "tpl", "b"),
    edge("len", "length", "tpl", "c1"),
    edge("scoreAdd", "value", "tpl", "c2"),
    edge("start", "done", "log", "in"),
    edge("tpl", "text", "log", "value"),
    edge("log", "done", "assert", "in"),
    edge("cmp", "value", "assert", "condition"),
    edge("assert", "done", "write", "in"),
    edge("log", "value", "write", "text"),
  ])
  await runBlueprint(job, {
    registry: createRegistry(),
    services,
    onEvent: (event) => { if (event.type === "log") logs.push(event) },
  })
  assert.equal(written, "[HIGH] score=10 count=3 items=a,b,c")
  assert.ok(logs.some((entry) => entry.level === "warn" && entry.message.includes("摘要") && entry.message.includes("[HIGH] score=10 count=3 items=a,b,c")))
})

test("flow.sequence, flow.for-range, flow.delay and flow.retry orchestrate multi-step control flows", async () => {
  const order = []
  let attempts = 0
  const flakyPlugin = {
    group: "测试",
    nodes: [
      {
        id: "test.mark", label: "标记", mode: "action",
        inputs: [{ id: "in", label: "执行", type: "Exec" }, { id: "tag", label: "标签", type: "Text" }],
        outputs: [{ id: "done", label: "完成", type: "Exec" }],
        async run(ctx) { order.push(await ctx.input("tag")); return { next: "done" } },
      },
      {
        id: "test.flaky", label: "易失败", mode: "action",
        inputs: [{ id: "in", label: "执行", type: "Exec" }],
        outputs: [{ id: "done", label: "完成", type: "Exec" }],
        async run() {
          if (++attempts < 3) throw new Error("临时错误 #" + attempts)
          order.push("recovered-" + attempts)
          return { next: "done" }
        },
      },
    ],
  }
  const job = graph([
    node("seq", "flow.sequence"),
    node("m1", "test.mark", { tag: "first" }),
    node("range", "flow.for-range", { start: 0, end: 2, step: 1 }),
    node("conv", "data.convert"),
    node("mLoop", "test.mark"),
    node("delay", "flow.delay", { ms: 5 }),
    node("retry", "flow.retry", { maxAttempts: 4, delayMs: 5 }),
    node("flaky", "test.flaky"),
    node("after", "test.mark", { tag: "done" }),
  ], [
    edge("start", "done", "seq", "in"),
    edge("seq", "then0", "m1", "in"),
    edge("seq", "then1", "range", "in"),
    edge("range", "each", "mLoop", "in"),
    edge("range", "index", "conv", "value"),
    edge("conv", "text", "mLoop", "tag"),
    edge("seq", "then2", "delay", "in"),
    edge("delay", "done", "retry", "in"),
    edge("retry", "try", "flaky", "in"),
    edge("retry", "done", "after", "in"),
  ])
  await runBlueprint(job, { registry: createRegistry([flakyPlugin]), services: createServices({ demo: true }) })
  assert.deepEqual(order, ["first", "0", "1", "recovered-3", "done"])
})

test("net.http, file.list-dir and system.exec execute safely within workspace boundaries", async () => {
  const root = await fs.mkdtemp(path.join(process.cwd(), ".blueprint-test-"))
  try {
    await fs.writeFile(path.join(root, "a.png"), Buffer.from([1, 2]))
    await fs.writeFile(path.join(root, "b.txt"), "hello")
    const fakeFetch = async (url, init) => {
      assert.equal(url, "https://api.example.test/ping")
      assert.equal(init.method, "POST")
      return { ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify({ pong: true }) }
    }
    const services = createServices({ root, fetchImpl: fakeFetch })
    let outText = ""
    const job = graph([
      node("scan", "file.list-dir", { dir: ".", extensions: "png,txt" }),
      node("http", "net.http", { method: "POST", url: "https://api.example.test/ping", body: { hi: 1 } }),
      node("exec", "system.exec", { command: process.execPath, args: "-e console.log('ok-exec')" }),
      node("tpl", "text.template", { template: "files={{a}} exec={{b}}" }),
      node("write", "file.write", { filename: "check.txt" }),
    ], [
      edge("start", "done", "scan", "in"),
      edge("scan", "done", "http", "in"),
      edge("http", "done", "exec", "in"),
      edge("exec", "done", "write", "in"),
      edge("scan", "count", "tpl", "a"),
      edge("exec", "stdout", "tpl", "b"),
      edge("tpl", "text", "write", "text"),
    ])
    await runBlueprint(job, { registry: createRegistry(), services })
    outText = await fs.readFile(path.join(root, "check.txt"), "utf8")
    assert.ok(outText.includes("files=2"))
    assert.ok(outText.includes("ok-exec"))
    if (process.platform === "win32") {
      // GBK bytes ("中文输出") must decode cleanly instead of producing U+FFFD mojibake
      const gbkRes = await services.exec({
        command: process.execPath,
        args: "-e process.stdout.write(Buffer.from([0xd6,0xd0,0xce,0xc4,0xca,0xe4,0xb3,0xf6]))",
      })
      assert.equal(gbkRes.stdout, "中文输出")
    }
    await assert.rejects(services.listDir({ dir: ".." }), /超出当前工作目录/)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("literal input nodes (data.text, data.number, data.boolean) and unified json.parse run cleanly", async () => {
  const weatherRegistry = createRegistry()
  const weatherDoc = compileBlueprintScript(
    await fs.readFile(path.join(__dirname, "fixtures/codex-weather.bp.js"), "utf8"),
    weatherRegistry,
  )
  let seenPrompt = ""
  let reviewCount = 0
  const logs = []
  const services = createServices({
    agents: {
      async run(req) {
        seenPrompt = req.prompt
        return { response: "今天多云转晴，适合外出。", json: null, trace: {} }
      },
    },
  })
  await runBlueprint(weatherDoc, {
    registry: createRegistry(),
    services,
    waitForResume(info) {
      reviewCount++
      assert.equal(info.reason, "gate")
      assert.equal(info.data, "今天多云转晴，适合外出。")
      return { action: "resume" }
    },
    onEvent: (event) => { if (event.type === "log") logs.push(event) },
  })
  assert.equal(reviewCount, 1)
  assert.ok(seenPrompt.includes("今天天气怎么样"))
  assert.ok(logs.some((entry) => entry.level === "good" && entry.message.includes("今天多云转晴")))

  let result = ""
  const litServices = createServices({ demo: true })
  litServices.writeText = async (_p, text) => { result = text }
  const litJob = graph([
    node("t", "data.text", { text: "hello" }),
    node("n", "data.number", { value: 42 }),
    node("b", "data.boolean", { value: true }),
    node("j", "json.parse", { text: '{"city":"上海"}' }),
    node("city", "json.get", { path: "city" }),
    node("tpl", "text.template", { template: "{{a}}-{{b}}-{{n}}-{{ok}}" }, {
      custom: [
        { id: "c_n", label: "n", type: "Number", multiple: false },
        { id: "c_ok", label: "ok", type: "Boolean", multiple: false },
      ],
    }),
    node("w", "file.write", { filename: "lit.txt" }),
  ], [
    edge("j", "document", "city", "source"),
    edge("t", "text", "tpl", "a"),
    edge("city", "text", "tpl", "b"),
    edge("n", "value", "tpl", "c_n"),
    edge("b", "value", "tpl", "c_ok"),
    edge("start", "done", "w", "in"),
    edge("tpl", "text", "w", "text"),
  ])
  await runBlueprint(litJob, { registry: createRegistry(), services: litServices })
  assert.equal(result, "hello-上海-42-true")

  const catalog = createRegistry().catalog()
  for (const constId of ["data.text", "data.number", "data.boolean", "json.parse"]) {
    assert.equal(catalog.registry[constId]?.editableWhenLocked, true, constId + " should remain editable when blueprint is locked")
  }
  for (const nonConstId of ["ai.agent", "file.write", "flow.foreach", "data.add"]) {
    assert.notEqual(catalog.registry[nonConstId]?.editableWhenLocked, true, nonConstId + " should stay locked when blueprint is locked")
  }
})
