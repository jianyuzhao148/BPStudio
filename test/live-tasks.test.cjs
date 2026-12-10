"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const { spawn } = require("node:child_process")
const fs = require("node:fs/promises")
const http = require("node:http")
const os = require("node:os")
const path = require("node:path")
const { sanitizeLiveTask, liveTaskSourceLabel, isLocalhostOrigin } = require("../sdk/live-tasks.cjs")
const { createLiveTaskStore, createLiveTasksHttpHandler } = require("../host/live-tasks.cjs")
const { createDesktopLiveSync } = require("../desktop/live-sync.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")

const ROOT = path.resolve(__dirname, "..")

async function waitFor(fn, timeoutMs = 8000, stepMs = 80) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await fn()
    if (value) return value
    await new Promise((r) => setTimeout(r, stepMs))
  }
  return null
}

test("sdk/live-tasks validates task records, source labels and localhost origins", () => {
  assert.equal(liveTaskSourceLabel("desktop"), "桌面端")
  assert.equal(liveTaskSourceLabel("cli"), "CLI")
  assert.equal(liveTaskSourceLabel("web"), "Web")
  assert.equal(isLocalhostOrigin("http://127.0.0.1:45199"), true)
  assert.equal(isLocalhostOrigin("http://localhost:3000"), true)
  assert.equal(isLocalhostOrigin("https://evil.example.com"), false)

  assert.equal(sanitizeLiveTask({ id: "../escape", kind: "running", source: "cli", originId: "o1" }), null)
  const task = sanitizeLiveTask({
    id: "run:abc-1",
    kind: "running",
    source: "cli",
    originId: "origin-1",
    name: "测试流程",
    progress: 140,
    activeNodeIds: ["n1"],
  })
  assert.equal(task.id, "run:abc-1")
  assert.equal(task.progress, 100)
  assert.deepEqual(task.activeNodeIds, ["n1"])
})

test("host/live-tasks syncs cross-process tasks, cleans stale/dead entries, and delivers remote stop", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-live-tasks-"))
  const storeA = createLiveTaskStore({ dir, source: "cli" })
  const stoppedIds = []
  const storeB = createLiveTaskStore({
    dir,
    source: "desktop",
    onStopRequested: (entry) => { stoppedIds.push(entry.id) },
  })
  t.after(async () => {
    await storeA.dispose()
    await storeB.dispose()
    await fs.rm(dir, { recursive: true, force: true })
  })

  await storeB.upsert({
    id: "run:desktop-1",
    kind: "running",
    runId: "desktop-1",
    name: "桌面任务",
    statusText: "执行中 · 步骤 A",
    progress: 40,
  })
  const visibleFromA = await storeA.list({ excludeOriginId: storeA.originId })
  assert.equal(visibleFromA.length, 1)
  assert.equal(visibleFromA[0].id, "run:desktop-1")
  assert.equal(visibleFromA[0].source, "desktop")

  // Request stop from A and verify B receives it
  const requested = await storeA.requestStop("run:desktop-1")
  assert.equal(requested, true)
  await storeB.tickOwned()
  assert.deepEqual(stoppedIds, ["run:desktop-1"])

  // Stale heartbeat task gets cleaned automatically
  const stalePath = path.join(dir, "stale-task.json")
  await fs.writeFile(stalePath, JSON.stringify({
    version: 1,
    id: "web:stale-1",
    kind: "running",
    source: "web",
    originId: "gone-tab",
    name: "已关闭标签任务",
    startedAt: Date.now() - 60000,
    updatedAt: Date.now() - 60000,
    heartbeatAt: Date.now() - 60000,
  }), "utf8")
  const afterClean = await storeA.list({ excludeOriginId: storeA.originId })
  assert.equal(afterClean.some((item) => item.id === "web:stale-1"), false)
})

test("live-tasks HTTP bridge supports Web upsert/poll/stop and rejects non-localhost origins", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-live-http-"))
  const store = createLiveTaskStore({ dir, source: "desktop" })
  const handler = createLiveTasksHttpHandler(store, { allowLocalhostCors: true })
  const server = http.createServer((req, res) => {
    void handler(req, res).then((ok) => { if (!ok) res.writeHead(404).end() })
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address()
  const base = "http://127.0.0.1:" + port

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve))
    await store.dispose()
    await fs.rm(dir, { recursive: true, force: true })
  })

  // Foreign origin is rejected
  const blocked = await fetch(base + "/api/live-tasks", {
    headers: { Origin: "https://attacker.example" },
  })
  assert.equal(blocked.status, 403)

  // Web upserts a task
  const webOrigin = "web-origin-1"
  const upRes = await fetch(base + "/api/live-tasks/upsert", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:45199" },
    body: JSON.stringify({
      task: {
        id: "run:web-1",
        kind: "running",
        source: "web",
        originId: webOrigin,
        runId: "web-1",
        name: "浏览器蓝图",
        statusText: "执行中",
        progress: 25,
      },
    }),
  })
  assert.equal(upRes.status, 200)

  // Desktop sees the Web task
  const fromDesktop = await store.list({ excludeOriginId: store.originId })
  assert.equal(fromDesktop.length, 1)
  assert.equal(fromDesktop[0].source, "web")
  assert.equal(fromDesktop[0].name, "浏览器蓝图")

  // Desktop requests stop -> Web poll picks up stopIds
  await store.requestStop("run:web-1")
  const pollRes = await fetch(base + "/api/live-tasks?originId=" + encodeURIComponent(webOrigin), {
    headers: { Origin: "http://127.0.0.1:45199" },
  })
  const pollData = await pollRes.json()
  assert.equal(pollData.ok, true)
  assert.deepEqual(pollData.stopIds, ["run:web-1"])

  // Second poll does not repeat consumed stopId
  const pollRes2 = await fetch(base + "/api/live-tasks?originId=" + encodeURIComponent(webOrigin))
  const pollData2 = await pollRes2.json()
  assert.deepEqual(pollData2.stopIds, [])
})

