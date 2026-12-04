"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const { runBlueprint } = require("../core/engine.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { createServices } = require("../host/services.cjs")
const { pin, action, describe } = require("../sdk/node.cjs")

const node = (id, typeId, config = {}) => ({ id, typeId, version: 1, x: 0, y: 0, config, custom: [] })
const edge = (from, fromPin, to, toPin) => ({ from: { nodeId: from, pinId: fromPin }, to: { nodeId: to, pinId: toPin } })

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error("aborted")); return }
    const onAbort = () => { clearTimeout(t); reject(signal.reason ?? new Error("aborted")) }
    const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve() }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

test("flow.parallel runs branches concurrently, supports fail-fast and settle-all, and serializes concurrent pauses", async () => {
  let inflight = 0
  let maxInflight = 0
  let slowAborted = false
  let settledDone = 0

  const probePlugin = {
    group: "ConcTest",
    meta: { id: "conc-test", name: "Concurrency Test", version: "1.0.0", source: "external", namespace: "conctest" },
    nodes: [{
      id: "conctest.work",
      label: "Work",
      mode: "action",
      inputs: [pin("in", "执行", "Exec", true), pin("tag", "标签", "Text")],
      outputs: [pin("done", "完成", "Exec"), pin("out", "结果", "Text")],
      defaults: { ms: 40, fail: false },
      steps: describe(["run"], ["执行"]),
      async run(ctx) {
        const ms = Number(ctx.node.config.ms ?? 40)
        const fail = Boolean(ctx.node.config.fail)
        const tag = String((await ctx.input("tag")) ?? ctx.node.id)
        await ctx.step("run", async () => {
          inflight++
          if (inflight > maxInflight) maxInflight = inflight
          try {
            await sleep(ms, ctx.signal)
            if (fail) throw new Error("boom-" + tag)
            settledDone++
          } catch (err) {
            if (ctx.signal.aborted) slowAborted = true
            throw err
          } finally {
            inflight--
          }
        })
        return action({ out: "ok:" + tag })
      },
    }],
  }

  const registry = createRegistry([probePlugin])
  const services = createServices({ demo: true })

  // 1. Happy path: 3 parallel branches hit maxInflight === 3 and merge outputs before done
  const logs = []
  await runBlueprint({
    formatVersion: 1,
    name: "par-ok",
    variables: [],
    nodes: [
      node("start", "flow.start"),
      node("par", "flow.parallel", { failureMode: "fail-fast" }),
      node("w0", "conctest.work", { ms: 40 }),
      node("w1", "conctest.work", { ms: 40 }),
      node("w2", "conctest.work", { ms: 40 }),
      node("joinLog", "debug.log", { label: "merged" }),
    ],
    edges: [
      edge("start", "done", "par", "in"),
      edge("par", "branch0", "w0", "in"),
      edge("par", "branch1", "w1", "in"),
      edge("par", "branch2", "w2", "in"),
      edge("par", "done", "joinLog", "in"),
      edge("w1", "out", "joinLog", "value"),
    ],
  }, { registry, services, onEvent: (e) => { if (e.type === "log") logs.push(e.message) } })

  assert.equal(maxInflight, 3, "all 3 branches should overlap in parallel")
  assert.ok(logs.some((m) => m.includes("merged") && m.includes("ok:w1")))

  // 2. fail-fast aborts slow sibling and routes to failed branch
  slowAborted = false
  const failLogs = []
  await runBlueprint({
    formatVersion: 1,
    name: "par-failfast",
    variables: [],
    nodes: [
      node("start", "flow.start"),
      node("par", "flow.parallel", { failureMode: "fail-fast" }),
      node("fastFail", "conctest.work", { ms: 15, fail: true }),
      node("slow", "conctest.work", { ms: 400, fail: false }),
      node("errLog", "debug.log", { label: "par-err" }),
    ],
    edges: [
      edge("start", "done", "par", "in"),
      edge("par", "branch0", "fastFail", "in"),
      edge("par", "branch1", "slow", "in"),
      edge("par", "failed", "errLog", "in"),
      edge("par", "error", "errLog", "value"),
    ],
  }, { registry, services, onEvent: (e) => { if (e.type === "log") failLogs.push(e.message) } })

  assert.equal(slowAborted, true, "fail-fast should cancel slow sibling branch")
  assert.ok(failLogs.some((m) => m.includes("par-err") && m.includes("boom-fastFail")))

  // 3. settle-all waits for all branches and collects all errors
  settledDone = 0
  const settleLogs = []
  await runBlueprint({
    formatVersion: 1,
    name: "par-settle",
    variables: [],
    nodes: [
      node("start", "flow.start"),
      node("par", "flow.parallel", { failureMode: "settle-all" }),
      node("f0", "conctest.work", { ms: 10, fail: true }),
      node("ok1", "conctest.work", { ms: 40, fail: false }),
      node("f2", "conctest.work", { ms: 20, fail: true }),
      node("errLog", "debug.log", { label: "settle-err" }),
    ],
    edges: [
      edge("start", "done", "par", "in"),
      edge("par", "branch0", "f0", "in"),
      edge("par", "branch1", "ok1", "in"),
      edge("par", "branch2", "f2", "in"),
      edge("par", "failed", "errLog", "in"),
      edge("par", "error", "errLog", "value"),
    ],
  }, { registry, services, onEvent: (e) => { if (e.type === "log") settleLogs.push(e.message) } })

  assert.equal(settledDone, 1, "settle-all must allow healthy sibling to complete")
  assert.ok(settleLogs.some((m) => m.includes("boom-f0") && m.includes("boom-f2")))

  // 4. Simultaneous pauses in parallel branches serialize cleanly without overlap
  let activePauses = 0
  let maxConcurrentPauses = 0
  const seenPauseNodes = []
  await runBlueprint({
    formatVersion: 1,
    name: "par-pause",
    variables: [],
    nodes: [
      node("start", "flow.start"),
      node("par", "flow.parallel"),
      node("p0", "flow.pause", { note: "check 0" }),
      node("p1", "flow.pause", { note: "check 1" }),
    ],
    edges: [
      edge("start", "done", "par", "in"),
      edge("par", "branch0", "p0", "in"),
      edge("par", "branch1", "p1", "in"),
    ],
  }, {
    registry,
    services,
    async waitForResume(info) {
      activePauses++
      if (activePauses > maxConcurrentPauses) maxConcurrentPauses = activePauses
      seenPauseNodes.push(info.nodeId)
      await sleep(15)
      activePauses--
      return { action: "resume" }
    },
  })
  assert.equal(maxConcurrentPauses, 1, "parallel pauses must be serialized one at a time")
  assert.deepEqual(seenPauseNodes.sort(), ["p0", "p1"])
})

