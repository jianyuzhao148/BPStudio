"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")
const {
  validateCronExpression,
  matchesCron,
  nextCronTime,
  extractTriggerNodes,
} = require("../sdk/triggers.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { createServices } = require("../host/services.cjs")
const { runGitProcess } = require("../host/engineering-ops.cjs")
const { createTriggerStateStore, createTriggerWatcher } = require("../host/trigger-runner.cjs")
const { diagnoseDocument } = require("../core/diagnostics.cjs")
const { runBlueprint } = require("../core/engine.cjs")

const node = (id, typeId, config = {}) => ({ id, typeId, version: 1, x: 0, y: 0, config, custom: [] })
const edge = (a, out, b, input) => ({ from: { nodeId: a, pinId: out }, to: { nodeId: b, pinId: input } })

test("sdk/triggers parses, validates, matches, and computes next 5-field Cron timestamps", () => {
  assert.equal(validateCronExpression("*/5 * * * *").ok, true)
  assert.equal(validateCronExpression("0 9 * * 1-5").ok, true)
  assert.equal(validateCronExpression("30 14 1,15 * 7").ok, true)
  assert.equal(validateCronExpression("0 9 * *").ok, false)
  assert.equal(validateCronExpression("60 * * * *").ok, false)
  assert.equal(validateCronExpression("*/0 * * * *").ok, false)

  // Monday 2026-12-07 09:00
  const mon9 = new Date(2026, 11, 7, 9, 0, 0)
  // Sunday 2026-12-06 09:00
  const sun9 = new Date(2026, 11, 6, 9, 0, 0)
  assert.equal(matchesCron("0 9 * * 1-5", mon9), true)
  assert.equal(matchesCron("0 9 * * 1-5", sun9), false)
  assert.equal(matchesCron("0 9 * * 7", sun9), true, "7 should match Sunday (0)")

  const next = nextCronTime("*/15 * * * *", new Date(2026, 11, 7, 9, 3, 0))
  assert.equal(next.getHours(), 9)
  assert.equal(next.getMinutes(), 15)
})

test("dual/multi-entry blueprints coexist with flow.start + trigger.git + trigger.cron and validate cleanly", async () => {
  const registry = createRegistry()
  const doc = {
    formatVersion: 1,
    name: "multi-entry",
    variables: [],
    nodes: [
      node("start", "flow.start"),
      node("gitTrig", "trigger.git", { repoDir: ".", branch: "main", watchMode: "remote", intervalSec: 30 }),
      node("cronTrig", "trigger.cron", { mode: "cron", cron: "*/10 * * * *" }),
      node("logManual", "debug.log", { label: "manual" }),
      node("logGit", "debug.log", { label: "git" }),
      node("logCron", "debug.log", { label: "cron" }),
    ],
    edges: [
      edge("start", "done", "logManual", "in"),
      edge("gitTrig", "done", "logGit", "in"),
      edge("gitTrig", "diff", "logGit", "value"),
      edge("cronTrig", "done", "logCron", "in"),
      edge("cronTrig", "schedule", "logCron", "value"),
    ],
  }

  assert.deepEqual(diagnoseDocument(doc, registry), [])
  assert.equal(extractTriggerNodes(doc, registry).length, 2)

  // 1. Default manual run starts from flow.start
  const manualLogs = []
  await runBlueprint(doc, {
    registry,
    services: createServices({ demo: true }),
    onEvent: (e) => { if (e.type === "log") manualLogs.push(e) },
  })
  assert.ok(manualLogs.some((e) => e.nodeId === "logManual"))
  assert.ok(!manualLogs.some((e) => e.nodeId === "logGit"))
  assert.ok(!manualLogs.some((e) => e.nodeId === "logCron"))

  // 2. Triggered run targeting gitTrig executes git branch with injected payload
  const gitLogs = []
  await runBlueprint(doc, {
    registry,
    services: createServices({ demo: true }),
    trigger: {
      nodeId: "gitTrig",
      source: "trigger",
      firedAt: "2026-12-04T12:00:00.000Z",
      payload: {
        branch: "main",
        before: "aaaa1111",
        after: "bbbb2222",
        commits: [{ id: "bbbb2222", subject: "fix: auth" }],
        files: [{ status: "M", path: "src/auth.js" }],
        diff: "+const safe = true",
        summary: "main 更新",
      },
    },
    onEvent: (e) => { if (e.type === "log") gitLogs.push(e) },
  })
  assert.ok(gitLogs.some((e) => e.nodeId === "logGit" && e.message.includes("+const safe = true")))
  assert.ok(!gitLogs.some((e) => e.nodeId === "logManual"))

  // 3. Triggered run targeting cronTrig executes cron branch
  const cronLogs = []
  await runBlueprint(doc, {
    registry,
    services: createServices({ demo: true }),
    trigger: {
      nodeId: "cronTrig",
      source: "trigger",
      firedAt: "2026-12-04T12:10:00.000Z",
      payload: { schedule: "Cron: */10 * * * *", tick: 3 },
    },
    onEvent: (e) => { if (e.type === "log") cronLogs.push(e) },
  })
  assert.ok(cronLogs.some((e) => e.nodeId === "logCron" && e.message.includes("*/10 * * * *")))
  assert.ok(!cronLogs.some((e) => e.nodeId === "logManual"))

  // 4. Trigger-only blueprint (without flow.start) runs manually from trigger node
  const triggerOnlyDoc = {
    formatVersion: 1,
    name: "cron-only",
    variables: [],
    nodes: [
      node("cronTrig", "trigger.cron", { mode: "interval", intervalSec: 60 }),
      node("log", "debug.log", { label: "src" }),
    ],
    edges: [
      edge("cronTrig", "done", "log", "in"),
      edge("cronTrig", "source", "log", "value"),
    ],
  }
  assert.deepEqual(diagnoseDocument(triggerOnlyDoc, registry), [])
  const onlyLogs = []
  await runBlueprint(triggerOnlyDoc, {
    registry,
    services: createServices({ demo: true }),
    onEvent: (e) => { if (e.type === "log") onlyLogs.push(e) },
  })
  assert.ok(onlyLogs.some((e) => e.nodeId === "log" && e.message.includes("manual")))

  // 5. Diagnostics rejects invalid cron, duplicate flow.start, and triggers inside subgraphs
  const badDoc = {
    formatVersion: 1,
    name: "bad-triggers",
    variables: [],
    subgraphs: [{
      id: "sg1",
      name: "Sub",
      inputs: [],
      outputs: [],
      variables: [],
      nodes: [
        node("in", "subgraph.input"),
        node("badTrig", "trigger.cron", { mode: "cron", cron: "bad cron" }),
      ],
      edges: [],
    }],
    nodes: [
      node("s1", "flow.start"),
      node("s2", "flow.start"),
      node("g", "trigger.git", { intervalSec: 2 }),
    ],
    edges: [],
  }
  const issues = diagnoseDocument(badDoc, registry)
  assert.ok(issues.some((i) => i.nodeId === "s2" && i.severity === "error"))
  assert.ok(issues.some((i) => i.nodeId === "g" && i.code === "invalid-interval"))
  assert.ok(issues.some((i) => i.subgraphId === "sg1" && i.nodeId === "badTrig" && i.message.includes("只能放在主蓝图中")))
  assert.ok(issues.some((i) => i.subgraphId === "sg1" && i.code === "invalid-cron"))
})

test("createTriggerWatcher detects real Git remote branch updates read-only, persists state, and respects dirty workspace", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "bpstudio-git-trigger-"))
  const remoteDir = path.join(tmp, "origin.git")
  const devDir = path.join(tmp, "dev")
  const watchDir = path.join(tmp, "watch")
  const stateFile = path.join(tmp, "trigger-state.json")

  try {
    await fs.mkdir(remoteDir, { recursive: true })
    await fs.mkdir(devDir, { recursive: true })
    await runGitProcess(remoteDir, ["init", "--bare", "-b", "main"], 15000)
    await runGitProcess(devDir, ["init", "-b", "main"], 15000)
    await runGitProcess(devDir, ["config", "user.name", "Tester"], 15000)
    await runGitProcess(devDir, ["config", "user.email", "test@example.com"], 15000)
    await fs.writeFile(path.join(devDir, "app.js"), "console.log('v1')\n")
    await runGitProcess(devDir, ["add", "."], 15000)
    await runGitProcess(devDir, ["commit", "-m", "init v1"], 15000)
    await runGitProcess(devDir, ["remote", "add", "origin", remoteDir], 15000)
    await runGitProcess(devDir, ["push", "-u", "origin", "main"], 15000)
    await runGitProcess(tmp, ["clone", remoteDir, watchDir], 15000)

    const registry = createRegistry()
    const doc = {
      formatVersion: 1,
      name: "git-watch-e2e",
      variables: [],
      nodes: [
        node("gitTrig", "trigger.git", { repoDir: ".", branch: "main", watchMode: "remote", intervalSec: 0.15 }),
        node("log", "debug.log", { label: "diff" }),
      ],
      edges: [
        edge("gitTrig", "done", "log", "in"),
        edge("gitTrig", "diff", "log", "value"),
      ],
    }

    const firedEvents = []
    const blueprintLogs = []
    const stateStore = createTriggerStateStore({ file: stateFile })
    const watcher = createTriggerWatcher({
      doc,
      registry,
      watchKey: "e2e-repo",
      workspace: watchDir,
      stateStore,
      minGitIntervalMs: 120,
      onFire: async (event) => {
        firedEvents.push(event)
        await runBlueprint(doc, {
          registry,
          trigger: event,
          services: createServices({ root: watchDir, demo: false }),
          onEvent: (e) => { if (e.type === "log") blueprintLogs.push(e.message) },
        })
      },
    })

    await watcher.start()
    // Wait until initial baseline check persists v1 SHA to stateFile (should NOT fire)
    const baseDeadline = Date.now() + 8000
    while (Date.now() < baseDeadline) {
      try {
        const raw = await fs.readFile(stateFile, "utf8")
        if (raw.includes("lastSha")) break
      } catch {}
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.equal(firedEvents.length, 0, "initial baseline check must not spuriously fire")

    // Leave local uncommitted change in watchDir to prove remote mode stays strictly read-only
    await fs.writeFile(path.join(watchDir, "local-wip.txt"), "do not touch\n")

    // Another developer pushes v2 to origin
    await fs.writeFile(path.join(devDir, "app.js"), "console.log('v2-audit-target')\n")
    await runGitProcess(devDir, ["add", "."], 15000)
    await runGitProcess(devDir, ["commit", "-m", "feat: add v2"], 15000)
    await runGitProcess(devDir, ["push", "origin", "main"], 15000)

    // Wait for watcher to detect remote change and fire blueprint
    const deadline = Date.now() + 5000
    while (firedEvents.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100))
    }
    watcher.stop()

    assert.equal(firedEvents.length, 1, "watcher should fire exactly once for new remote commit")
    assert.equal(firedEvents[0].payload.branch, "main")
    assert.equal(firedEvents[0].payload.commits.length, 1)
    assert.equal(firedEvents[0].payload.commits[0].subject, "feat: add v2")
    assert.equal(firedEvents[0].payload.files[0].path, "app.js")
    assert.match(firedEvents[0].payload.diff, /v2-audit-target/)
    assert.ok(blueprintLogs.some((m) => m.includes("v2-audit-target")))

    // Verify watchDir working tree stayed untouched (still v1 + local-wip.txt intact!)
    assert.equal((await fs.readFile(path.join(watchDir, "app.js"), "utf8")).replace(/\r\n/g, "\n"), "console.log('v1')\n")
    assert.equal((await fs.readFile(path.join(watchDir, "local-wip.txt"), "utf8")).replace(/\r\n/g, "\n"), "do not touch\n")

    // Verify trigger-state.json persisted latest SHA so restart does not re-fire
    const savedState = JSON.parse(await fs.readFile(stateFile, "utf8"))
    const savedEntries = Object.values(savedState)
    assert.equal(savedEntries.length, 1)
    assert.equal(savedEntries[0].lastSha, firedEvents[0].payload.after)
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 })
  }
})

