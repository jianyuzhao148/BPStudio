"use strict"
const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { spawn } = require("node:child_process")

const root = path.resolve(__dirname, "..")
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

async function main() {
  const bpBin = process.env.BP_VERIFY_BINARY || findBpBinary()
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bp-ui-verify-"))
  const fixture = path.join(tmpDir, "variables.bp")
  fs.copyFileSync(path.join(root, "fixtures", "variables.bp"), fixture)
  const child = spawn(
    bpBin,
    ["serve", "--port", "0", "--ephemeral", "--no-default-plugins", "--open", fixture],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"] }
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

    // 2. Verify catalog, pre-opened drafts & locations
    const catalog = await rpc(baseUrl, "catalog")
    assert.ok(Object.keys(catalog.registry).length >= 60, "catalog must have >= 60 builtin nodes")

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
