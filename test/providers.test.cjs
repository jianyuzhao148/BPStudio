"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const path = require("node:path")
const { EventEmitter } = require("node:events")
const { createCodexAdapter, createComfyLocalAdapter, createComfyCloudAdapter, createConfiguredProviders } = require("../host/providers.cjs")
const { cleanCodexEnv, buildCodexExecArgs, checkCodexCliStatus, createCodexCliRunner, parseCodexModelsCache, readCodexCachedModels } = require("../host/codex-cli.cjs")
const {
  cleanAntigravityEnv,
  buildAntigravityExecArgs,
  checkAntigravityCliStatus,
  loginAntigravityCli,
  createAntigravityCliRunner,
  readAntigravitySettingsModels,
} = require("../host/antigravity-cli.cjs")
const { probeService, listProviderModels } = require("../host/probes.cjs")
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

test("official Comfy Cloud uses v2 asset and job endpoints and returns typed images", async () => {
  const origin = "https://cloud.comfy.org"
  const poll = "/api/v2/jobs/job-1"
  const input = { kind: "image", path: "references/hero.png" }
  const workflow = {
    "4": { class_type: "LoadImage", inputs: { image: input.path } },
    "5": { class_type: "TextEncodeQwenImage21", inputs: { prompt: "pose", negative_prompt: "blur" } },
  }
  const calls = []
  const options = { cloudApiKey: "cloud-test-key" }
  const fetchImpl = async (url, init) => {
    assert.equal(init.headers.Authorization, "Bearer cloud-test-key")
    calls.push(url)
    switch (url) {
      case origin + "/api/v2/assets":
        assert.equal(init.method, "POST")
        assert.deepEqual([...init.body.keys()], ["content_type", "file_path", "file"])
        assert.equal(init.body.get("content_type"), "image/png")
        assert.equal(init.body.get("file_path"), "hero.png")
        assert.equal(init.body.get("file").size, 2)
        return Response.json({ id: "asset-1", hash: "blake3:example" }, { status: 201 })
      case origin + "/api/v2/jobs": {
        assert.equal(init.method, "POST")
        assert.ok(init.headers["Idempotency-Key"])
        const sent = JSON.parse(init.body)
        assert.deepEqual(sent, {
          workflow: {
            ...workflow,
            "4": { ...workflow["4"], inputs: {
              image: { __type: "core/ASSET", info: { id: "asset-1", hash: "blake3:example", file_path: "hero.png" } },
            } },
          },
        })
        return Response.json({ status: "queued", urls: { self: poll } }, { status: 201 })
      }
      case origin + poll:
        return Response.json({ status: "succeeded", outputs: [
          { type: "video", name: "ignored.mp4" },
          { type: "image", name: "cloud/kf.png", url: origin + "/api/v2/assets/out-1/content" },
        ] })
      case origin + "/api/v2/assets/out-1/content":
        return new Response(new Uint8Array([4, 5, 6]))
      case origin + "/api/v2/jobs?limit=1":
        return Response.json({ jobs: [] })
      default:
        throw new Error("Unexpected request: " + url)
    }
  }
  const io = {
    readBinary: async (path) => {
      assert.equal(path, input.path)
      return new Uint8Array([1, 2])
    },
    saveArtifact: async (name, bytes) => {
      assert.equal(name, "kf.png")
      assert.deepEqual([...bytes], [4, 5, 6])
      return "artifacts/" + name
    },
  }
  const adapter = createConfiguredProviders({ settings: { comfy: options }, io, fetchImpl }).comfy.get("cloud")
  const signal = new AbortController().signal
  const job = await adapter.submit({
    format: "api", workflow, uploads: [{ nodeId: "4", input: "image", image: input }],
  }, signal)
  assert.equal(workflow["4"].inputs.image, input.path)
  const reports = []
  await adapter.wait(job, { signal, report: (text) => reports.push(text) })
  assert.equal(reports.length, 2)
  assert.deepEqual(await adapter.images(job, signal), [{ kind: "image", path: "artifacts/kf.png" }])
  await assert.rejects(adapter.wait({
    result: { status: "failed", error: { message: "worker failed" } },
  }, { signal }), /worker failed/)
  assert.equal((await probeService({ kind: "comfy-cloud", settings: { comfy: options }, fetchImpl })).ok, true)
  assert.equal((await probeService({ kind: "comfy-cloud", settings: { comfy: options },
    fetchImpl: async () => new Response(null, { status: 401 }),
  })).ok, false)
  assert.equal(calls.length, 5)
})