test("createTriggerWatcher fires interval and Cron schedule triggers with busy coalescing", async () => {
  const registry = createRegistry()
  const doc = {
    formatVersion: 1,
    name: "schedule-watch",
    variables: [],
    nodes: [
      node("intervalTrig", "trigger.cron", { mode: "interval", intervalSec: 0.08 }),
      node("cronTrig", "trigger.cron", { mode: "cron", cron: "30 14 * * *" }),
    ],
    edges: [],
  }

  let busy = false
  let now = new Date(2026, 11, 7, 14, 30, 5)
  const fired = []
  const watcher = createTriggerWatcher({
    doc,
    registry,
    minIntervalMs: 60,
    cronPollMs: 60,
    nowFn: () => now,
    isBusy: () => busy,
    onFire: async (event) => {
      fired.push(event)
      if (event.nodeId === "intervalTrig" && fired.filter((e) => e.nodeId === "intervalTrig").length === 1) {
        busy = true
      }
    },
  })

  await watcher.start()
  await new Promise((r) => setTimeout(r, 320))
  // While busy, cron fired or queued; verify cron only matches once for minute 14:30
  busy = false
  await watcher.notifyIdle()
  await new Promise((r) => setTimeout(r, 120))
  watcher.stop()

  const intervalFires = fired.filter((e) => e.nodeId === "intervalTrig")
  const cronFires = fired.filter((e) => e.nodeId === "cronTrig")
  assert.ok(intervalFires.length >= 2, "interval trigger should fire multiple ticks and drain queued tick when idle")
  assert.equal(cronFires.length, 1, "cron trigger must fire strictly once per matching minute")
  assert.equal(cronFires[0].payload.tick, 1)
})

