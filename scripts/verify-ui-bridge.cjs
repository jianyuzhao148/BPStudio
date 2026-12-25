"use strict"
const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { execFileSync, spawn, spawnSync } = require("node:child_process")
const { pathToFileURL } = require("node:url")
const { build: esbuild } = require("esbuild")

const root = path.resolve(__dirname, "..")

async function importTsModule(relPath, outDir) {
  const outName = relPath.replace(/[^a-zA-Z0-9_-]+/g, "_") + ".mjs"
  const outFile = path.join(outDir, outName)
  await esbuild({
    entryPoints: [path.join(root, relPath)],
    outfile: outFile,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "es2022",
  })
  return import(pathToFileURL(outFile).href)
}
const isWin = process.platform === "win32"
const binName = isWin ? "bp.exe" : "bp"

function findBpBinary() {
  for (const profile of ["release", "debug"]) {
    const cand = path.join(root, "target", profile, binName)
    if (fs.existsSync(cand)) return cand
  }
  throw new Error("未找到 bp 二进制，请先运行 `cargo build -p bp-cli`")
}

async function rpc(baseUrl, method, params = {}) {
  const res = await fetch(`${baseUrl}/api/bp-rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ method, params }),
  })
  assert.equal(res.status, 200, `RPC ${method} HTTP status`)
  const data = await res.json()
  assert.equal(data.ok, true, `RPC ${method} failed: ${data.error}`)
  return data.result
}

// Exercise the renderer caches through the real bridge, with an unchanged
// parent document and an external file that is edited, removed and restored.
async function verifyExternalAudit(bpBin, baseUrl, dir, tabId) {
  const { installGraphView } = await importTsModule("renderer/src/graph-view.ts", dir)
  const { fileAuditPreview } = await importTsModule("renderer/src/inspector-fields.ts", dir)
  const child = path.join(dir, "child.bp")
  const write = 'export default workflow("Child", (bp) => { bp.writeText("Save", {filename:"uncreated/../../outside.txt", text:"test"}) })'
  const pause = 'export default workflow("Child", (bp) => { bp.pause("Check", {note:"test"}) })'
  fs.writeFileSync(child, write)
  const call = { id: "external", typeId: "flow.call-blueprint", config: { path: "child.bp" } }
  const inner = { id: "inner", name: "Inner", nodes: [call, { id: "path", typeId: "data.text" }], edges: [] }
  const doc = { formatVersion: 1, nodes: [
    { id: "call", typeId: "flow.subgraph", config: { subgraphId: "inner" } },
  ], edges: [], subgraphs: [inner] }
  const tab = { id: tabId, graph: doc, file: path.join(dir, "parent.bp"), watchState: { watching: true } }
  const pending = []
  const flush = async () => { while (pending.length) await Promise.all(pending.splice(0)) }
  let renders = 0
  let previews = 0
  const store = {
    activeTab: tab, tabs: [tab], doc, graph: doc, activeView: "editor",
    onGraphPortsChanged: () => { renders++ },
    bridge: { graphPorts(doc, subgraphId, tabId, snapshotFile) {
      const result = rpc(baseUrl, "graph-ports", { doc, subgraphId, tabId, snapshotFile })
      pending.push(result)
      return result
    } },
  }
  installGraphView(store)
  const preview = () => store.previewAudit(tab, () => { previews++ })
  store.refreshGraphPorts()
  preview()
  await flush()
  assert.deepEqual(preview(), store.graphAuditSummary())
  assert.equal(preview().riskCounts.sideEffect, 1)
  assert.equal(store.graphAudit().call.sources[0].fileTarget.outsideBlueprintDir, true)
  assert.match(preview().riskSources["side-effect"][0], /蓝图目录外.*outside.txt/)
  assert.match(fileAuditPreview(store, doc.nodes[0]), /可能覆盖.*蓝图目录外.*outside.txt/)
  const parent = path.join(dir, "parent.bp")
  fs.writeFileSync(parent, 'export default workflow("Parent", (bp) => { bp.callBlueprint("Child", {path:"child.bp"}) })')
  const cli = JSON.parse(execFileSync(bpBin, ["inspect", parent, "--json", "--no-default-plugins"]))
  const callMcp = (name, options = {}) => {
    const request = { jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name, arguments: { file: parent, includeDefaultPlugins: false, ...options } } }
    return JSON.parse(execFileSync(bpBin, ["mcp", "--no-default-plugins"], {
      input: JSON.stringify(request) + "\n", timeout: 15000,
    })).result.structuredContent
  }
  const mcp = callMcp("bp_inspect")
  assert.equal(fs.existsSync(path.join(dir, "uncreated")), false)
  assert.deepEqual(cli.nodes, mcp.nodes)
  const external = cli.nodes.find((n) => n.typeId === "flow.call-blueprint")
  assert.deepEqual(external.auditSources[0].fileTarget, store.graphAudit().call.sources[0].fileTarget)
  const refreshBoth = async () => {
    for (const view of ["editor", "dashboard"]) {
      store.activeView = view
      store.refreshExternalAudits()
      store.refreshExternalAudits()
      assert.equal(pending.length, 1, "overlapping refreshes must coalesce")
      await flush()
    }
    assert.deepEqual(preview(), store.graphAuditSummary())
  }
  await refreshBoth()
  assert.deepEqual([renders, previews], [1, 1], "unchanged audits must not redraw the canvas")
  fs.writeFileSync(child, pause)
  await refreshBoth()
  assert.equal(preview().riskCounts.gate, 1)
  assert.equal(fileAuditPreview(store, doc.nodes[0]), "")
  fs.writeFileSync(child, 'export default workflow("Pure", (bp) => {})')
  await refreshBoth()
  assert.equal(preview().riskCounts.pure, 1)
  fs.writeFileSync(child, write)
  await refreshBoth()
  assert.equal(preview().riskCounts.sideEffect, 1)
  fs.writeFileSync(child, "unfinished")
  await refreshBoth()
  assert.equal(preview().riskCounts.unknown, 1)
  fs.unlinkSync(child)
  await refreshBoth()
  assert.equal(preview().riskCounts.unknown, 1)
  fs.writeFileSync(child, write)
  await refreshBoth()
  assert.equal(preview().riskCounts.sideEffect, 1)

  // A wire overrides the configured path even inside a collapsed subgraph.
  inner.edges.push({ from: { nodeId: "path", pinId: "text" }, to: { nodeId: "external", pinId: "path" } })
  store.refreshGraphPorts()
  assert.equal(preview(), undefined)
  await flush()
  assert.deepEqual(store.graphAudit().call.tiers, ["unknown"])
  assert.equal(preview().riskCounts.unknown, 1)
  store.refreshExternalAudits()
  assert.equal(pending.length, 0, "dynamic calls have no static child file to poll")
  inner.edges.length = 0
  store.refreshGraphPorts()
  preview()
  await flush()
  assert.equal(preview().riskCounts.sideEffect, 1)

  // A child replay must not read the same-named file next to the parent.
  fs.mkdirSync(path.join(dir, "nested"))
  fs.writeFileSync(path.join(dir, "nested", "child.bp"), pause)
  store.activeChildRun = { targetKind: "blueprint", file: path.join(dir, "nested", "replay.bp"), graphSnapshot: doc }
  store.refreshGraphPorts()
  await flush()
  assert.deepEqual(store.graphAudit().call.tiers, ["gate"])

  // Keep the parent node selectable while reporting the whole nested path.
  fs.writeFileSync(child, 'export default workflow("Nested", (bp) => { bp.callBlueprint("Missing", {path:"missing.bp"}) })')
  const checked = spawnSync(bpBin, ["diagnose", parent, "--strict", "--json", "--no-default-plugins"], {
    timeout: 15000, encoding: "utf8",
  })
  assert.equal(checked.status, 1, checked.stderr)
  const cliIssues = JSON.parse(checked.stdout).issues
  const mcpIssues = callMcp("bp_diagnose", { strict: true }).issues
  assert.deepEqual(mcpIssues, cliIssues)
  assert.ok(cliIssues.some((i) => i.severity === "error" && /child\.bp.*missing\.bp/.test(i.message)))
  const webIssues = await rpc(baseUrl, "diagnose", { tabId, doc })
  assert.ok(webIssues.some((i) => i.nodeId === "external" && i.subgraphId === "inner" &&
    i.code === "blueprint-path-invalid" && /child\.bp.*missing\.bp/.test(i.message)))

  // A typo must not inherit the parent host's explicit approval.
  fs.writeFileSync(child, pause)
  fs.writeFileSync(parent, `export default workflow("Parent", (bp) => {
    bp.writeText("Before", {filename:"before.txt", text:"unexpected"})
    bp.callBlueprint("Child", {path:"child.bp", pausePolicy:"rejcet"})
  })`)
  const invalid = callMcp("bp_run", { pausePolicy: "approve" })
  assert.equal(invalid.ok, false)
  assert.match(invalid.error, /pausePolicy/)
  assert.deepEqual(invalid.trace.completedNodeIds, [])
  assert.equal(fs.existsSync(path.join(dir, "before.txt")), false)
  call.config.pausePolicy = "rejcet"
  const gateIssues = await rpc(baseUrl, "diagnose", { tabId, doc })
  assert.ok(gateIssues.some((i) => i.nodeId === "external" && i.code === "invalid-pause-policy"))
  delete call.config.pausePolicy

  // The open document can be newer than the file on disk.
  call.config.path = "variables.bp"
  const self = await rpc(baseUrl, "graph-ports", { tabId, doc })
  assert.deepEqual(self.audit.call.tiers, ["unknown"])
  assert.ok((await rpc(baseUrl, "diagnose", { tabId, doc })).some((i) => /循环调用/.test(i.message)))
}

async function verifyEvolution(bpBin, baseUrl, dir) {
  const examples = path.join(root, "fixtures", "evolution")
  const filePath = path.join(dir, "worker.bp")
  fs.copyFileSync(path.join(examples, "worker.bp"), filePath)
  const tabId = "evolution-test"
  const task = "bridge"
  const call = request => rpc(baseUrl, "evolution", { tabId, task, request })
  await rpc(baseUrl, "open-blueprint-path", { tabId, filePath })
  assert.equal(await call({ action: "tree" }), null)
  const suite = JSON.parse(fs.readFileSync(path.join(examples, "worker.bp-test.json"), "utf8"))
  const baseline = await call({ action: "init", goal: "文本清理", suite, budget: 4, timeoutMs: 10000 })
  assert.equal(baseline.task.versions[0].score, 1)
  const source = fs.readFileSync(path.join(examples, "researcher.bp"), "utf8")
  await call({ action: "submit", role: "researcher", source, note: "比较两条路线" })
  const first = await call({ action: "step", researcher: "r0" })
  assert.deepEqual(first.added, ["w1", "w2"])
  const next = JSON.parse(execFileSync(bpBin, [
    "evolve", "step", filePath, "--task", task, "--researcher", "r0", "--parent", "w2", "--json",
  ], { encoding: "utf8" }))
  assert.equal(next.task.best, "w3")
  const restored = await call({ action: "tree" })
  assert.deepEqual(restored.task, next.task)
  assert.equal(restored.remaining, 0)
  assert.equal((await call({ action: "source", version: "r0" })).source, source)
  const full = request => rpc(baseUrl, "evolution", { tabId, task: "full", request: { ...request, fullResearcher: true } })
  const proof = path.join(dir, "rsi-proof.json")
  const native = source.replace("const plan =", 'bp.writeJson("记录研究上下文", { path: "rsi-proof.json", document: input.context })\n  const plan =')
  await full({ action: "init", goal: "完整研究员", suite, budget: 4, timeoutMs: 10000 })
  await full({ action: "submit", role: "researcher", source: native, note: "项目内写入" })
  assert.equal(fs.existsSync(proof), false)
  assert.equal((await full({ action: "step", researcher: "r0" })).task.best, "w1")
  const context = JSON.parse(fs.readFileSync(proof, "utf8"))
  assert.equal(context.goal, "完整研究员")
  assert.deepEqual(context.trainingInputs[0].inputs, suite.cases[0].inputs)
  assert.equal(context.trainingInputs[0].expected, undefined)
  const search = request => rpc(baseUrl, "evolution", { tabId, task: "search", request })
  await search({ action: "init", goal: "自动比较", suite, budget: 4, timeoutMs: 10000 })
  await search({ action: "submit", role: "researcher", source, note: "比较两条路线" })
  const result = await search({ action: "explore", researcher: "r0", maxRequests: 10 })
  assert.equal(result.task.best, "w3")
  assert.equal(result.task.explorations[0].state, "perfect")
  assert.equal(result.task.explorations[0].history[1].parent, "w1")
  assert.equal(result.task.explorations[0].maxRequests, 10)
  assert.deepEqual((await search({ action: "tree" })).task, result.task)
  const league = request => rpc(baseUrl, "evolution", { tabId, task: "league", request })
  await league({ action: "init", goal: "研究员自改", suite, budget: 6, timeoutMs: 10000 })
  const planner = fs.readFileSync(path.join(examples, "self-researcher.bp"), "utf8")
  const holdout = JSON.parse(fs.readFileSync(path.join(examples, "worker.holdout.json"), "utf8"))
  await league({ action: "submit", role: "researcher", source: planner, note: "演化策略" })
  const competition = await league({
    action: "compete", researchers: ["r0"], parent: "w0", generations: 2, repeats: 2,
    mutations: 1, width: 1, rounds: 1, maxRequests: 12, holdout,
  })
  assert.equal(competition.task.champion, "r2")
  assert.equal(competition.task.best, "w0")
  assert.deepEqual(competition.task.competitions[0].history.map(g => g.winner), ["r1", "r2"])
  const selected = await league({ action: "explore" })
  assert.equal(selected.task.explorations[0].researcher, "r2")
  assert.equal(selected.task.versions.at(-1).score, 4)
}

// Use the same editor RPC for an unbound tab and an unsaved edit. Keep the
// model and its credentials local to this regression, even on a configured PC.
async function verifyAutoEvolution(baseUrl, dir) {
  const filePath = path.join(dir, "worker.bp")
  const source = fs.readFileSync(filePath, "utf8")
  const example = (text, clean) => ({ name: text, inputs: { text }, expect: { outputs: { clean } } })
  const replies = {
    plan: { inputs: { text: "Text" }, outputs: { clean: "Text" }, cases: [example("  hello ", "hello"), example("WORLD", "world")] },
    build: { note: "normalize", source: source.replace("text.trim()", "text.trim().toLowerCase()") },
    transfer: { goal: "规范另一个标签", case: example(" New ", "new") },
  }
  const server = require("node:http").createServer(async (req, res) => {
    let data = ""
    req.setEncoding("utf8")
    for await (const chunk of req) data += chunk
    const prompt = JSON.parse(data).messages.at(-1).content
    const { stage } = JSON.parse(prompt.split("上下文数据:\n")[1])
    const message = { role: "assistant", content: JSON.stringify(replies[stage]) }
    res.setHeader("content-type", "application/json")
    res.end(JSON.stringify({ choices: [{ message }] }))
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  try {
    const endpoint = "http://127.0.0.1:" + server.address().port + "/v1/chat/completions"
    fs.writeFileSync(path.join(dir, "service-settings.json"), JSON.stringify({
      providers: { custom: { model: "auto-test", authMode: "api-key", endpoint } }
    }))
    const call = (tabId, request) => rpc(baseUrl, "evolution", { task: "", tabId, request })
    const models = await call("blank", { action: "autoOptions" })
    assert.ok(models.some(m => m.provider === "custom" && m.model === "auto-test"))
    assert.ok(!JSON.stringify(models).includes("local-ui-test-key"))
    const { doc } = await rpc(baseUrl, "open-blueprint-path", { tabId: "evolution-test", filePath })
    doc.name = "unsaved-edit"
    const empty = { ...doc, nodes: doc.nodes.filter(n => n.typeId === "flow.start"), edges: [], inputs: [], outputs: [] }
    for (const [tabId, snapshot, origin] of [["blank", empty, "blank"], ["evolution-test", doc, "existing"]]) {
      const report = await call(tabId, { action: "auto", run: require("node:crypto").randomUUID(),
        goal: "去掉两端空白，转成小写", provider: "custom", snapshot })
      assert.equal(report.verified, true, JSON.stringify(report))
      assert.equal(report.origin, origin)
      assert.equal(report.transfer.actual.clean, "new")
      if (origin === "existing") {
        assert.equal(report.originalScore, 1)
        assert.match(fs.readFileSync(path.join(report.directory, "original.bp"), "utf8"), /unsaved-edit/)
        assert.equal(fs.readFileSync(filePath, "utf8"), source)
      }
    }
  } finally {
    server.close()
  }
}

async function main() {
  const bpBin = process.env.BP_VERIFY_BINARY || findBpBinary()
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bp-ui-verify-"))
  const fixture = path.join(tmpDir, "variables.bp")
  fs.copyFileSync(path.join(root, "fixtures", "variables.bp"), fixture)
  const child = spawn(
    bpBin,
    ["serve", "--port", "0", "--ephemeral", "--no-default-plugins", "--open", fixture],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, BP_STUDIO_USER_DATA: tmpDir, CUSTOM_LLM_API_KEY: "local-ui-test-key" } }
  )

  let stderr = ""
  child.stderr.on("data", (d) => { stderr += d.toString() })

  const baseUrl = await new Promise((resolve, reject) => {
    let stdout = ""
    const timer = setTimeout(() => reject(new Error("等待 bp serve 启动超时\n" + stderr)), 15000)
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString()
      const m = stdout.match(/BP Studio Web Debug URL:\s*(http:\/\/127\.0\.0\.1:\d+)/)
      if (m) {
        clearTimeout(timer)
        resolve(m[1])
      }
    })
    child.on("exit", (code) => {
      clearTimeout(timer)
      reject(new Error(`bp serve 提前退出 (${code})\n${stderr}`))
    })
  })

  try {
    // 1. Verify static frontend assets & health
    const health = await (await fetch(`${baseUrl}/api/health`)).json()
    assert.equal(health.ok, true)
    assert.equal(health.mode, "web-debug-bridge")

    const indexHtml = await (await fetch(`${baseUrl}/`)).text()
    assert.ok(indexHtml.includes("tauri-bridge.js"), "index.html must include tauri-bridge.js")
    assert.ok(indexHtml.includes("studio.js"), "index.html must include studio.js")

    const bridgeJs = await (await fetch(`${baseUrl}/tauri-bridge.js`)).text()
    assert.ok(bridgeJs.includes("/api/bp-rpc"), "tauri-bridge.js must contain HTTP debug transport")

    const sandbox = await (await fetch(`${baseUrl}/plugin-sandbox.html`)).text()
    const loader = sandbox.match(/<script>([\s\S]*?)<\/script>/)?.[1]
    assert.ok(loader, "plugin-sandbox.html must include its inline loader")
    const { Script } = require("node:vm")
    new Script(loader, { filename: "plugin-sandbox.html" })
    const digest = require("node:crypto").createHash("sha256").update(loader).digest("base64")
    assert.ok(sandbox.includes(`'sha256-${digest}'`), "sandbox CSP must match the inline loader")

    // 2. Verify catalog, pre-opened drafts & locations
    const catalog = await rpc(baseUrl, "catalog")
    const builtins = require("../crates/bp-core/data/builtin-catalog.json").registry
    assert.deepEqual(Object.keys(catalog.registry).sort(), Object.keys(builtins).sort())
    assert.ok(catalog.registry["flow.call-blueprint"])
    const pluginDoc = fs.readFileSync(path.join(root, "docs/PLUGINS.md"), "utf8")
    assert.ok(pluginDoc.includes(Object.keys(builtins).length + " 个内置标准库节点"),
      "更新 docs/PLUGINS.md，保持内置节点数量和 Catalog 一致")

    const locations = await rpc(baseUrl, "locations")
    assert.equal(locations.length, 1, "pre-opened fixture must be registered in locations")
    const tabId = locations[0][0]

    const draftsResp = await (await fetch(`${baseUrl}/api/store/drafts`)).json()
    assert.equal(draftsResp.ok, true)
    assert.equal(draftsResp.result.activeId, tabId)
    const doc = draftsResp.result.tabs[0].graph

    // 3. Verify editor graph RPCs (graph-ports, validate, diagnose, format-script)
    const ports = await rpc(baseUrl, "graph-ports", { doc })
    assert.ok(Object.keys(ports.nodes).length >= 2)
    const nested = await rpc(baseUrl, "graph-ports", { doc: {
      formatVersion: 1,
      nodes: [{ id: "call", typeId: "flow.subgraph", config: { subgraphId: "inner" } }],
      subgraphs: [{ id: "inner", name: "Inner", nodes: [
        { id: "ask", typeId: "flow.pause" }, { id: "agent", typeId: "ai.agent" },
      ] }],
    } })
    assert.deepEqual(nested.audit.call.tiers, ["cost", "gate"])
    assert.equal(nested.audit.call.sources[0].subgraphId, "inner")
    assert.deepEqual(nested.auditSummary.riskCounts, { sideEffect: 0, cost: 1, gate: 1, unknown: 0, pure: 0 })
    assert.deepEqual(nested.auditSummary.riskSources, { gate: ["call → inner / ask"], cost: ["call → inner / agent"] })
    assert.equal(nested.auditDependsOnFiles, false)
    await verifyExternalAudit(bpBin, baseUrl, tmpDir, tabId)
    const issues = await rpc(baseUrl, "diagnose", { doc })
    assert.deepEqual(issues, [])
    const formatted = await rpc(baseUrl, "format-script", { doc, options: { withMap: true } })
    assert.ok(typeof formatted.script === "string" && formatted.script.includes("workflow("))

    const legacyFixture = path.join(tmpDir, "legacy.bp.js")
    fs.copyFileSync(fixture, legacyFixture)
    const legacyResp = await (await fetch(`${baseUrl}/api/bp-rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method: "open-blueprint-path", params: { tabId, filePath: legacyFixture, fallbackDoc: doc } }),
    })).json()
    assert.equal(legacyResp.ok, false, "open-blueprint-path must reject legacy .bp.js")
    assert.ok(String(legacyResp.error || "").includes(".bp"), `unexpected legacy error: ${legacyResp.error}`)

    // 4. Verify SSE event stream receives `finished` when running the blueprint
    const runId = "verify-run-1"
    const sseAbort = new AbortController()
    const ssePromise = (async () => {
      const res = await fetch(`${baseUrl}/api/events`, { signal: sseAbort.signal })
      assert.equal(res.status, 200)
      const reader = res.body.getReader()
      const dec = new TextDecoder()
      let buf = ""
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        const parts = buf.split("\n\n")
        buf = parts.pop() || ""
        for (const frame of parts) {
          const line = frame.split("\n").find((l) => l.startsWith("data:"))
          if (!line) continue
          const evt = JSON.parse(line.slice(5).trim())
          if (evt.event === "blueprint:event" && evt.payload?.type === "finished" && evt.payload?.runId === runId) {
            sseAbort.abort()
            return evt.payload
          }
        }
      }
      throw new Error("SSE stream closed before finished event")
    })()

    // Small settle delay so SSE subscriber is attached before launching run
    await new Promise((r) => setTimeout(r, 120))
    const started = await rpc(baseUrl, "run", { tabId, doc, id: runId })
    assert.equal(started, true)

    const finished = await ssePromise
    assert.equal(finished.phase, "completed", `run failed: ${finished.message}`)

    // 5. Verify parallel flow.pause branches do not cancel each other
    const parFile = path.join(tmpDir, "parallel-pause.bp")
    fs.writeFileSync(parFile, `export default workflow("ParallelPause", (bp) => {
      bp.parallel("Fork", {}, [
        () => { bp.pause("GateA", { note: "A" }) },
        () => { bp.pause("GateB", { note: "B" }) },
      ])
    })`)
    const parOpened = await rpc(baseUrl, "open-blueprint-path", { tabId: "tab-par", filePath: parFile })
    const parDoc = parOpened.doc
    const parRunId = "verify-parallel-pause"
    const parAbort = new AbortController()
    const parPauses = new Map()
    let resumedBoth = false
    const parDone = (async () => {
      const res = await fetch(`${baseUrl}/api/events`, { signal: parAbort.signal })
      assert.equal(res.status, 200)
      const reader = res.body.getReader()
      const dec = new TextDecoder()
      let buf = ""
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        const parts = buf.split("\n\n")
        buf = parts.pop() || ""
        for (const frame of parts) {
          const line = frame.split("\n").find((l) => l.startsWith("data:"))
          if (!line) continue
          const evt = JSON.parse(line.slice(5).trim())
          if (evt.event !== "blueprint:event" || evt.payload?.runId !== parRunId) continue
          if (evt.payload.type === "paused") {
            parPauses.set(evt.payload.pauseId, evt.payload)
            if (parPauses.size === 2 && !resumedBoth) {
              resumedBoth = true
              for (const pauseId of parPauses.keys()) {
                await rpc(baseUrl, "resume", { id: parRunId, decision: { pauseId, action: "resume" } })
              }
            }
          } else if (evt.payload.type === "finished") {
            parAbort.abort()
            return evt.payload
          }
        }
      }
      throw new Error("SSE stream closed before parallel pause finished")
    })()
    await new Promise((r) => setTimeout(r, 120))
    await rpc(baseUrl, "run", { tabId, doc: parDoc.doc ?? parDoc, id: parRunId })
    const parFinished = await parDone
    assert.equal(parPauses.size, 2, "both parallel pause gates must pause simultaneously")
    assert.equal(parFinished.phase, "completed", `parallel pause failed: ${parFinished.message}`)

    // 6. Verify renderer HTML helpers handle custom/array variable types & legacy string MCP args
    const { renderVariableInspectorHtml } = await importTsModule("renderer/src/inspector-fields.ts", tmpDir)
    const { renderMcpSettings } = await importTsModule("renderer/src/settings-renderers.ts", tmpDir)
    const varHtml = renderVariableInspectorHtml(
      { variableTypes: catalog.variableTypes, tag: (t) => `<span>${t}</span>` },
      { id: "v1", name: "Tags", type: "Text[]", defaultValue: ["a", "b"] },
    )
    assert.match(varHtml, /Text\[\]/)
    const mcpHtml = renderMcpSettings(
      { mcpServers: [{ id: "m1", name: "Legacy", transport: "stdio", command: "npx", args: "-y pkg" }] },
      "m1",
      new Map(),
    )
    assert.match(mcpHtml, /npx -y pkg/)

    // 7. The Web host and CLI resume the same frozen task in both directions.
    await verifyEvolution(bpBin, baseUrl, tmpDir)
    await verifyAutoEvolution(baseUrl, tmpDir)

    console.log(`[PASS] UI 调试桥端到端验证通过 (${baseUrl} · ${Object.keys(catalog.registry).length} 节点 · SSE 运行完成)`)
  } finally {
    child.kill()
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
  }
}

main().catch((err) => {
  console.error("[FAIL]", err?.stack || err?.message || err)
  process.exit(1)
})
