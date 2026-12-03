"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const { createRegistry } = require("../host/bootstrap.cjs")
const { compileDocument } = require("../core/document.cjs")
const { runBlueprint } = require("../core/engine.cjs")
const { resolvePorts } = require("../sdk/ports.js")

test("pinLabels overrides built-in port display names without breaking pinId edges or execution", async () => {
  const registry = createRegistry()
  const doc = {
    formatVersion: 1,
    name: "引脚重命名测试",
    variables: [{ id: "v1", name: "消息", type: "Text", defaultValue: "init" }],
    nodes: [
      { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {}, custom: [] },
      {
        id: "txt",
        typeId: "data.text",
        version: 1,
        x: 0,
        y: 120,
        config: { text: "hello" },
        custom: [],
        pinLabels: { out: { text: "问候语" } },
      },
      {
        id: "set",
        typeId: "data.variable.set",
        version: 1,
        x: 240,
        y: 0,
        config: { variableId: "v1" },
        custom: [],
        pinLabels: {
          in: { value: "新输入值" },
          out: { value: "新输出值", done: "继续" },
        },
      },
    ],
    edges: [
      { from: { nodeId: "start", pinId: "done" }, to: { nodeId: "set", pinId: "in" } },
      { from: { nodeId: "txt", pinId: "text" }, to: { nodeId: "set", pinId: "value" } },
    ],
  }

  const compiled = compileDocument(doc, registry)
  const indexedSet = compiled.nodes.get("set")
  assert.equal(indexedSet.ports.in.find((p) => p.id === "value")?.label, "新输入值")
  assert.equal(indexedSet.ports.out.find((p) => p.id === "value")?.label, "新输出值")
  assert.equal(indexedSet.ports.out.find((p) => p.id === "done")?.label, "继续")
  assert.equal(compiled.nodes.get("txt").ports.out.find((p) => p.id === "text")?.label, "问候语")

  // Historical nodes without pinLabels resolve default labels cleanly
  const plainPorts = resolvePorts({ ...indexedSet.node, pinLabels: undefined }, indexedSet.spec, compiled.variables.get("v1"))
  assert.equal(plainPorts.in.find((p) => p.id === "value")?.label, "值")
  assert.equal(plainPorts.out.find((p) => p.id === "value")?.label, "值")

  // Execution still works seamlessly with overridden pinLabels
  const events = []
  const res = await runBlueprint(doc, { registry, onEvent: (event) => events.push(event) })
  assert.deepEqual(res.failures, [])
  const setDone = events.find((e) => e.type === "node" && e.nodeId === "set" && e.state?.phase === "completed")
  assert.ok(setDone)
  assert.equal(setDone.state?.outputs?.value, "hello")

  // Invalid pinLabels structures are rejected
  const badSide = structuredClone(doc)
  badSide.nodes[0].pinLabels = { bogus: { done: "x" } }
  assert.throws(() => compileDocument(badSide, registry), /节点坐标、配置或 ID 无效/)

  const badVal = structuredClone(doc)
  badVal.nodes[0].pinLabels = { out: { done: 123 } }
  assert.throws(() => compileDocument(badVal, registry), /节点坐标、配置或 ID 无效/)
})