test("createTriggerWatcher supports custom external trigger drivers via plugin.triggers and cleans up on stop", async () => {
  let cleanedUp = false
  let triggerPush = null
  const customPlugin = {
    group: "自定义触发",
    meta: { id: "ext-webhook", name: "Webhook 扩展", version: "1.0.0", source: "external", namespace: "webhook", permissions: [] },
    nodes: [{
      id: "webhook.incoming",
      label: "模拟 Webhook 触发器",
      mode: "action",
      entry: true,
      trigger: { kind: "mock-webhook" },
      outputs: [
        { id: "done", label: "触发", type: "Exec" },
        { id: "body", label: "报文", type: "Text" },
      ],
      defaults: { topic: "orders" },
      async run(ctx) {
        return { next: "done", outputs: { body: String(ctx.trigger?.payload?.body ?? "") } }
      },
    }],
    triggers: {
      "mock-webhook"(item, { fire }) {
        triggerPush = (body) => fire({ body, topic: item.config.topic })
        return () => { cleanedUp = true }
      },
    },
  }
  const registry = createRegistry([customPlugin], { isolateExternal: true })
  const doc = {
    formatVersion: 1,
    name: "custom-driver-test",
    variables: [],
    nodes: [
      node("wh", "webhook.incoming", { topic: "payments" }),
      node("log", "debug.log", { label: "wh" }),
    ],
    edges: [
      edge("wh", "done", "log", "in"),
      edge("wh", "body", "log", "value"),
    ],
  }

  const receivedLogs = []
  const watcher = createTriggerWatcher({
    doc,
    registry,
    onFire: async (event) => {
      await runBlueprint(doc, {
        registry,
        trigger: event,
        services: createServices({ demo: true }),
        onEvent: (e) => { if (e.type === "log") receivedLogs.push(e.message) },
      })
    },
  })
  await watcher.start()
  assert.equal(typeof triggerPush, "function")
  await triggerPush("order#9527")
  watcher.stop()

  assert.equal(cleanedUp, true)
  assert.ok(receivedLogs.some((m) => m.includes("order#9527")))
})