test("Comfy Cloud deletes only downloaded images produced by the current job", async () => {
  const origin = "https://cloud.comfy.org"
  const currentJob = "job-1"
  const generated = "00000001-1234-4abc-8def-0123456789ab"
  const retained = "00000002-1234-4abc-8def-0123456789ab"
  const reference = "00000003-1234-4abc-8def-0123456789ab"
  const oldImage = "00000004-1234-4abc-8def-0123456789ab"
  const video = "00000005-1234-4abc-8def-0123456789ab"
  const image = (id, job_id = currentJob) => ({ type: "image", name: id + ".png", url: "/api/v2/assets/" + id + "/content", job_id, id })
  const outputs = [image(generated), image(retained), image(reference), image(oldImage, "older-job"), { ...image(video), type: "video" }]
  const deleted = []
  const saved = []
  const io = { durableArtifacts: true, async saveArtifact(name) { saved.push(name); return "local/" + name } }
  const fetchImpl = async (url, init) => {
    assert.equal(new URL(url).origin, origin)
    if (init.method === "POST") return Response.json({ id: currentJob, status: "succeeded", outputs, urls: { self: "/api/v2/jobs/" + currentJob } })
    if (init.method === "DELETE") {
      assert.equal(init.redirect, "error")
      assert.equal(init.headers.Authorization, "Bearer cloud-test-key")
      assert.equal(saved.length, 4)
      const id = url.split("/").at(-1)
      deleted.push(id)
      return new Response(null, { status: id === retained ? 409 : 204 })
    }
    return new Response(new Uint8Array([1, 2, 3]))
  }
  const adapter = createComfyCloudAdapter({ cloudApiKey: "cloud-test-key" }, io, fetchImpl)
  const signal = new AbortController().signal
  const handle = await adapter.submit({
    format: "api", deleteCloudImages: true, workflow: {
      "4": { class_type: "LoadImage", inputs: { image: { __type: "core/ASSET", info: { id: reference } } } },
    },
  }, signal)
  assert.equal((await adapter.deleteImages(handle, signal)).deleted, 0)
  assert.deepEqual(deleted, [])
  const images = await adapter.images(handle, signal)
  assert.deepEqual(images.map(({ path }) => path), saved.map((name) => "local/" + name))
  const virtualAdapter = createComfyCloudAdapter({ cloudApiKey: "cloud-test-key" }, { ...io, durableArtifacts: false }, fetchImpl)
  assert.match((await virtualAdapter.deleteImages(handle, signal)).warnings[0], /已保留云端副本/)
  assert.deepEqual(deleted, [])
  const cleanup = await adapter.deleteImages(handle, signal)
  assert.deepEqual(deleted, [generated, retained])
  assert.equal(cleanup.deleted, 1)
  assert.ok(cleanup.warnings.some((warning) => warning.includes("HTTP 409")))
})