test("flow.foreach supports bounded concurrency, continueOnError isolation, and retrying only failed items", async () => {
  let inflight = 0
  let maxInflight = 0
  const ranItems = []
  let failOddOnFirstPass = true

  const batchPlugin = {
    group: "BatchTest",
    meta: { id: "batch-test", name: "Batch Test", version: "1.0.0", source: "external", namespace: "batchtest" },
    nodes: [{
      id: "batchtest.process",
      label: "ProcessItem",
      mode: "action",
      inputs: [pin("in", "执行", "Exec", true), pin("item", "项目", "Text"), pin("index", "索引", "Number")],
      outputs: [pin("done", "完成", "Exec")],
      steps: describe(["run"], ["处理"]),
      async run(ctx) {
        const item = await ctx.input("item")
        const index = await ctx.input("index")
        await ctx.step("run", async () => {
          inflight++
          if (inflight > maxInflight) maxInflight = inflight
          try {
            await sleep(25, ctx.signal)
            ranItems.push({ index, item })
            if (failOddOnFirstPass && (index === 1 || index === 4)) {
              throw new Error("bad-item-" + item)
            }
          } finally {
            inflight--
          }
        })
        return action()
      },
    }],
  }

  const registry = createRegistry([batchPlugin])
  const services = createServices({ demo: true })
  const doc = {
    formatVersion: 1,
    name: "foreach-batch",
    variables: [],
    nodes: [
      node("start", "flow.start"),
      node("raw", "data.text", { text: "a,b,c,d,e,f" }),
      node("split", "text.split", { separator: "," }),
      node("loop", "flow.foreach", { concurrency: 3, continueOnError: true }),
      node("proc", "batchtest.process"),
      node("doneLog", "debug.log", { label: "failedCount" }),
    ],
    edges: [
      edge("start", "done", "loop", "in"),
      edge("raw", "text", "split", "text"),
      edge("split", "items", "loop", "items"),
      edge("loop", "each", "proc", "in"),
      edge("loop", "item", "proc", "item"),
      edge("loop", "index", "proc", "index"),
      edge("loop", "done", "doneLog", "in"),
      edge("loop", "failedCount", "doneLog", "value"),
    ],
  }

  // Pass 1: concurrency 3, items at indices 1 and 4 fail and are isolated
  const events1 = []
  await runBlueprint(doc, { registry, services, captureInputs: true, onEvent: (e) => events1.push(e) })
  assert.ok(maxInflight >= 2 && maxInflight <= 3, "expected bounded concurrency 2..3, got " + maxInflight)
  assert.equal(ranItems.length, 6)

  const loopFinal1 = events1.filter((e) => e.type === "node" && e.nodeId === "loop" && e.state.phase === "completed").pop()
  assert.deepEqual(loopFinal1.state.batchFailures.failedIndices, [1, 4])
  assert.equal(loopFinal1.state.batchFailures.failedCount, 2)
  assert.deepEqual(loopFinal1.state.replaySnapshot.outputValues.failedItems, ["b", "e"])
  assert.deepEqual(loopFinal1.state.replaySnapshot.outputValues.failedIndices, [1, 4])

  // Pass 2: Retry ONLY failed indices [1, 4] — succeeded items (0, 2, 3, 5) must NOT run again!
  ranItems.length = 0
  failOddOnFirstPass = false
  const events2 = []
  await runBlueprint(doc, {
    registry,
    services,
    captureInputs: true,
    nodeRun: {
      nodeId: "loop",
      mode: "from",
      snapshot: loopFinal1.state.replaySnapshot,
      onlyIndices: loopFinal1.state.batchFailures.failedIndices,
    },
    onEvent: (e) => events2.push(e),
  })

  assert.deepEqual(ranItems.sort((a, b) => a.index - b.index), [
    { index: 1, item: "b" },
    { index: 4, item: "e" },
  ], "only failed items should re-execute with their original indices")
  const loopFinal2 = events2.filter((e) => e.type === "node" && e.nodeId === "loop" && e.state.phase === "completed").pop()
  assert.equal(loopFinal2.state.batchFailures, undefined)
  assert.equal(loopFinal2.state.replaySnapshot.outputValues.failedCount, 0)
})
