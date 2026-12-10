"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")
const crypto = require("node:crypto")
const readline = require("node:readline")
const { spawn } = require("node:child_process")
const { createReplaySpillStore, isSpillMarker } = require("../host/replay-spill.cjs")
const { createAesSafeStorage } = require("../tauri/runtime-host.cjs")

const root = path.resolve(__dirname, "..")

test("host/replay-spill deflates oversized replay outputs/snapshots to disk and hydrates transparently", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-spill-test-"))
  try {
    const store = createReplaySpillStore({ dir, thresholdBytes: 256, maxFiles: 10 })

    // Small event passes through inline
    const small = { type: "replay-output", key: "k-small", record: { nodeId: "n1", values: { out: "hi" } } }
    assert.deepEqual(store.deflateEvent(small), small)

    // Large replay-output spills to disk
    const bigText = "X".repeat(2048)
    const bigOutEvt = {
      type: "replay-output",
      key: "k-big",
      record: { nodeId: "n2", typeId: "data.text", version: 1, values: { value: bigText } },
    }
    const deflatedOut = store.deflateEvent(bigOutEvt)
    assert.ok(isSpillMarker(deflatedOut.record, "output"))
    assert.ok(JSON.stringify(deflatedOut).length < 300, "stub should stay tiny")

    // Large replaySnapshot spills inputs/variables/outputValues while keeping lightweight markers
    const nodeEvt = {
      type: "node",
      nodeId: "n2",
      state: {
        phase: "completed",
        replaySnapshot: {
          nodeId: "n2",
          inputs: { text: bigText },
          variables: [{ id: "v1", value: bigText }],
          outputValues: { value: bigText },
          outputNext: "done",
          continuation: { outputs: [deflatedOut.record] },
        },
      },
    }
    const deflatedNode = store.deflateEvent(nodeEvt)
    const stubSnap = deflatedNode.state.replaySnapshot
    assert.ok(typeof stubSnap.__bpSpillSnapshot === "string")
    assert.equal(stubSnap.inputs, undefined)
    assert.ok(isSpillMarker(stubSnap.outputValues, "values"))
    assert.deepEqual(stubSnap.outputValues.keys, ["value"])
    assert.ok(JSON.stringify(deflatedNode).length < 600, "deflated node event must not carry full payload")

    // Hydrate immediately (from pending write buffer, zero race)
    const hydratedImmediate = await store.hydrateNodeRun({ nodeId: "n2", mode: "from", snapshot: stubSnap })
    assert.equal(hydratedImmediate.snapshot.inputs.text, bigText)
    assert.equal(hydratedImmediate.snapshot.outputValues.value, bigText)
    assert.equal(hydratedImmediate.snapshot.continuation.outputs[0].values.value, bigText)

    // Flush to disk and hydrate again from disk
    await store.flush()
    const hydratedDisk = await store.hydrateNodeRun({ nodeId: "n2", mode: "from", snapshot: stubSnap })
    assert.equal(hydratedDisk.snapshot.inputs.text, bigText)
    assert.equal(hydratedDisk.snapshot.outputValues.value, bigText)
    assert.equal(hydratedDisk.snapshot.continuation.outputs[0].values.value, bigText)

    // Hydrate pinned outputs referencing spilled values
    const hydratedPins = await store.hydratePinnedOutputs({
      n2: { nodeId: "n2", typeId: "data.text", version: 1, outputs: stubSnap.outputValues },
    })
    assert.equal(hydratedPins.n2.outputs.value, bigText)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("tauri/runtime-host AES-256-GCM safeStorage encrypts and decrypts secrets", () => {
  const keyHex = crypto.randomBytes(32).toString("hex")
  const storage = createAesSafeStorage(keyHex)
  assert.equal(storage.isEncryptionAvailable(), true)
  const cipher = storage.encryptString("sk-secret-token-12345")
  assert.ok(Buffer.isBuffer(cipher))
  assert.notEqual(cipher.toString("utf8"), "sk-secret-token-12345")
  assert.equal(storage.decryptString(cipher), "sk-secret-token-12345")

  // Different key fails gracefully instead of leaking
  const other = createAesSafeStorage(crypto.randomBytes(32).toString("hex"))
  assert.throws(() => other.decryptString(cipher))
})

test("tauri/runtime-host runs concurrent blueprints on shared event loop with disk-spilled replay", async () => {
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-tauri-rt-"))
  const child = spawn(process.execPath, [path.join(root, "tauri/runtime-host.cjs")], {
    cwd: root,
    stdio: ["pipe", "pipe", "pipe"],
  })

  const pending = new Map()
  const events = []
  let readyResolve
  const readyPromise = new Promise((r) => { readyResolve = r })

  const rl = readline.createInterface({ input: child.stdout })
  rl.on("line", (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    const msg = JSON.parse(trimmed)
    if (msg.kind === "evt") {
      if (msg.event === "runtime:ready") readyResolve(msg.payload)
      events.push(msg)
      return
    }
    if (msg.kind === "res" && pending.has(msg.id)) {
      const entry = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.ok) entry.resolve(msg.result)
      else entry.reject(new Error(msg.error))
    }
  })

  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = crypto.randomUUID()
    pending.set(id, { resolve, reject })
    child.stdin.write(JSON.stringify({ kind: "req", id, method, params }) + "\n")
  })

  try {
    await readyPromise
    const masterKeyHex = crypto.randomBytes(32).toString("hex")
    const initRes = await call("init", { userDataDir, masterKeyHex })
    assert.equal(initRes.ok, true)

    const catalog = await call("catalog")
    assert.ok(catalog && typeof catalog.registry === "object" && Object.keys(catalog.registry).length > 10)

    const settings = await call("settings")
    assert.equal(settings.encryptionAvailable, true)

    const doc = {
      formatVersion: 1,
      name: "并发共享内存测试",
      nodes: [
        { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {} },
        {
          id: "script",
          typeId: "code.script",
          version: 1,
          x: 260,
          y: 0,
          config: {
            mode: "js",
            inputs: [],
            outputs: [{ id: "echo", label: "回显", type: "Text" }],
            code: 'return { echo: "B".repeat(8192) }',
          },
        },
      ],
      edges: [
        { from: { nodeId: "start", pinId: "done" }, to: { nodeId: "script", pinId: "in" } },
      ],
      variables: [],
    }

    const tabId = crypto.randomUUID()
    const runIds = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]
    await Promise.all(runIds.map((id) => call("run", { tabId, doc, id })))

    // Wait for all 3 concurrent runs to finish on the shared event loop
    const deadline = Date.now() + 10000
    while (Date.now() < deadline) {
      const done = runIds.filter((id) =>
        events.some((e) => e.event === "blueprint:event" && e.payload?.runId === id && e.payload?.type === "finished")
      )
      if (done.length === runIds.length) break
      await new Promise((r) => setTimeout(r, 30))
    }

    for (const id of runIds) {
      const fin = events.find((e) => e.event === "blueprint:event" && e.payload?.runId === id && e.payload?.type === "finished")
      assert.ok(fin, "run should finish: " + id)
      assert.equal(fin.payload.phase, "completed", "run failed: " + fin.payload.message)
    }

    // Verify large replay snapshot was spilled to disk instead of stuffed into IPC
    const completedNodeEvt = events.find((e) =>
      e.event === "blueprint:event"
      && e.payload?.runId === runIds[0]
      && e.payload?.type === "node"
      && e.payload?.nodeId === "script"
      && e.payload?.state?.phase === "completed"
    )
    assert.ok(completedNodeEvt, "script node completed event expected")
    assert.ok(
      typeof completedNodeEvt.payload.state.replaySnapshot?.__bpSpillSnapshot === "string",
      "oversized snapshot should be spilled to disk"
    )

    // Replay single node using the spilled stub snapshot — runtime must hydrate from disk seamlessly
    const replayRunId = crypto.randomUUID()
    await call("run", {
      tabId,
      doc,
      id: replayRunId,
      singleNode: {
        nodeId: "script",
        mode: "single",
        subgraphId: "",
        snapshot: completedNodeEvt.payload.state.replaySnapshot,
      },
    })
    const replayDeadline = Date.now() + 8000
    let replayFinished = null
    while (Date.now() < replayDeadline) {
      replayFinished = events.find((e) =>
        e.event === "blueprint:event" && e.payload?.runId === replayRunId && e.payload?.type === "finished"
      )
      if (replayFinished) break
      await new Promise((r) => setTimeout(r, 30))
    }
    assert.ok(replayFinished, "spilled replay run should finish")
    assert.equal(replayFinished.payload.phase, "completed", replayFinished.payload.message)

    await call("shutdown")
  } finally {
    rl.close()
    child.kill()
    await fs.rm(userDataDir, { recursive: true, force: true })
  }
})