test("Comfy Cloud rejects a malformed key before a probe or job sends a request", async () => {
  const cloudApiKey = "comfyui-测试内容"
  const requests = []
  const fetchImpl = async (url) => { requests.push(url); return new Response() }
  for (const cloudUrl of ["", "https://comfy.example/submit"]) {
    const comfy = { cloudUrl, cloudApiKey }
    const adapter = createComfyCloudAdapter(comfy, {}, fetchImpl)
    await assert.rejects(adapter.submit({ format: "api", workflow: {} }), /Comfy Cloud API Key 格式有误/)
    const result = await probeService({ kind: "comfy-cloud", settings: { comfy }, fetchImpl })
    assert.equal(result.ok, false)
    assert.match(result.message, /Comfy Cloud API Key 格式有误/)
    assert.ok(!result.message.includes(cloudApiKey))
  }
  assert.deepEqual(requests, [])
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
    await reloaded.update({ codex: { authMode: "codex-cli", cliPath: "codex", sandbox: "workspace-write", apiKey: "" } })
    assert.equal(reloaded.getRuntime().codex.apiKey, "")
    const reloadedAgain = createSettingsStore({ file: settingsFile, safeStorage: mockSafeStorage })
    await reloadedAgain.restore()
    assert.equal(reloadedAgain.getRuntime().providers.codex.authMode, "codex-cli")
    assert.equal(reloadedAgain.getRuntime().providers.codex.sandbox, "workspace-write")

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

test("Codex subscription auth mode strips API keys, probes login status, and runs codex exec with Skills, images and MCP", async () => {
  const cleaned = cleanCodexEnv({ PATH: "/usr/bin", OPENAI_API_KEY: "sk-leak", codex_api_key: "sk-leak2", KEEP: "1" })
  assert.equal(cleaned.OPENAI_API_KEY, undefined)
  assert.equal(cleaned.codex_api_key, undefined)
  assert.equal(cleaned.KEEP, "1")

  const builtArgs = buildCodexExecArgs({
    model: "gpt-5.3-codex",
    sandbox: "workspace-write",
    cwd: "F:\\BPStudio",
    images: [{ kind: "image", path: "a.png" }],
    outputFile: "out.txt",
    mcpServers: [{ id: "docs", name: "Docs", transport: "http", url: "http://127.0.0.1:3001/mcp" }],
  })
  assert.ok(builtArgs.includes("--skip-git-repo-check"))
  assert.ok(builtArgs.includes("--ephemeral"))
  assert.ok(builtArgs.includes("workspace-write"))
  assert.ok(!builtArgs.includes("--approve-for-me"))
  assert.ok(builtArgs.includes("a.png"))
  assert.ok(builtArgs.some((a) => a.includes("mcp_servers.bp_docs.url=")))
  assert.equal(builtArgs.at(-1), "-")
  const readOnlyApprovalArgs = buildCodexExecArgs({ sandbox: "read-only", approveForMe: true })
  assert.ok(readOnlyApprovalArgs.includes("read-only"))
  assert.ok(!readOnlyApprovalArgs.includes("--approve-for-me"))

  const makeMockSpawn = (handler) => (bin, args, opts) => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.stdin = {
      chunks: "",
      on() {},
      end(text) {
        this.chunks += text || ""
        queueMicrotask(() => handler({ bin, args, opts, stdin: this.chunks, child }))
      },
    }
    if (opts.stdio?.[0] === "ignore") {
      queueMicrotask(() => handler({ bin, args, opts, stdin: "", child }))
    }
    return child
  }

  const chatgptStatus = await checkCodexCliStatus({
    spawnImpl: makeMockSpawn(({ args, opts, child }) => {
      assert.equal(opts.env.OPENAI_API_KEY, undefined)
      if (args[0] === "--version") child.stdout.emit("data", "codex-cli 0.171.0\n")
      else child.stdout.emit("data", "Logged in using ChatGPT\n")
      child.emit("close", 0)
    }),
  })
  assert.equal(chatgptStatus.ok, true)
  assert.equal(chatgptStatus.usingChatGPT, true)

  const apiKeyOnlyStatus = await checkCodexCliStatus({
    spawnImpl: makeMockSpawn(({ args, child }) => {
      if (args[0] === "--version") child.stdout.emit("data", "codex-cli 0.171.0\n")
      else child.stdout.emit("data", "Logged in using API key\n")
      child.emit("close", 0)
    }),
  })
  assert.equal(apiKeyOnlyStatus.ok, false)
  assert.equal(apiKeyOnlyStatus.usingApiKey, true)

  const probeOk = await probeService({
    kind: "provider",
    id: "codex",
    settings: { providers: { codex: { authMode: "codex-cli", cliPath: "codex" } } },
    codexCliProbe: async () => chatgptStatus,
  })
  assert.equal(probeOk.ok, true)

  let capturedExec = null
  const runner = createCodexCliRunner({
    root: process.cwd(),
    spawnImpl: makeMockSpawn(async ({ args, opts, stdin, child }) => {
      capturedExec = { args, env: opts.env, stdin }
      const outIdx = args.indexOf("-o")
      assert.ok(outIdx > 0)
      await fs.writeFile(args[outIdx + 1], "来自 ChatGPT Codex 订阅额度的分析报告", "utf8")
      child.stdout.emit("data", JSON.stringify({ type: "turn.started" }) + "\n")
      child.stdout.emit("data", JSON.stringify({ type: "item.completed", item: { type: "mcp_tool_call", tool: "search_docs", status: "completed" } }) + "\n")
      child.stdout.emit("data", JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "来自 ChatGPT Codex 订阅额度的分析报告" } }) + "\n")
      child.emit("close", 0)
    }),
  })

  let savedReport = ""
  const settings = {
    providers: {
      codex: { authMode: "codex-cli", cliPath: "codex", sandbox: "read-only", apiKey: "sk-should-not-be-used" },
    },
    skills: [{ id: "sk-1", name: "报告格式", description: "", content: "使用中文分点输出" }],
    mcpServers: [{ id: "m-1", name: "本地知识库", transport: "http", url: "http://127.0.0.1:4100/mcp" }],
  }
  const services = createServices({
    root: process.cwd(),
    codexCliRunner: runner,
    settings,
  })
  services.writeText = async (_p, text) => { savedReport = text }

  const job = {
    formatVersion: 1,
    name: "codex-sub-run",
    nodes: [
      { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {} },
      { id: "ag", typeId: "ai.agent", version: 1, x: 200, y: 0, config: { agentId: "agent-codex", skills: ["sk-1"], mcpServers: ["m-1"], prompt: "检查布局问题" } },
      { id: "write", typeId: "file.write", version: 1, x: 420, y: 0, config: { filename: "codex.md" } },
    ],
    edges: [
      { from: { nodeId: "start", pinId: "done" }, to: { nodeId: "ag", pinId: "in" } },
      { from: { nodeId: "ag", pinId: "done" }, to: { nodeId: "write", pinId: "in" } },
      { from: { nodeId: "ag", pinId: "response" }, to: { nodeId: "write", pinId: "text" } },
    ],
  }
  await runBlueprint(job, { registry: createRegistry(), services })
  assert.equal(savedReport, "来自 ChatGPT Codex 订阅额度的分析报告")
  assert.equal(capturedExec.env.OPENAI_API_KEY, undefined)
  assert.ok(capturedExec.stdin.includes("使用中文分点输出"))
  assert.ok(capturedExec.stdin.includes("检查布局问题"))
  assert.ok(capturedExec.args.some((a) => a.includes("mcp_servers.bp_m-1.url=")))
  assert.ok(!capturedExec.args.includes("--approve-for-me"))
  assert.ok(!capturedExec.args.includes("gpt-4.1-mini"), "codex-cli mode should not force API-only default model")

  const approvalJob = JSON.parse(JSON.stringify(job))
  approvalJob.nodes.find((node) => node.id === "ag").config.approveForMe = true
  const workspaceSettings = structuredClone(settings)
  workspaceSettings.providers.codex.sandbox = "workspace-write"
  const workspaceServices = createServices({
    root: process.cwd(), codexCliRunner: runner, settings: workspaceSettings,
  })
  workspaceServices.writeText = services.writeText
  await runBlueprint(JSON.parse(JSON.stringify(approvalJob)), { registry: createRegistry(), services: workspaceServices })
  assert.ok(capturedExec.args.includes("--approve-for-me"))
  assert.ok(capturedExec.args.some((arg) => arg.includes("mcp_servers.bp_m-1.url=")))
  assert.ok(!capturedExec.args.includes("-s"), "the auto-review flag sets the workspace-write sandbox")

  await runBlueprint(job, { registry: createRegistry(), services: workspaceServices })
  assert.ok(!capturedExec.args.includes("--approve-for-me"))
  assert.ok(capturedExec.args.includes("workspace-write"))

  const failingRunner = createCodexCliRunner({
    root: process.cwd(),
    spawnImpl: makeMockSpawn(({ child }) => {
      child.stdout.emit("data", JSON.stringify({ type: "thread.started", thread_id: "t1" }) + "\n")
      child.stdout.emit("data", JSON.stringify({ type: "turn.failed", error: { message: "The 'gpt-6.2 Sol' model is not supported when using Codex with a ChatGPT account." } }) + "\n")
      child.emit("close", 1)
    }),
  })
  await assert.rejects(
    failingRunner.run({ prompt: "hi" }, new AbortController().signal),
    /Codex 模型不受当前订阅账号支持.*gpt-6\.2 Sol.*小写连字符格式/,
  )
})