test("desktop live-sync publishes runs/watchers and discovers external CLI tasks", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-desktop-sync-"))
  const registry = createRegistry()
  const stoppedRuns = []
  let seenExternal = []
  const sync = createDesktopLiveSync({
    dir,
    syncPort: 0,
    onExternalTasks: (tasks) => { seenExternal = tasks },
    onRemoteStopRun: (runId) => { stoppedRuns.push(runId) },
  })
  const cliStore = createLiveTaskStore({ dir, source: "cli" })

  t.after(async () => {
    await sync.dispose()
    await cliStore.dispose()
    await fs.rm(dir, { recursive: true, force: true })
  })

  sync.start()
  const doc = {
    formatVersion: 1,
    name: "桌面同步蓝图",
    nodes: [
      { id: "start", typeId: "flow.start", x: 0, y: 0, config: {} },
      { id: "delay", typeId: "flow.delay", x: 240, y: 0, config: { ms: 5000 } },
    ],
    edges: [{ from: { nodeId: "start", pinId: "next" }, to: { nodeId: "delay", pinId: "exec" } }],
  }
  sync.publishRunStart({ runId: "r-desk-1", tabId: "t-1", doc, registry, file: "F:/demo.bp.js" })
  sync.publishRunEvent("r-desk-1", { type: "node", nodeId: "delay", phase: "running", steps: [{ label: "等待" }], active: 0 })

  const visibleFromCli = await waitFor(async () => {
    const list = await cliStore.list({ excludeOriginId: cliStore.originId })
    return list.find((item) => item.id === "run:r-desk-1")
  }, 3000)
  assert.ok(visibleFromCli)
  assert.equal(visibleFromCli.source, "desktop")
  assert.equal(visibleFromCli.name, "桌面同步蓝图")

  // CLI publishes a task -> Desktop sees it
  await cliStore.upsert({
    id: "run:cli-ext-1",
    kind: "running",
    runId: "cli-ext-1",
    name: "CLI 后台任务",
    statusText: "执行中 · 节点 1",
    progress: 50,
  })
  await sync.refreshExternal()
  assert.equal(seenExternal.some((item) => item.id === "run:cli-ext-1" && item.source === "cli"), true)

  // CLI requests stop on desktop run -> Desktop callback fires
  await cliStore.requestStop("run:r-desk-1")
  const stopped = await waitFor(() => stoppedRuns.includes("r-desk-1"), 4000)
  assert.equal(stopped, true)
})

test("CLI run publishes a live task visible to other platforms and honors remote stop", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-cli-live-"))
  const bpFile = path.join(dir, "slow-cli.bp.js")
  await fs.writeFile(bpFile, [
    'workflow("CLI 实时同步测试", (bp) => {',
    '  bp.delay("等待测试", { ms: 15000 })',
    '})',
    '',
  ].join("\n"), "utf8")

  const observer = createLiveTaskStore({ dir, source: "desktop" })
  const child = spawn(process.execPath, [path.join(ROOT, "cli.cjs"), "run", bpFile], {
    cwd: ROOT,
    env: { ...process.env, BP_STUDIO_LIVE_TASKS_DIR: dir },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let exited = false
  const exitPromise = new Promise((resolve) => {
    child.once("exit", (code) => {
      exited = true
      resolve(code)
    })
  })

  t.after(async () => {
    if (!exited) {
      try { child.kill() } catch {}
      await exitPromise.catch(() => {})
    }
    await observer.dispose()
    await fs.rm(dir, { recursive: true, force: true })
  })

  // Wait until CLI publishes its running task
  const task = await waitFor(async () => {
    const list = await observer.list({ excludeOriginId: observer.originId })
    return list.find((item) => item.source === "cli" && item.kind === "running" && item.name === "CLI 实时同步测试")
  }, 6000)
  assert.ok(task, "CLI 运行任务应出现在跨端实时任务注册表中")
  assert.equal(task.preview?.nodeCount, 2)

  // Send remote stop from Desktop/Web observer
  const ok = await observer.requestStop(task.id)
  assert.equal(ok, true)

  const exitCode = await Promise.race([
    exitPromise,
    new Promise((resolve) => setTimeout(() => resolve("timeout"), 6000)),
  ])
  assert.notEqual(exitCode, "timeout", "CLI 收到跨端停止信号后应及时中止退出")

  // Verify live task cleaned up on exit
  const remaining = await observer.list({ excludeOriginId: observer.originId })
  assert.equal(remaining.some((item) => item.id === task.id), false)
})
