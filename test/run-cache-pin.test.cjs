"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")
const { runBlueprint } = require("../core/engine.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { createServices } = require("../host/services.cjs")
const { createRunCacheStore } = require("../desktop/run-cache.cjs")

const node = (id, typeId, config = {}) => ({ id, typeId, version: 1, x: 0, y: 0, config, custom: [] })
const edge = (from, fromPin, to, toPin) => ({ from: { nodeId: from, pinId: fromPin }, to: { nodeId: to, pinId: toPin } })

test("desktop run-cache store persists atomically, restores by key, and evicts oldest LRU entries", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bpstudio-runcache-test-"))
  try {
    const store = createRunCacheStore({ dir, maxEntries: 2 })
    assert.equal(await store.load("file:a.json"), null)

    const savedA = await store.save("file:a.json", {
      pins: { ag: { nodeId: "ag", typeId: "ai.agent", version: 1, outputs: { response: "cached-a" } } },
      nodeRuns: [{ key: "ag", latest: { phase: "completed" }, history: [] }],
      replayHistory: [],
    })
    assert.equal(savedA, true)
    await store.save("file:b.json", { pins: {}, nodeRuns: [], replayHistory: [] })
    await store.save("file:c.json", { pins: {}, nodeRuns: [], replayHistory: [] })

    assert.equal(await store.load("file:a.json"), null, "oldest entry should be evicted beyond maxEntries")
    const loadedC = await store.load("file:c.json")
    assert.equal(loadedC.key, "file:c.json")

    const files = await fs.readdir(dir)
    assert.ok(!files.some((f) => f.endsWith(".tmp")), "atomic write must leave no temp files")
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("pinnedOutputs skips real execution on normal runs, feeds exact typed outputs downstream, and still allows single-node fresh retry", async () => {
  const registry = createRegistry()
  let agentCalls = 0
  let writtenText = ""
  const services = createServices({
    demo: true,
    agents: {
      async run() {
        agentCalls++
        return { response: "fresh-call-" + agentCalls, json: null, trace: {} }
      },
    },
  })
  services.writeText = async (_file, text) => { writtenText = text }

  const doc = {
    formatVersion: 1,
    name: "pin-demo",
    variables: [],
    nodes: [
      node("start", "flow.start"),
      node("ag", "ai.agent", { prompt: "analyze" }),
      node("write", "file.write", { filename: "out.txt" }),
    ],
    edges: [
      edge("start", "done", "ag", "in"),
      edge("ag", "done", "write", "in"),
      edge("ag", "response", "write", "text"),
    ],
  }

  // First run captures real outputValues in replaySnapshot
  const events1 = []
  await runBlueprint(doc, { registry, services, captureInputs: true, onEvent: (e) => events1.push(e) })
  assert.equal(agentCalls, 1)
  assert.equal(writtenText, "fresh-call-1")
  const agSnap = events1.filter((e) => e.type === "node" && e.nodeId === "ag" && e.state.replaySnapshot).pop().state.replaySnapshot
  assert.equal(agSnap.outputValues.response, "fresh-call-1")

  // Second run with pinnedOutputs skips AI call completely and reuses cached response
  const pinnedOutputs = {
    ag: {
      nodeId: "ag",
      typeId: "ai.agent",
      version: 1,
      outputs: agSnap.outputValues,
      next: agSnap.outputNext,
    },
  }
  writtenText = ""
  const events2 = []
  await runBlueprint(doc, { registry, services, pinnedOutputs, captureInputs: true, onEvent: (e) => events2.push(e) })
  assert.equal(agentCalls, 1, "pinned node must NOT call underlying provider again")
  assert.equal(writtenText, "fresh-call-1")
  assert.ok(events2.some((e) => e.type === "node" && e.nodeId === "ag" && e.state.pinnedHit === true))
  assert.ok(events2.some((e) => e.type === "node-trace" && e.nodeId === "ag" && e.entry.title.includes("Pin")))

  // Explicit single-node run on the pinned node runs fresh so user can refresh it
  await runBlueprint(doc, { registry, services, pinnedOutputs, nodeRun: { nodeId: "ag", mode: "single", snapshot: agSnap } })
  assert.equal(agentCalls, 2, "explicit single-node run should bypass pin and execute fresh")
})

test("from-node replay relaxes pin-granular wiring so newly added pure or cached wires resolve while uncached action wires still error", async () => {
  const registry = createRegistry()
  const logs = []
  const services = createServices({ demo: true })

  const doc = {
    formatVersion: 1,
    name: "relaxed-replay",
    variables: [],
    nodes: [
      node("start", "flow.start"),
      node("read", "file.read", { path: "a.txt" }),
      node("tpl", "text.template", { template: "{{a}}|{{b}}" }),
      node("log", "debug.log", { label: "out" }),
    ],
    edges: [
      edge("start", "done", "read", "in"),
      edge("read", "done", "log", "in"),
      edge("read", "text", "tpl", "a"),
      edge("tpl", "text", "log", "value"),
    ],
  }
  services.readText = async () => "HISTORICAL_A"

  const events1 = []
  await runBlueprint(doc, { registry, services, captureInputs: true, onEvent: (e) => events1.push(e) })
  const logSnap = events1.filter((e) => e.type === "node" && e.nodeId === "log" && e.state.replaySnapshot).pop().state.replaySnapshot

  // Now add a new pure node feeding `b` into `tpl` AND wire a fresh pure node into `log.label`
  doc.nodes.push(node("extraB", "data.text", { text: "NEW_B" }))
  doc.nodes.push(node("newLabel", "data.text", { text: "UPDATED_LABEL" }))
  doc.edges.push(edge("extraB", "text", "tpl", "b"))
  doc.edges.push(edge("newLabel", "text", "log", "label"))

  // Change `log.value` wire to force dynamic evaluation of `tpl` (which reads cached `read.text` + new pure `extraB`)
  doc.edges = doc.edges.filter((e) => !(e.to.nodeId === "log" && e.to.pinId === "value"))
  doc.nodes.push(node("tpl2", "text.template", { template: "[{{a}}+{{b}}]" }))
  doc.edges.push(edge("read", "text", "tpl2", "a"))
  doc.edges.push(edge("extraB", "text", "tpl2", "b"))
  doc.edges.push(edge("tpl2", "text", "log", "value"))

  await runBlueprint(doc, {
    registry,
    services,
    nodeRun: { nodeId: "log", mode: "from", snapshot: logSnap },
    onEvent: (e) => { if (e.type === "log") logs.push(e.message) },
  })
  assert.ok(logs.some((m) => m.includes("UPDATED_LABEL") && m.includes("[HISTORICAL_A+NEW_B]")))

  // Adding a wire from an uncached, never-executed action node should still fail cleanly
  doc.nodes.push(node("neverRan", "file.read", { path: "missing.txt" }))
  doc.edges = doc.edges.filter((e) => !(e.to.nodeId === "log" && e.to.pinId === "label"))
  doc.edges.push(edge("neverRan", "text", "log", "label"))
  await assert.rejects(
    runBlueprint(doc, { registry, services, nodeRun: { nodeId: "log", mode: "from", snapshot: logSnap } }),
    /缺少上游输出/
  )
})