test("model discovery parses Codex models_cache.json, fetches remote /models, and falls back to presets", async () => {
  const parsed = parseCodexModelsCache({
    models: [
      { slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol", visibility: "list" },
      { slug: "hidden-internal", display_name: "Hidden", visibility: "hide" },
      { slug: "gpt-6.1-sol", display_name: "GPT-6.1 Sol", visibility: "list" },
    ],
  })
  assert.deepEqual(parsed.map((m) => m.id), ["gpt-6.2-sol", "gpt-6.1-sol"])
  assert.equal(parsed[0].label, "GPT-6.2 Sol (gpt-6.2-sol)")

  const tmpHome = await fs.mkdtemp(path.join(process.cwd(), ".codex-home-test-"))
  try {
    await fs.writeFile(path.join(tmpHome, "models_cache.json"), JSON.stringify({
      models: [{ slug: "gpt-6.2-astra", display_name: "GPT-6.2 Astra", visibility: "list" }],
    }), "utf8")
    const fromCache = await listProviderModels({
      providerId: "codex",
      authMode: "codex-cli",
      settings: { providers: { codex: { authMode: "codex-cli" } } },
      codexCliModels: () => readCodexCachedModels({ codexHome: tmpHome }),
    })
    assert.equal(fromCache.ok, true)
    assert.equal(fromCache.source, "codex-cache")
    assert.deepEqual(fromCache.models.map((m) => m.id), ["gpt-6.2-astra"])
  } finally {
    await fs.rm(tmpHome, { recursive: true, force: true })
  }

  const remote = await listProviderModels({
    providerId: "deepseek",
    settings: { providers: { deepseek: { endpoint: "https://api.deepseek.com/v1/chat/completions", apiKey: "ds-1" } } },
    fetchImpl: async (url) => {
      assert.equal(url, "https://api.deepseek.com/v1/models")
      return { ok: true, json: async () => ({ data: [{ id: "deepseek-v3.2" }, { id: "deepseek-chat" }] }) }
    },
  })
  assert.equal(remote.source, "remote")
  assert.equal(remote.models[0].id, "deepseek-v3.2")
})

test("Gemini API Key mode supports multimodal generateContent, MCP function calling, and /v1beta/models discovery", async () => {
  let geminiTurn = 0
  let capturedHeaders = null
  let capturedFirstBody = null
  let capturedSecondBody = null
  const fakeFetch = async (url, init = {}) => {
    if (url === "http://127.0.0.1:4200/mcp") {
      const req = JSON.parse(init.body)
      const jsonResp = (payload) => ({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        text: async () => JSON.stringify(payload),
        json: async () => payload,
      })
      if (req.method === "initialize") {
        return jsonResp({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-03-26" } })
      }
      if (req.method === "tools/list") {
        return jsonResp({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            tools: [{
              name: "lookup_price",
              description: "查询价格",
              inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { sku: { type: "string" } }, required: ["sku"], additionalProperties: false },
            }],
          },
        })
      }
      if (req.method === "tools/call") {
        assert.equal(req.params.name, "lookup_price")
        assert.equal(req.params.arguments.sku, "G-99")
        return jsonResp({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text: "¥199" }] } })
      }
      return { ok: true, status: 202, headers: new Headers(), text: async () => "" }
    }
    if (url === "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent") {
      geminiTurn++
      capturedHeaders = init.headers
      const body = JSON.parse(init.body)
      if (geminiTurn === 1) {
        capturedFirstBody = body
        return {
          ok: true,
          json: async () => ({
            candidates: [{
              content: {
                role: "model",
                parts: [{ functionCall: { name: body.tools[0].functionDeclarations[0].name, args: { sku: "G-99" } } }],
              },
            }],
          }),
        }
      }
      capturedSecondBody = body
      return {
        ok: true,
        json: async () => ({
          candidates: [{
            content: {
              role: "model",
              parts: [{ text: "SKU G-99 价格为 ¥199" }],
            },
          }],
        }),
      }
    }
    if (url === "https://generativelanguage.googleapis.com/v1beta/models") {
      assert.equal(init.headers["x-goog-api-key"], "gm-key")
      return {
        ok: true,
        json: async () => ({
          models: [
            { name: "models/gemini-2.5-pro", displayName: "Gemini 2.5 Pro", supportedGenerationMethods: ["generateContent"] },
            { name: "models/text-embedding-004", displayName: "Embedding", supportedGenerationMethods: ["embedContent"] },
          ],
        }),
      }
    }
    throw new Error("Unexpected URL: " + url)
  }

  const tmpDir = await fs.mkdtemp(path.join(process.cwd(), ".gemini-api-test-"))
  try {
    await fs.writeFile(path.join(tmpDir, "item.png"), Buffer.from([137, 80, 78, 71]))
    let savedText = ""
    const settings = {
      providers: {
        gemini: { authMode: "api-key", endpoint: "https://generativelanguage.googleapis.com/v1beta/models", model: "gemini-2.5-flash", apiKey: "gm-key" },
      },
      skills: [{ id: "sk-g", name: "中文输出", description: "", content: "使用简洁中文回答" }],
      mcpServers: [{ id: "mcp-g", name: "价格服务", transport: "http", url: "http://127.0.0.1:4200/mcp" }],
    }
    const services = createServices({ root: tmpDir, fetchImpl: fakeFetch, settings })
    services.writeText = async (_file, text) => { savedText = text }

    const doc = {
      formatVersion: 1,
      name: "gemini-api-mcp",
      nodes: [
        { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {} },
        { id: "img", typeId: "file.image", version: 1, x: 0, y: 120, config: { filename: "item.png" } },
        { id: "list", typeId: "data.list", version: 1, x: 110, y: 120, config: {} },
        { id: "ag", typeId: "ai.agent", version: 1, x: 220, y: 0, config: { agentId: "agent-gemini", skills: ["sk-g"], mcpServers: ["mcp-g"], prompt: "查询 G-99 价格" } },
        { id: "write", typeId: "file.write", version: 1, x: 440, y: 0, config: { filename: "price.txt" } },
      ],
      edges: [
        { from: { nodeId: "start", pinId: "done" }, to: { nodeId: "ag", pinId: "in" } },
        { from: { nodeId: "img", pinId: "image" }, to: { nodeId: "list", pinId: "images" } },
        { from: { nodeId: "list", pinId: "items" }, to: { nodeId: "ag", pinId: "images" } },
        { from: { nodeId: "ag", pinId: "done" }, to: { nodeId: "write", pinId: "in" } },
        { from: { nodeId: "ag", pinId: "response" }, to: { nodeId: "write", pinId: "text" } },
      ],
    }
    await runBlueprint(doc, { registry: createRegistry(), services })
    assert.equal(savedText, "SKU G-99 价格为 ¥199")
    assert.equal(capturedHeaders["x-goog-api-key"], "gm-key")
    assert.ok(capturedFirstBody.system_instruction.parts[0].text.includes("使用简洁中文回答"))
    assert.equal(capturedFirstBody.contents[0].parts[1].inline_data.mime_type, "image/png")
    assert.equal(capturedFirstBody.tools[0].functionDeclarations[0].parameters.$schema, undefined)
    assert.equal(capturedFirstBody.tools[0].functionDeclarations[0].parameters.additionalProperties, undefined)
    assert.equal(capturedSecondBody.contents[2].parts[0].functionResponse.response.result, "¥199")

    const listed = await listProviderModels({ providerId: "gemini", settings, fetchImpl: fakeFetch })
    assert.equal(listed.source, "remote")
    assert.equal(listed.models[0].id, "gemini-2.5-pro")
    assert.ok(!listed.models.some((m) => m.id === "text-embedding-004"))
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test("Antigravity CLI auth mode uses agy user quota without GEMINI_API_KEY and persists desktop settings", async () => {
  const cleaned = cleanAntigravityEnv({ PATH: "/bin", GEMINI_API_KEY: "gm-secret", GOOGLE_API_KEY: "g-secret", OTHER: "ok" })
  assert.equal(cleaned.GEMINI_API_KEY, undefined)
  assert.equal(cleaned.GOOGLE_API_KEY, undefined)
  assert.equal(cleaned.OTHER, "ok")

  assert.deepEqual(buildAntigravityExecArgs({ sandbox: "read-only" }), [
    "--sandbox", "--mode=plan", "--input-format", "stream-json", "--output-format", "stream-json",
  ])
  assert.deepEqual(buildAntigravityExecArgs({ sandbox: "workspace-write", model: "gemini-3.1-pro-high" }).slice(0, 4), ["--sandbox", "--mode=accept-edits", "--model", "gemini-3.1-pro-high"])
  assert.deepEqual(buildAntigravityExecArgs({ sandbox: "workspace-write", approveForMe: true }).slice(0, 2), ["--sandbox", "--mode=auto"])

  const makeMockSpawn = (handler) => (bin, args, opts) => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.stdin = {
      chunks: "",
      on() {},
      end(text) {
        this.chunks += text || ""
        queueMicrotask(() => handler({ bin, args, opts, stdin: this.chunks, child }))
      },
    }
    if (opts.stdio?.[0] === "ignore") {
      queueMicrotask(() => handler({ bin, args, opts, stdin: "", child }))
    }
    return child
  }

  const tmpCfg = await fs.mkdtemp(path.join(process.cwd(), ".agy-cfg-test-"))
  try {
    await fs.writeFile(path.join(tmpCfg, "settings.json"), JSON.stringify({ model: "gemini-3.1-pro-high" }), "utf8")
    const readyStatus = await checkAntigravityCliStatus({
      configDir: tmpCfg,
      spawnImpl: makeMockSpawn(({ args, opts, child }) => {
        assert.equal(opts.env.GEMINI_API_KEY, undefined)
        assert.equal(opts.env.GOOGLE_API_KEY, undefined)
        if (args[0] === "--version") child.stdout.emit("data", "agy 1.6.0\n")
        else child.stdout.emit("data", "OK\n")
        child.emit("close", 0)
      }),
    })
    assert.equal(readyStatus.ok, true)
    assert.equal(readyStatus.loggedIn, true)

    const unauthStatus = await checkAntigravityCliStatus({
      configDir: tmpCfg,
      spawnImpl: makeMockSpawn(({ args, child }) => {
        if (args[0] === "--version") {
          child.stdout.emit("data", "agy 1.6.0\n")
          child.emit("close", 0)
        } else {
          child.stderr.emit("data", "Error: authentication required\n")
          child.emit("close", 1)
        }
      }),
    })
    assert.equal(unauthStatus.ok, false)
    assert.equal(unauthStatus.installed, true)
    assert.equal(unauthStatus.loggedIn, false)

    const probeOk = await probeService({
      kind: "provider",
      id: "gemini",
      settings: { providers: { gemini: { authMode: "antigravity-cli", cliPath: "agy" } } },
      antigravityCliProbe: async () => readyStatus,
    })
    assert.equal(probeOk.ok, true)

    const agyModels = await listProviderModels({
      providerId: "gemini",
      authMode: "antigravity-cli",
      settings: { providers: { gemini: { authMode: "antigravity-cli" } } },
      antigravityCliModels: () => readAntigravitySettingsModels({ configDir: tmpCfg }),
    })
    assert.equal(agyModels.ok, true)
    assert.equal(agyModels.source, "antigravity-settings")
    assert.equal(agyModels.models[0].id, "gemini-3.1-pro-high")

    const loginRes = await loginAntigravityCli({
      spawnImpl: makeMockSpawn(({ args, child }) => {
        if (args[0] === "--version") child.stdout.emit("data", "agy 1.6.0\n")
        child.emit("close", 0)
      }),
    })
    assert.equal(loginRes.ok, true)
    assert.equal(loginRes.launched, true)

    // Desktop settings store persists gemini authMode, cliPath, sandbox, encrypted apiKey
    const settingsFile = path.join(tmpCfg, "service-settings.json")
    const store = createSettingsStore({ file: settingsFile })
    await store.update({
      providers: {
        gemini: { authMode: "antigravity-cli", cliPath: "agy", sandbox: "workspace-write", apiKey: "gm-secret" },
      },
    })
    const reloaded = createSettingsStore({ file: settingsFile })
    await reloaded.restore()
    assert.equal(reloaded.getRuntime().providers.gemini.authMode, "antigravity-cli")
    assert.equal(reloaded.getRuntime().providers.gemini.sandbox, "workspace-write")
    assert.equal(reloaded.getRuntime().providers.gemini.apiKey, "gm-secret")
    assert.equal(reloaded.getPublic().providers.gemini.hasApiKey, true)
  } finally {
    await fs.rm(tmpCfg, { recursive: true, force: true })
  }

  let capturedExec = null
  const runner = createAntigravityCliRunner({
    root: process.cwd(),
    spawnImpl: makeMockSpawn(({ args, opts, stdin, child }) => {
      capturedExec = { args, env: opts.env, stdin }
      child.stderr.emit("data", "Analyzing workspace...\n")
      child.stdout.emit("data", '{"event":"init"}\n')
      child.stdout.emit("data", '{"event":"step_update","step_update":{"text_delta":"中间进度"}}\n')
      child.stdout.emit("data", '{"event":"result","result":{"status":"SUCCESS",')
      child.stdout.emit("data", '"response":"来自 Antigravity 用户额度的分析报告\\n"}}\n')
      child.emit("close", 0)
    }),
  })

  let savedReport = ""
  const settings = {
    providers: {
      gemini: { authMode: "antigravity-cli", cliPath: "agy", sandbox: "read-only", apiKey: "gm-should-not-be-used" },
    },
    skills: [{ id: "sk-agy", name: "审查规则", description: "", content: "只输出关键结论" }],
  }
  const services = createServices({ root: process.cwd(), antigravityCliRunner: runner, settings })
  services.writeText = async (_p, text) => { savedReport = text }

  const job = {
    formatVersion: 1,
    name: "agy-sub-run",
    nodes: [
      { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {} },
      { id: "prompt", typeId: "data.text", version: 1, x: 0, y: 180, config: { text: "hello" } },
      { id: "context", typeId: "json.parse", version: 1, x: 0, y: 360, config: { text: '{"project":"测试上下文"}' } },
      { id: "ag", typeId: "ai.agent", version: 1, x: 200, y: 0, config: { agentId: "agent-gemini", skills: ["sk-agy"] } },
      { id: "write", typeId: "file.write", version: 1, x: 420, y: 0, config: { filename: "agy.md" } },
    ],
    edges: [
      { from: { nodeId: "start", pinId: "done" }, to: { nodeId: "ag", pinId: "in" } },
      { from: { nodeId: "prompt", pinId: "text" }, to: { nodeId: "ag", pinId: "prompt" } },
      { from: { nodeId: "context", pinId: "document" }, to: { nodeId: "ag", pinId: "context" } },
      { from: { nodeId: "ag", pinId: "done" }, to: { nodeId: "write", pinId: "in" } },
      { from: { nodeId: "ag", pinId: "response" }, to: { nodeId: "write", pinId: "text" } },
    ],
  }
  await runBlueprint(job, { registry: createRegistry(), services })
  assert.equal(savedReport, "来自 Antigravity 用户额度的分析报告")
  assert.equal(capturedExec.env.GEMINI_API_KEY, undefined)
  assert.equal(capturedExec.env.GOOGLE_API_KEY, undefined)
  assert.deepEqual(capturedExec.args, buildAntigravityExecArgs({ sandbox: "read-only" }))
  const lines = capturedExec.stdin.split("\n")
  assert.equal(lines.length, 2)
  assert.equal(lines[1], "")
  const input = JSON.parse(lines[0])
  assert.equal(input.event, "user")
  assert.match(input.message.content, /\[系统角色\]/)
  assert.match(input.message.content, /只输出关键结论/)
  assert.match(input.message.content, /\[任务提示词\]\nhello\n/)
  assert.match(input.message.content, /\[上下文数据\][\s\S]*测试上下文/)

  const authFailRunner = createAntigravityCliRunner({
    root: process.cwd(),
    spawnImpl: makeMockSpawn(({ child }) => {
      child.stderr.emit("data", "Error: authentication required\n")
      child.emit("close", 1)
    }),
  })
  await assert.rejects(
    authFailRunner.run({ prompt: "hi" }, new AbortController().signal),
    /Antigravity 账号认证失效或尚未登录/,
  )

  const failedResultRunner = createAntigravityCliRunner({
    spawnImpl: makeMockSpawn(({ child }) => {
      child.stdout.emit("data", '{"event":"result","result":{"status":"ERROR","error":"task failed"}}\n')
      child.emit("close", 0)
    }),
  })
  await assert.rejects(failedResultRunner.run({ prompt: "hello" }), /Antigravity CLI 执行失败：task failed/)

  const missingResultRunner = createAntigravityCliRunner({
    spawnImpl: makeMockSpawn(({ child }) => {
      child.stdout.emit("data", '{"event":"init"}\n')
      child.emit("close", 0)
    }),
  })
  await assert.rejects(missingResultRunner.run({ prompt: "hello" }), /未返回任务结果/)
})
