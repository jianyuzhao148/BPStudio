"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const path = require("node:path")
const { createRegistry } = require("../host/bootstrap.cjs")
const { diagnoseDocument } = require("../core/diagnostics.cjs")
const { runBlueprint } = require("../core/engine.cjs")
const { createServices } = require("../host/services.cjs")
const { probeService } = require("../host/probes.cjs")
const { autoLayout, alignNodes, estimateSize } = require("../sdk/layout.js")
const { loadExternalPlugins } = require("../host/plugin-loader.cjs")
const { createRunHistoryStore } = require("../desktop/runs.cjs")

const node = (id, typeId, config = {}, extra = {}) => ({ id, typeId, config, x: 0, y: 0, version: 1, ...extra })
const edge = (a, out, b, input) => ({ from: { nodeId: a, pinId: out }, to: { nodeId: b, pinId: input } })

test("diagnoseDocument detects missing start, unconfigured nodes and dangling edges", () => {
  const registry = createRegistry()
  const issues = diagnoseDocument({
    formatVersion: 1,
    name: "broken",
    nodes: [
      node("ag", "ai.agent", { prompt: "" }),
      node("cf", "comfy.workflow", {}),
    ],
    edges: [edge("ghost", "done", "ag", "in")],
  }, registry)
  assert.ok(issues.some((i) => i.severity === "error" && i.message.includes("开始")))
  assert.ok(issues.some((i) => i.severity === "warn" && i.nodeId === "ag"))
  assert.ok(issues.some((i) => i.severity === "warn" && i.nodeId === "cf"))
  assert.ok(issues.some((i) => i.severity === "error" && i.message.includes("悬空")))
})

test("probeService verifies model providers, MCP tool discovery and local ComfyUI", async () => {
  const fakeFetch = async (url, init) => {
    if (url.endsWith("/system_stats")) {
      return { ok: true, json: async () => ({ devices: [{ name: "RTX 4090" }] }) }
    }
    const body = JSON.parse(init.body)
    if (url === "http://mcp.test/rpc") {
      if (body.method === "initialize") return { ok: true, text: async () => JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }) }
      if (body.method === "notifications/initialized") return { ok: true, text: async () => "" }
      if (body.method === "tools/list") {
        return { ok: true, text: async () => JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "search_docs", description: "搜索文档" }] } }) }
      }
    }
    if (url === "https://api.deepseek.com/v1/chat/completions") {
      return { ok: true, json: async () => ({ choices: [{ message: { content: "OK" } }] }) }
    }
    throw new Error("unexpected probe url: " + url)
  }
  const settings = {
    providers: { deepseek: { endpoint: "https://api.deepseek.com/v1/chat/completions", model: "deepseek-chat", apiKey: "ds-1" } },
    mcpServers: [{ id: "m1", name: "Docs MCP", transport: "http", url: "http://mcp.test/rpc" }],
    comfy: { localUrl: "http://127.0.0.1:8188" },
  }
  const prov = await probeService({ kind: "provider", id: "deepseek", settings, fetchImpl: fakeFetch })
  assert.equal(prov.ok, true)
  const mcp = await probeService({ kind: "mcp", id: "m1", settings, fetchImpl: fakeFetch })
  assert.equal(mcp.ok, true)
  assert.equal(mcp.tools.length, 1)
  assert.equal(mcp.tools[0].name, "search_docs")
  const comfy = await probeService({ kind: "comfy-local", id: "", settings, fetchImpl: fakeFetch })
  assert.equal(comfy.ok, true)
  assert.ok(comfy.message.includes("RTX 4090"))
})

test("DeepSeek response interruptions reach the blueprint as safe transport diagnostics", async () => {
  const cause = Object.assign(new Error("other side closed"), { name: "SocketError", code: "UND_ERR_SOCKET" })
  const failure = new TypeError("terminated", { cause })
  const headers = new Headers({
    "content-type": "application/json",
    "transfer-encoding": "chunked",
    "x-ds-request-id": "request-123",
    "set-cookie": "private-cookie",
  })
  const settings = { providers: { deepseek: { model: "deepseek-flash", apiKey: "private-api-key" } } }
  const services = createServices({
    settings,
    fetchImpl: async () => ({
      ok: true, status: 200, headers, json: async () => { throw failure },
    }),
  })
  const graph = {
    formatVersion: 1,
    name: "DeepSeek interrupted response",
    nodes: [
      node("start", "flow.start"),
      node("agent", "ai.agent", { agentId: "inline", provider: "deepseek", prompt: "private-prompt" }),
    ],
    edges: [edge("start", "done", "agent", "in")],
  }
  const events = []
  await assert.rejects(runBlueprint(graph, { registry: createRegistry(), services, onEvent: (event) => events.push(event) }), (error) => {
    assert.equal(error.cause, failure)
    assert.match(error.message, /DeepSeek（deepseek-flash）读取响应体失败.*HTTP 200/)
    assert.match(error.message, /transfer-encoding=chunked.*x-ds-request-id=request-123/)
    assert.match(error.message, /terminated.*other side closed.*UND_ERR_SOCKET/)
    assert.doesNotMatch(error.message, /private-|set-cookie/)
    assert.ok(events.some((event) => event.nodeId === "agent" && event.state?.error === error.message))
    return true
  })
})

