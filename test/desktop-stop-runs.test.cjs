"use strict"
const test = require("node:test")
const assert = require("node:assert/strict")
const { EventEmitter } = require("node:events")
const { stopRuns } = require("../desktop/stop-runs.cjs")

test("exit cancels every worker and only terminates workers still alive after the grace period", async () => {
  const messages = []
  const workers = ["cooperative", "stalled"].map((name) => {
    const worker = new EventEmitter()
    worker.postMessage = (message) => {
      messages.push([name, message])
      if (name === "cooperative") queueMicrotask(() => worker.emit("exit", 0))
    }
    worker.terminate = () => messages.push([name, "terminate"])
    return worker
  })
  await stopRuns(workers, 10)
  assert.deepEqual(messages, [["cooperative", "cancel"], ["stalled", "cancel"], ["stalled", "terminate"]])
  for (const worker of workers) assert.equal(worker.listenerCount("exit"), 0)
})
