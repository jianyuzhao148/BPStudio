"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const path = require("node:path")
const { pathToFileURL } = require("node:url")
const { runBlueprint } = require("../core/engine.cjs")
const { diagnoseDocument } = require("../core/diagnostics.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { createServices } = require("../host/services.cjs")
const portsSdk = require("../sdk/ports.js")

const node = (id, typeId, config = {}, x = 0, y = 0, name) => ({
  id, typeId, version: 1, x, y, config, custom: [], ...(name ? { name } : {}),
})
const edge = (from, fromPin, to, toPin) => ({
  from: { nodeId: from, pinId: fromPin },
  to: { nodeId: to, pinId: toPin },
})

async function loadSubgraphModule() {
  return import(pathToFileURL(path.join(__dirname, "../renderer/src/subgraphs.js")).href)
}

test("collapseNodesToSubgraph collapses multi-node pipeline with Exec + Data boundaries and executes identically", async () => {
  const { collapseNodesToSubgraph, removeSubgraphPin, wouldCreateCycle, deleteSubgraph, createEmptySubgraph } = await loadSubgraphModule()
  const registry = createRegistry()
  const doc = {
    formatVersion: 1,
    name: "collapse-e2e",
    variables: [],
    comments: [{ id: "c1", title: "格式化步骤", x: 180, y: -20, width: 600, height: 260 }],
    nodes: [
      node("start", "flow.start", {}, 0, 0),
      node("srcText", "data.text", { text: "alpha,beta" }, 0, 140),
      node("split", "text.split", { separator: ",", trim: true }, 220, 120),
      node("join", "text.join", { separator: " | " }, 420, 120),
      node("tpl", "text.template", { template: "[{{a}}] => {{b}}" }, 600, 120),
      node("logInner", "debug.log", { label: "内层", level: "info" }, 420, 0),
      node("write", "file.write", { filename: "out.txt" }, 860, 0),
    ],
    edges: [
      edge("start", "done", "logInner", "in"),
      edge("srcText", "text", "split", "text"),
      edge("srcText", "text", "tpl", "a"), // shared fan-in to TWO internal nodes -> deduplicated to 1 input pin!
      edge("split", "items", "join", "items"),
      edge("join", "text", "tpl", "b"),
      edge("join", "text", "logInner", "value"),
      edge("logInner", "done", "write", "in"),
      edge("tpl", "text", "write", "text"),
    ],
  }

  let seq = 0
  const { subgraph, callNode } = collapseNodesToSubgraph(
    doc,
    doc,
    null,
    ["split", "join", "tpl", "logInner"],
    registry.nodes,
    portsSdk,
    { makeId: (prefix) => prefix + "-" + ++seq },
  )

  // Auto-named from enclosing comment box, deduplicated shared fan-in to 1 input pin & 1 output pin
  assert.equal(subgraph.name, "格式化步骤")
  assert.equal(subgraph.inputs.length, 1)
  assert.equal(subgraph.inputs[0].type, "Text")
  assert.equal(subgraph.outputs.length, 1)
  assert.equal(subgraph.outputs[0].type, "Text")
  assert.equal(callNode.typeId, "flow.subgraph")
  assert.equal(callNode.config.subgraphId, subgraph.id)

  // Zero diagnostics on collapsed document (including dynamic pins on flow.subgraph!)
  const issues = diagnoseDocument(doc, registry)
  assert.equal(issues.length, 0, "Unexpected diagnostics: " + JSON.stringify(issues))

  // Executes end-to-end AND forwards live node & edge events tagged with subgraphId!
  let written = ""
  const services = createServices({ demo: true })
  services.writeText = async (_file, text) => { written = text }
  const events = []
  await runBlueprint(doc, { registry, services, onEvent: (e) => events.push(e) })
  assert.equal(written, "[alpha,beta] => alpha | beta")

  const innerNodeEvents = events.filter((e) => e.type === "node" && e.subgraphId === subgraph.id)
  const innerEdgeEvents = events.filter((e) => e.type === "edge" && e.subgraphId === subgraph.id)
  assert.ok(innerNodeEvents.some((e) => e.nodeId === "logInner" && e.state?.phase === "completed"))
  assert.ok(innerEdgeEvents.length >= 3, "Expected inner subgraph edge flow events")

  // Cycle detection & deletion protection
  assert.equal(wouldCreateCycle(doc, subgraph.id, subgraph.id), true)
  const empty = createEmptySubgraph(doc, "辅助子图")
  empty.nodes.push(node("nested-call", "flow.subgraph", { subgraphId: subgraph.id }, 200, 120))
  assert.equal(wouldCreateCycle(doc, subgraph.id, empty.id), true)
  assert.throws(() => deleteSubgraph(doc, subgraph.id), /仍有 \d+ 个调用节点引用/)

  // Removing a pin cleans both internal and outer caller edges
  const outPinId = subgraph.outputs[0].id
  removeSubgraphPin(doc, subgraph, "out", outPinId)
  assert.equal(subgraph.outputs.length, 0)
  assert.equal(doc.edges.some((e) => e.from.nodeId === callNode.id && e.from.pinId === outPinId), false)
  assert.equal(subgraph.edges.some((e) => e.to.pinId === outPinId), false)
})

test("collapseNodesToSubgraph rejects entry/variable/multi-entry selections and diagnostics catch subgraph cycles & internal errors", async () => {
  const { collapseNodesToSubgraph } = await loadSubgraphModule()
  const registry = createRegistry()

  const guardDoc = {
    formatVersion: 1,
    name: "guard-test",
    variables: [{ id: "v1", name: "计数", type: "Number", defaultValue: 0 }],
    nodes: [
      node("start", "flow.start", {}, 0, 0),
      node("getv", "data.variable.get", { variableId: "v1" }, 100, 0),
      node("a", "debug.log", {}, 200, 0),
      node("b", "debug.log", {}, 200, 120),
      node("seq", "flow.sequence", {}, 50, 100),
    ],
    edges: [
      edge("seq", "then0", "a", "in"),
      edge("seq", "then1", "b", "in"),
    ],
  }
  assert.throws(() => collapseNodesToSubgraph(guardDoc, guardDoc, null, ["start"], registry.nodes, portsSdk), /入口\/出口/)
  assert.throws(() => collapseNodesToSubgraph(guardDoc, guardDoc, null, ["getv"], registry.nodes, portsSdk), /变量节点/)
  assert.throws(() => collapseNodesToSubgraph(guardDoc, guardDoc, null, ["a", "b"], registry.nodes, portsSdk), /多个外部执行入口/)

  // Diagnostics detect recursive cycle + internal missing entry + missing subgraph reference
  const badDoc = {
    formatVersion: 1,
    name: "bad-subgraphs",
    variables: [],
    subgraphs: [
      {
        id: "sg-a",
        name: "子图A",
        inputs: [],
        outputs: [],
        nodes: [
          node("in-a", "subgraph.input", {}, 0, 0),
          node("call-b", "flow.subgraph", { subgraphId: "sg-b" }, 200, 0),
        ],
        edges: [edge("in-a", "done", "call-b", "in")],
      },
      {
        id: "sg-b",
        name: "子图B",
        inputs: [],
        outputs: [],
        nodes: [
          // missing subgraph.input AND calls sg-a (cycle!)
          node("call-a", "flow.subgraph", { subgraphId: "sg-a" }, 200, 0),
        ],
        edges: [],
      },
    ],
    nodes: [
      node("start", "flow.start", {}, 0, 0),
      node("call-missing", "flow.subgraph", { subgraphId: "nope" }, 200, 0),
    ],
    edges: [edge("start", "done", "call-missing", "in")],
  }
  const issues = diagnoseDocument(badDoc, registry)
  assert.ok(issues.some((i) => i.severity === "error" && i.message.includes("引用的子蓝图不存在")))
  assert.ok(issues.some((i) => i.severity === "error" && i.subgraphId === "sg-a" && i.message.includes("循环递归")))
  assert.ok(issues.some((i) => i.severity === "error" && i.subgraphId === "sg-b" && i.message.includes("缺少「子蓝图输入」")))
})

test("collapseNodesToSubgraph supports collapsing a single node with done + failed + error branches", async () => {
  const { collapseNodesToSubgraph } = await loadSubgraphModule()
  const registry = createRegistry()
  const doc = {
    formatVersion: 1,
    name: "single-node-collapse",
    variables: [],
    nodes: [
      node("start", "flow.start", {}, 0, 0),
      node("req", "net.http", { url: "https://example.test/api" }, 220, 0),
      node("okLog", "debug.log", { label: "成功" }, 460, 0),
      node("errLog", "debug.log", { label: "失败" }, 460, 140),
    ],
    edges: [
      edge("start", "done", "req", "in"),
      edge("req", "done", "okLog", "in"),
      edge("req", "text", "okLog", "value"),
      edge("req", "failed", "errLog", "in"),
      edge("req", "error", "errLog", "value"),
    ],
  }
  const { subgraph, callNode } = collapseNodesToSubgraph(doc, doc, null, ["req"], registry.nodes, portsSdk)
  assert.equal(subgraph.nodes.length, 3)
  assert.ok(doc.edges.some((e) => e.from.nodeId === callNode.id && e.from.pinId === "done" && e.to.nodeId === "okLog"))
  assert.ok(doc.edges.some((e) => e.from.nodeId === callNode.id && e.from.pinId === "failed" && e.to.nodeId === "errLog"))
  assert.ok(doc.edges.some((e) => e.from.nodeId === callNode.id && e.from.pinId === "error" && e.to.nodeId === "errLog"))
  const issues = diagnoseDocument(doc, registry)
  assert.equal(issues.length, 0, "Unexpected diagnostics: " + JSON.stringify(issues))
})