test("autoLayout places overlapping multi-branch graphs left-to-right with zero overlaps", () => {
  const registry = createRegistry()
  const graph = {
    formatVersion: 1,
    name: "messy",
    nodes: [
      node("start", "flow.start"),
      node("img1", "file.image", { filename: "a.png" }),
      node("img2", "file.image", { filename: "b.png" }),
      node("list", "data.list", {}, { version: 2 }),
      node("agent", "ai.agent", { agentId: "agent-codex", prompt: "compare" }),
      node("log", "debug.log", { label: "out" }),
      node("write", "file.write", { filename: "out.md" }),
    ],
    edges: [
      edge("start", "done", "agent", "in"),
      edge("img1", "image", "list", "images"),
      edge("img2", "image", "list", "images"),
      edge("list", "items", "agent", "images"),
      edge("agent", "done", "log", "in"),
      edge("agent", "response", "log", "value"),
      edge("log", "done", "write", "in"),
      edge("log", "value", "write", "text"),
    ],
  }
  const { positions } = autoLayout(graph, registry.nodes)
  assert.equal(positions.size, graph.nodes.length)
  assert.ok(positions.get("start").x < positions.get("agent").x)
  assert.ok(positions.get("agent").x < positions.get("log").x)
  assert.ok(positions.get("log").x < positions.get("write").x)
  assert.ok(positions.get("img1").x < positions.get("list").x)
  assert.ok(positions.get("list").x < positions.get("agent").x)

  const boxes = graph.nodes.map((n) => {
    const pos = positions.get(n.id)
    const size = estimateSize(n, registry.nodes.get(n.typeId))
    return { id: n.id, left: pos.x, top: pos.y, right: pos.x + size.width, bottom: pos.y + size.height }
  })
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i]
      const b = boxes[j]
      const overlap = a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
      assert.equal(overlap, false, "layout nodes should never overlap: " + a.id + " vs " + b.id)
    }
  }

  const aligned = alignNodes(
    graph.nodes.map((n) => ({ ...n, ...positions.get(n.id) })),
    new Set(["img1", "img2"]),
    "left",
  )
  assert.equal(aligned.get("img1").x, aligned.get("img2").x)
})

test("embedded flow.subgraph executes reusable subgraphs with typed inputs and outputs", async () => {
  let written = ""
  const services = createServices({ demo: true })
  services.writeText = async (_file, text) => { written = text }
  const doc = {
    formatVersion: 1,
    name: "subgraph-demo",
    subgraphs: [{
      id: "sg-format",
      name: "格式化标题",
      inputs: [{ id: "raw", label: "原文", type: "Text" }],
      outputs: [{ id: "formatted", label: "标题", type: "Text" }],
      nodes: [
        node("in", "subgraph.input"),
        node("tpl", "text.template", { template: "# {{a}}" }),
        node("out", "subgraph.output"),
      ],
      edges: [
        edge("in", "done", "out", "in"),
        edge("in", "raw", "tpl", "a"),
        edge("tpl", "text", "out", "formatted"),
      ],
    }],
    nodes: [
      node("start", "flow.start"),
      node("call", "flow.subgraph", { subgraphId: "sg-format", raw: "周报总结" }),
      node("write", "file.write", { filename: "title.md" }),
    ],
    edges: [
      edge("start", "done", "call", "in"),
      edge("call", "done", "write", "in"),
      edge("call", "formatted", "write", "text"),
    ],
  }
  const registry = createRegistry()
  const view = registry.inspectNode("flow.subgraph", { subgraphId: "sg-format" }, { subgraphs: doc.subgraphs })
  assert.equal(view.title, "格式化标题")
  assert.equal(view.bindable, false)
  assert.deepEqual(view.nodes[0].outputs.map(({ id, suggestedType }) => [id, suggestedType]), [["done", "Exec"], ["raw", "Text"]])
  assert.ok(view.nodes[1].parameters.some(({ value }) => value === "# {{a}}"))
  assert.deepEqual(view.edges.map(({ fromPin, toPin, type }) => [fromPin, toPin, type]),
    [["done", "in", "Exec"], ["raw", "a", "Text"], ["text", "formatted", "Text"]])
  assert.equal(registry.inspectNode("flow.subgraph", { subgraphId: "missing" }, { subgraphs: doc.subgraphs }), null)
  await runBlueprint(doc, { registry, services })
  assert.equal(written, "# 周报总结")
})

test("external plugin loader loads manifest plugins safely and run history persists entries", async () => {
  const root = await fs.mkdtemp(path.join(process.cwd(), ".blueprint-test-"))
  try {
    const plugDir = path.join(root, "plugins", "hello-pack")
    await fs.mkdir(plugDir, { recursive: true })
    await fs.writeFile(path.join(plugDir, "manifest.json"), JSON.stringify({ id: "hello", name: "Hello", entry: "index.cjs" }))
    await fs.writeFile(path.join(plugDir, "index.cjs"),
      'module.exports = { group: "外部包", nodes: [{ id: "ext.echo", label: "回显", mode: "pure", outputs: [{ id: "v", label: "值", type: "Text" }], async run() { return { outputs: { v: "hi" } } } }] }\n')
    const badDir = path.join(root, "plugins", "escape-pack")
    await fs.mkdir(badDir, { recursive: true })
    await fs.writeFile(path.join(badDir, "manifest.json"), JSON.stringify({ id: "bad", entry: "../../outside.cjs" }))

    const loaded = loadExternalPlugins([path.join(root, "plugins")])
    assert.equal(loaded.plugins.length, 1)
    assert.equal(loaded.errors.length, 1)
    const reg = createRegistry(loaded.plugins)
    assert.ok(reg.nodes.has("ext.echo"))

    const historyFile = path.join(root, "runs.json")
    const history = createRunHistoryStore({ file: historyFile })
    await history.restore()
    await history.record({ runId: "r1", name: "测试", phase: "completed", message: "ok", startedAt: Date.now(), elapsedMs: 12 })
    const reloaded = createRunHistoryStore({ file: historyFile })
    await reloaded.restore()
    assert.equal(reloaded.list().length, 1)
    assert.equal(reloaded.list()[0].runId, "r1")
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
