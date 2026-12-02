"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const path = require("node:path")
const { EventEmitter } = require("node:events")
const { createCodexAdapter, createComfyLocalAdapter, createComfyCloudAdapter, createConfiguredProviders } = require("../host/providers.cjs")
const { cleanCodexEnv, buildCodexExecArgs, checkCodexCliStatus, createCodexCliRunner, parseCodexModelsCache, readCodexCachedModels } = require("../host/codex-cli.cjs")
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
