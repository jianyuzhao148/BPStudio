"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const path = require("node:path")
const { createCodexAdapter, createComfyLocalAdapter, createComfyCloudAdapter } = require("../host/providers.cjs")
const { createServices } = require("../host/services.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { runBlueprint } = require("../core/engine.cjs")
const { createSettingsStore } = require("../desktop/settings.cjs")
const { createDraftStore } = require("../desktop/drafts.cjs")

test("Codex adapter sends multimodal payload, reports progress and reads responses", async () => {
  const reports = []
  let captured
  const fakeFetch = async (url, init) => {
    captured = { url, headers: init.headers, body: JSON.parse(init.body) }
    return { ok: true, json: async () => ({ output_text: "diff summary" }) }
  }
  const adapter = createCodexAdapter(
    { endpoint: "https://api.example.test/v1/responses", model: "gpt-4.1-mini", apiKey: "sk-test" },
    { readBinary: async () => new Uint8Array([1, 2, 3]) },
    fakeFetch,
  )
  const text = await adapter.run(
    { prompt: "compare", images: [{ kind: "image", path: "a.png" }], extras: { tag: "v1" }, model: "custom-model" },
    new AbortController().signal,
    { report: (detail) => reports.push(detail) },
  )
  assert.equal(text, "diff summary")
  assert.equal(captured.headers.Authorization, "Bearer sk-test")
  assert.equal(captured.body.model, "custom-model")
  assert.equal(captured.body.input[0].content.length, 2)
  assert.ok(reports.length >= 2)
})

test("Comfy local and cloud adapters upload images, poll status and persist output artifacts", async () => {
  const saved = []
  const io = {
    readBinary: async () => new Uint8Array([9, 8, 7]),
    saveArtifact: async (name, bytes) => { saved.push([name, bytes.length]); return "/out/" + name },
  }
  const localFetch = async (url) => {
    if (url.endsWith("/upload/image")) return { ok: true, json: async () => ({ name: "up.png", subfolder: "" }) }
    if (url.endsWith("/prompt")) return { ok: true, json: async () => ({ prompt_id: "p-1" }) }
    if (url.includes("/history/p-1")) {
      return { ok: true, json: async () => ({ "p-1": { status: { status_str: "success" }, outputs: { "11": { images: [{ filename: "res.png", subfolder: "", type: "output" }] } } } }) }
    }
    if (url.includes("/view?")) return { ok: true, arrayBuffer: async () => new Uint8Array([4, 5, 6, 7]).buffer }
    throw new Error("unexpected url: " + url)
  }
  const local = createComfyLocalAdapter({ localUrl: "http://127.0.0.1:8188" }, io, localFetch)
  const handle = await local.submit({
    format: "api",
    workflow: { "1": { class_type: "LoadImage", inputs: { image: "old.png" } } },
    uploads: [{ nodeId: "1", input: "image", image: { kind: "image", path: "in.png" } }],
  }, new AbortController().signal)
  const notes = []
  await local.wait(handle, { signal: new AbortController().signal, report: (text) => notes.push(text) })
  const images = await local.images(handle, new AbortController().signal)
  assert.deepEqual(images, [{ kind: "image", path: "/out/res.png" }])
  assert.deepEqual(saved[0], ["res.png", 4])
  assert.ok(notes.length >= 1)

  await assert.rejects(local.submit({ format: "editor", workflow: {} }, new AbortController().signal), /API Format/)

  const cloudFetch = async (url) => {
    if (url === "https://cloud.example.test/run") {
      return { ok: true, json: async () => ({ id: "job-9", status: "queued", status_url: "https://cloud.example.test/jobs/job-9" }) }
    }
    if (url === "https://cloud.example.test/jobs/job-9") {
      return { ok: true, json: async () => ({ status: "completed", images: [{ filename: "cloud.png", dataBase64: "AQID" }] }) }
    }
    throw new Error("unexpected cloud url: " + url)
  }
  const cloud = createComfyCloudAdapter({ cloudUrl: "https://cloud.example.test/run", cloudApiKey: "ck-1" }, io, cloudFetch)
  const cloudHandle = await cloud.submit({ format: "api", workflow: {}, values: {}, bindings: {}, uploads: [] }, new AbortController().signal)
  await cloud.wait(cloudHandle, { signal: new AbortController().signal, report: () => {} })
  const cloudImages = await cloud.images(cloudHandle, new AbortController().signal)
  assert.deepEqual(cloudImages, [{ kind: "image", path: "/out/cloud.png" }])
})

test("desktop settings store encrypts secrets and draft store persists sessions atomically", async () => {
  const root = await fs.mkdtemp(path.join(process.cwd(), ".settings-test-"))
  const settingsFile = path.join(root, "service-settings.json")
  const draftsFile = path.join(root, "session-drafts.json")
  const mockSafeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from("cipher:" + text, "utf8"),
    decryptString: (buf) => buf.toString("utf8").replace(/^cipher:/, ""),
  }
  try {
    const store = createSettingsStore({ file: settingsFile, safeStorage: mockSafeStorage })
    await store.restore()
    const pub = await store.update({
      codex: { apiKey: "sk-secret", model: "gpt-4.1" },
      comfy: { localUrl: "http://127.0.0.1:9999", cloudUrl: "https://cloud.test", cloudApiKey: "ck-secret" },
    })
    assert.equal(pub.codex.hasApiKey, true)
    assert.equal("apiKey" in pub.codex, false)
    assert.equal(pub.comfy.hasCloudApiKey, true)
    const rawDisk = await fs.readFile(settingsFile, "utf8")
    assert.ok(!rawDisk.includes("sk-secret"))
    assert.ok(!rawDisk.includes("ck-secret"))

    const reloaded = createSettingsStore({ file: settingsFile, safeStorage: mockSafeStorage })
    await reloaded.restore()
    assert.equal(reloaded.getRuntime().codex.apiKey, "sk-secret")
    assert.equal(reloaded.getRuntime().comfy.cloudApiKey, "ck-secret")

    await reloaded.update({ codex: { model: "gpt-5" } })
    assert.equal(reloaded.getRuntime().codex.apiKey, "sk-secret")
    await reloaded.update({ codex: { apiKey: "" } })
    assert.equal(reloaded.getRuntime().codex.apiKey, "")

    const drafts = createDraftStore({ file: draftsFile })
    assert.equal(await drafts.load(), null)
    const payload = { activeId: "tab-1", tabs: [{ id: "tab-1", graph: { formatVersion: 1, nodes: [], edges: [] }, dirty: true }] }
    await drafts.save(payload)
    assert.deepEqual(await drafts.load(), payload)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("unified AI Agent runs DeepSeek and Codex with Skills and HTTP MCP tool-calling loop", async () => {
  const root = await fs.mkdtemp(path.join(process.cwd(), ".blueprint-test-"))
  try {
    const skillDir = path.join(root, "skills", "review-guide")
    await fs.mkdir(skillDir, { recursive: true })
    await fs.writeFile(path.join(skillDir, "SKILL.md"), "---\nname: 审查清单\ndescription: 输出必须包含风险等级\n---\n请在结论中包含【风险等级】。", "utf8")

    const mcpCalls = []
    let deepseekTurn = 0
    let seenSystemPrompt = ""
    const fakeFetch = async (url, init) => {
      const body = JSON.parse(init.body)
      if (url === "http://mcp.local.test/rpc") {
        mcpCalls.push(body.method)
        if (body.method === "initialize") {
          return { ok: true, headers: new Map([["mcp-session-id", "sess-1"]]), text: async () => JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2024-11-05" } }) }
        }
        if (body.method === "notifications/initialized") return { ok: true, text: async () => "" }
        if (body.method === "tools/list") {
          return { ok: true, text: async () => JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "lookup_stock", description: "查询库存", inputSchema: { type: "object", properties: { sku: { type: "string" } } } }] } }) }
        }
        if (body.method === "tools/call") {
          assert.equal(body.params.name, "lookup_stock")
          assert.equal(body.params.arguments.sku, "A-01")
          return { ok: true, text: async () => JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "库存余量 42 件" }] } }) }
        }
      }
      if (url === "https://api.deepseek.com/v1/chat/completions") {
        deepseekTurn++
        seenSystemPrompt = body.messages[0].content
        if (deepseekTurn === 1) {
          assert.equal(body.tools.length, 1)
          const toolWireName = body.tools[0].function.name
          return {
            ok: true,
            json: async () => ({
              choices: [{
                message: {
                  content: "",
                  tool_calls: [{ id: "call-1", type: "function", function: { name: toolWireName, arguments: '{"sku":"A-01"}' } }],
                },
              }],
            }),
          }
        }
        assert.ok(body.messages.some((m) => m.role === "tool" && m.content.includes("库存余量 42 件")))
        return {
          ok: true,
          json: async () => ({ choices: [{ message: { content: "【风险等级：低】SKU A-01 当前库存 42 件。" } }] }),
        }
      }
      throw new Error("unexpected url: " + url)
    }

    let finalReport = ""
    const services = createServices({
      root,
      fetchImpl: fakeFetch,
      settings: {
        providers: {
          deepseek: { endpoint: "https://api.deepseek.com/v1/chat/completions", model: "deepseek-chat", apiKey: "ds-key" },
        },
        agents: [{
          id: "my-deepseek",
          name: "DeepSeek 库存 Agent",
          provider: "deepseek",
          model: "deepseek-chat",
          systemPrompt: "你是库存核查专家。",
          skills: ["review-guide"],
          mcpServers: ["mcp-erp"],
          maxSteps: 5,
        }],
        mcpServers: [{ id: "mcp-erp", name: "ERP MCP", transport: "http", url: "http://mcp.local.test/rpc", authToken: "tok-1" }],
      },
    })
    services.writeText = async (_file, text) => { finalReport = text }

    const job = {
      formatVersion: 1,
      name: "agent-mcp-skills",
      nodes: [
        { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {} },
        { id: "ag", typeId: "ai.agent", version: 1, x: 200, y: 0, config: { agentId: "my-deepseek", prompt: "检查 SKU A-01 库存" } },
        { id: "out", typeId: "file.write", version: 1, x: 450, y: 0, config: { filename: "report.md" } },
      ],
      edges: [
        { from: { nodeId: "start", pinId: "done" }, to: { nodeId: "ag", pinId: "in" } },
        { from: { nodeId: "ag", pinId: "done" }, to: { nodeId: "out", pinId: "in" } },
        { from: { nodeId: "ag", pinId: "response" }, to: { nodeId: "out", pinId: "text" } },
      ],
    }

    await runBlueprint(job, { registry: createRegistry(), services })
    assert.ok(seenSystemPrompt.includes("你是库存核查专家"))
    assert.ok(seenSystemPrompt.includes("【风险等级】"))
    assert.deepEqual(mcpCalls, ["initialize", "notifications/initialized", "tools/list", "tools/call"])
    assert.equal(finalReport, "【风险等级：低】SKU A-01 当前库存 42 件。")
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
