"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")
const { EventEmitter } = require("node:events")
const { PassThrough } = require("node:stream")
const {
  AGENT_MEMORY_MARKER,
  parseAgentContext,
  buildProviderMessages,
  buildUpdatedAgentContext,
  formatHistoryPrompt,
} = require("../sdk/agent-context.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { createServices } = require("../host/services.cjs")
const { createCodexCliRunner } = require("../host/codex-cli.cjs")
const { createAntigravityCliRunner } = require("../host/antigravity-cli.cjs")
const { runBlueprint } = require("../core/engine.cjs")

function makeMockSpawn(handler) {
  return (bin, args, options) => {
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.stdin = new PassThrough()
    child.kill = () => {}
    let stdin = ""
    child.stdin.setEncoding("utf8")
    child.stdin.on("data", (chunk) => { stdin += chunk })
    child.stdin.on("end", () => {
      process.nextTick(() => handler({ bin, args, options, stdin, child }))
    })
    return child
  }
}

test("sdk/agent-context parses empty/legacy/memory inputs, preserves alternation, and compacts over budget", () => {
  assert.deepEqual(parseAgentContext(undefined), { isMemory: false, history: [], staticData: undefined })
  assert.deepEqual(parseAgentContext(null), { isMemory: false, history: [], staticData: undefined })
  assert.deepEqual(parseAgentContext({}), { isMemory: false, history: [], staticData: undefined })

  const legacy = parseAgentContext({ project: "demo", env: "prod" })
  assert.equal(legacy.isMemory, false)
  assert.deepEqual(legacy.history, [])
  assert.deepEqual(legacy.staticData, { project: "demo", env: "prod" })

  const dirtyMemory = parseAgentContext({
    __bpContext: AGENT_MEMORY_MARKER,
    version: 1,
    data: { project: "demo" },
    messages: [
      { role: "assistant", text: "orphan" },
      { role: "user", text: "hi" },
      { role: "user", text: "again" },
      { role: "assistant", text: "hello" },
      { role: "user", content: "follow up" },
    ],
  })
  assert.equal(dirtyMemory.isMemory, true)
  assert.deepEqual(dirtyMemory.staticData, { project: "demo" })
  assert.deepEqual(dirtyMemory.history, [
    { role: "user", text: "hi\n\nagain" },
    { role: "assistant", text: "hello" },
    { role: "user", text: "follow up" },
  ])

  // Guarantees alternating roles even if hand-edited history ended with user
  const providerMsgs = buildProviderMessages(dirtyMemory.history, { text: "next question" })
  assert.equal(providerMsgs.length, 3)
  assert.equal(providerMsgs[0].role, "user")
  assert.equal(providerMsgs[1].role, "assistant")
  assert.equal(providerMsgs[2].role, "user")
  assert.match(providerMsgs[2].text, /follow up[\s\S]*next question/)

  // Compacts oldest turns under small budget while keeping newest turn intact
  let mem = parseAgentContext(undefined)
  for (let i = 1; i <= 6; i++) {
    const updated = buildUpdatedAgentContext({
      parsedContext: mem,
      userText: "TURN_" + i + "_" + "U".repeat(900),
      assistantText: "REPLY_" + i + "_" + "A".repeat(900),
      imagePaths: i === 6 ? ["/tmp/shot.png"] : [],
      maxContextChars: 4200,
    })
    mem = parseAgentContext(updated)
    if (i === 6) {
      assert.equal(updated.__bpContext, AGENT_MEMORY_MARKER)
      assert.ok(updated.meta?.compacted)
      assert.ok(updated.messages.length < 12)
      assert.ok(updated.messages[updated.messages.length - 2].text.includes("TURN_6_"))
      assert.ok(updated.messages[updated.messages.length - 2].text.includes("shot.png"))
      assert.ok(updated.messages[updated.messages.length - 1].text.includes("REPLY_6_"))
    }
  }

  assert.equal(formatHistoryPrompt([]), "")
  const promptText = formatHistoryPrompt([
    { role: "user", text: "我叫小明" },
    { role: "assistant", text: "你好小明" },
  ])
  assert.match(promptText, /\[历史对话上下文\]/)
  assert.match(promptText, /\[用户\]\n我叫小明/)
  assert.match(promptText, /\[助手\]\n你好小明/)
})

test("in-memory Agent chaining passes native multi-turn messages and omits context output when unconnected", async () => {
  const capturedCalls = []
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body)
    capturedCalls.push({ url, body })
    if (capturedCalls.length === 1) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: "记住了，你叫小明。" } }] }),
      }
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: "你刚才说过你叫小明。" }] } }],
      }),
    }
  }

  const services = createServices({
    demo: false,
    fetchImpl: fakeFetch,
    settings: {
      providers: {
        deepseek: { apiKey: "sk-ds", model: "deepseek-chat" },
        gemini: { authMode: "api-key", apiKey: "gm-key", model: "gemini-2.5-flash" },
      },
      agents: [
        { id: "ag-ds", name: "DS", provider: "deepseek", model: "deepseek-chat", systemPrompt: "系统A", skills: [], mcpServers: [], maxSteps: 4 },
        { id: "ag-gm", name: "GM", provider: "gemini", model: "gemini-2.5-flash", systemPrompt: "系统B", skills: [], mcpServers: [], maxSteps: 4 },
      ],
    },
  })

  // Agent1.context (connected) -> Agent2.context (in); Agent2.context (out) is NOT connected!
  const doc = {
    formatVersion: 1,
    name: "memory-chain",
    variables: [],
    nodes: [
      { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {}, custom: [] },
      { id: "seed", typeId: "json.parse", version: 1, x: 0, y: 180, config: { text: '{"project":"BPStudio"}' }, custom: [] },
      { id: "ag1", typeId: "ai.agent", version: 1, x: 240, y: 0, config: { agentId: "ag-ds", prompt: "我叫小明" }, custom: [] },
      { id: "ag2", typeId: "ai.agent", version: 1, x: 520, y: 0, config: { agentId: "ag-gm", prompt: "我叫什么？" }, custom: [] },
    ],
    edges: [
      { from: { nodeId: "start", pinId: "done" }, to: { nodeId: "ag1", pinId: "in" } },
      { from: { nodeId: "seed", pinId: "document" }, to: { nodeId: "ag1", pinId: "context" } },
      { from: { nodeId: "ag1", pinId: "done" }, to: { nodeId: "ag2", pinId: "in" } },
      { from: { nodeId: "ag1", pinId: "context" }, to: { nodeId: "ag2", pinId: "context" } },
    ],
  }

  const events = []
  await runBlueprint(doc, { registry: createRegistry(), services, captureInputs: true, onEvent: (e) => events.push(e) })

  assert.equal(capturedCalls.length, 2)
  // Turn 1 (DeepSeek): system + user (with legacy static context)
  assert.equal(capturedCalls[0].body.messages.length, 2)
  assert.match(capturedCalls[0].body.messages[1].content, /我叫小明[\s\S]*上下文数据[\s\S]*BPStudio/)

  // Turn 2 (Gemini): native multi-turn contents [user1, model1, user2] without duplicating static context
  const geminiContents = capturedCalls[1].body.contents
  assert.equal(geminiContents.length, 3)
  assert.equal(geminiContents[0].role, "user")
  assert.match(geminiContents[0].parts[0].text, /我叫小明/)
  assert.equal(geminiContents[1].role, "model")
  assert.equal(geminiContents[1].parts[0].text, "记住了，你叫小明。")
  assert.equal(geminiContents[2].role, "user")
  assert.equal(geminiContents[2].parts[0].text, "我叫什么？")

  // Agent1 had context output connected -> emits context in replaySnapshot
  const ag1Final = events.filter((e) => e.type === "node" && e.nodeId === "ag1" && e.state.phase === "completed").pop()
  assert.equal(ag1Final.state.replaySnapshot.outputValues.context.__bpContext, AGENT_MEMORY_MARKER)
  assert.equal(ag1Final.state.replaySnapshot.outputValues.context.turns, 1)
  assert.deepEqual(ag1Final.state.replaySnapshot.outputValues.context.data, { project: "BPStudio" })

  // Agent2 had NO context output edge -> MUST NOT emit context into outputs or replaySnapshot (no run-cache leak!)
  const ag2Final = events.filter((e) => e.type === "node" && e.nodeId === "ag2" && e.state.phase === "completed").pop()
  assert.equal(Object.hasOwn(ag2Final.state.replaySnapshot.outputValues, "context"), false)
  assert.equal(Object.hasOwn(ag2Final.state.outputs ?? {}, "context"), false)
  assert.equal(Object.hasOwn(ag2Final.state.outputDetails ?? {}, "context"), false)

  const ag2InputTrace = events.find((e) => e.type === "node-trace" && e.nodeId === "ag2" && e.entry.kind === "input")
  assert.equal(ag2InputTrace.entry.data.memoryMessages, 2)
  assert.equal(ag2InputTrace.entry.data.emitContext, false)

  // Single-node run respects graph connectivity for context output pin
  const demoServices = createServices({
    demo: true,
    settings: {
      agents: [
        { id: "ag-ds", name: "DS", provider: "deepseek", model: "deepseek-chat", systemPrompt: "系统A", skills: [], mcpServers: [], maxSteps: 4 },
        { id: "ag-gm", name: "GM", provider: "gemini", model: "gemini-2.5-flash", systemPrompt: "系统B", skills: [], mcpServers: [], maxSteps: 4 },
      ],
    },
  })
  const singleAg1Events = []
  await runBlueprint(doc, {
    registry: createRegistry(),
    services: demoServices,
    captureInputs: true,
    singleNode: { nodeId: "ag1", snapshot: ag1Final.state.replaySnapshot },
    onEvent: (e) => singleAg1Events.push(e),
  })
  const singleAg1Final = singleAg1Events.filter((e) => e.type === "node" && e.nodeId === "ag1" && e.state.phase === "completed").pop()
  assert.equal(singleAg1Final.state.replaySnapshot.outputValues.context.__bpContext, AGENT_MEMORY_MARKER)

  const singleAg2Events = []
  await runBlueprint(doc, {
    registry: createRegistry(),
    services: demoServices,
    captureInputs: true,
    singleNode: { nodeId: "ag2", snapshot: ag2Final.state.replaySnapshot },
    onEvent: (e) => singleAg2Events.push(e),
  })
  const singleAg2Final = singleAg2Events.filter((e) => e.type === "node" && e.nodeId === "ag2" && e.state.phase === "completed").pop()
  assert.equal(Object.hasOwn(singleAg2Final.state.replaySnapshot.outputValues, "context"), false)
})

test("ForEach loop maintains pure in-memory conversation via JSON variable starting from empty {}", async () => {
  const seenMessageCounts = []
  const seenUserTexts = []
  const fakeFetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    const nonSystem = body.messages.filter((m) => m.role !== "system")
    seenMessageCounts.push(nonSystem.length)
    seenUserTexts.push(nonSystem[nonSystem.length - 1].content)
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: "收到第" + seenMessageCounts.length + "轮" } }] }),
    }
  }

  const services = createServices({
    demo: false,
    fetchImpl: fakeFetch,
    settings: {
      providers: { deepseek: { apiKey: "sk-ds", model: "deepseek-chat" } },
      agents: [{ id: "ag", name: "LoopAgent", provider: "deepseek", model: "deepseek-chat", systemPrompt: "", skills: [], mcpServers: [], maxSteps: 2 }],
    },
  })

  const doc = {
    formatVersion: 1,
    name: "loop-memory",
    variables: [
      { id: "var_mem", name: "对话记忆", type: "JSON", defaultValue: {} },
    ],
    nodes: [
      { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {}, custom: [] },
      { id: "p1", typeId: "data.text", version: 1, x: 0, y: 120, config: { text: "第一句" }, custom: [] },
      { id: "p2", typeId: "data.text", version: 1, x: 0, y: 200, config: { text: "第二句" }, custom: [] },
      { id: "p3", typeId: "data.text", version: 1, x: 0, y: 280, config: { text: "第三句" }, custom: [] },
      { id: "list", typeId: "data.list", version: 1, x: 160, y: 200, config: {}, custom: [] },
      { id: "each", typeId: "flow.foreach", version: 1, x: 320, y: 0, config: { concurrency: 1 }, custom: [] },
      { id: "getMem", typeId: "data.variable.get", version: 1, x: 480, y: 180, config: { variableId: "var_mem" }, custom: [] },
      { id: "ag", typeId: "ai.agent", version: 1, x: 640, y: 0, config: { agentId: "ag" }, custom: [] },
      { id: "setMem", typeId: "data.variable.set", version: 1, x: 880, y: 0, config: { variableId: "var_mem" }, custom: [] },
    ],
    edges: [
      { from: { nodeId: "start", pinId: "done" }, to: { nodeId: "each", pinId: "in" } },
      { from: { nodeId: "p1", pinId: "text" }, to: { nodeId: "list", pinId: "images" } },
      { from: { nodeId: "p2", pinId: "text" }, to: { nodeId: "list", pinId: "images" } },
      { from: { nodeId: "p3", pinId: "text" }, to: { nodeId: "list", pinId: "images" } },
      { from: { nodeId: "list", pinId: "items" }, to: { nodeId: "each", pinId: "items" } },
      { from: { nodeId: "each", pinId: "each" }, to: { nodeId: "ag", pinId: "in" } },
      { from: { nodeId: "each", pinId: "item" }, to: { nodeId: "ag", pinId: "prompt" } },
      { from: { nodeId: "getMem", pinId: "value" }, to: { nodeId: "ag", pinId: "context" } },
      { from: { nodeId: "ag", pinId: "done" }, to: { nodeId: "setMem", pinId: "in" } },
      { from: { nodeId: "ag", pinId: "context" }, to: { nodeId: "setMem", pinId: "value" } },
    ],
  }

  await runBlueprint(doc, { registry: createRegistry(), services })
  assert.deepEqual(seenMessageCounts, [1, 3, 5])
  assert.deepEqual(seenUserTexts, ["第一句", "第二句", "第三句"], "empty {} default variable should not inject 上下文数据")
})

test("explicit disk memory flow persists via file.write-json and resumes across runs via file.json(allowMissing)", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bpstudio-mem-"))
  try {
    const calls = []
    const fakeFetch = async (_url, init) => {
      const body = JSON.parse(init.body)
      calls.push(body.messages)
      const reply = calls.length === 1 ? "好的，我记住暗号是 7355。" : "你上次告诉我的暗号是 7355。"
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: reply } }] }) }
    }
    const makeServices = () => createServices({
      root: tmpDir,
      demo: false,
      fetchImpl: fakeFetch,
      settings: {
        providers: { deepseek: { apiKey: "sk-ds", model: "deepseek-chat" } },
        agents: [{ id: "ag", name: "DiskAgent", provider: "deepseek", model: "deepseek-chat", systemPrompt: "", skills: [], mcpServers: [], maxSteps: 2 }],
      },
    })

    const makeDoc = (promptText, allowMissing = true) => ({
      formatVersion: 1,
      name: "disk-memory",
      variables: [],
      nodes: [
        { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {}, custom: [] },
        { id: "load", typeId: "file.json", version: 1, x: 180, y: 0, config: { path: "agent-memory.json", allowMissing }, custom: [] },
        { id: "ag", typeId: "ai.agent", version: 1, x: 400, y: 0, config: { agentId: "ag", prompt: promptText }, custom: [] },
        { id: "save", typeId: "file.write-json", version: 1, x: 660, y: 0, config: { path: "agent-memory.json" }, custom: [] },
      ],
      edges: [
        { from: { nodeId: "start", pinId: "done" }, to: { nodeId: "load", pinId: "in" } },
        { from: { nodeId: "load", pinId: "done" }, to: { nodeId: "ag", pinId: "in" } },
        { from: { nodeId: "load", pinId: "document" }, to: { nodeId: "ag", pinId: "context" } },
        { from: { nodeId: "ag", pinId: "done" }, to: { nodeId: "save", pinId: "in" } },
        { from: { nodeId: "ag", pinId: "context" }, to: { nodeId: "save", pinId: "document" } },
      ],
    })

    // Default allowMissing: false still throws ENOENT when file does not exist
    await assert.rejects(
      runBlueprint(makeDoc("测试报错", false), { registry: createRegistry(), services: makeServices() }),
      /ENOENT/,
    )

    // Run 1: file missing -> returns {} -> runs agent -> writes agent-memory.json
    await runBlueprint(makeDoc("记住暗号 7355", true), { registry: createRegistry(), services: makeServices() })
    const saved1 = JSON.parse(await fs.readFile(path.join(tmpDir, "agent-memory.json"), "utf8"))
    assert.equal(saved1.__bpContext, AGENT_MEMORY_MARKER)
    assert.equal(saved1.turns, 1)
    assert.equal(saved1.messages.length, 2)

    // Run 2: reloads agent-memory.json from disk -> sees Run 1's conversation -> writes 2-turn memory back
    await runBlueprint(makeDoc("暗号是多少？", true), { registry: createRegistry(), services: makeServices() })
    assert.equal(calls.length, 2)
    assert.equal(calls[1].length, 3)
    assert.equal(calls[1][0].content, "记住暗号 7355")
    assert.equal(calls[1][1].content, "好的，我记住暗号是 7355。")
    assert.equal(calls[1][2].content, "暗号是多少？")

    const saved2 = JSON.parse(await fs.readFile(path.join(tmpDir, "agent-memory.json"), "utf8"))
    assert.equal(saved2.turns, 2)
    assert.equal(saved2.messages.length, 4)
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test("Codex CLI (--ephemeral) and Antigravity CLI inject portable history and hand off memory across providers", async () => {
  let codexExec = null
  const codexRunner = createCodexCliRunner({
    root: process.cwd(),
    spawnImpl: makeMockSpawn(({ args, stdin, child }) => {
      codexExec = { args, stdin }
      child.stdout.write(JSON.stringify({ type: "turn.started" }) + "\n")
      child.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Codex已记录结论X" } }) + "\n")
      child.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\n")
      child.stdout.end()
      child.emit("close", 0)
    }),
  })

  let agyExec = null
  const agyRunner = createAntigravityCliRunner({
    root: process.cwd(),
    spawnImpl: makeMockSpawn(({ args, stdin, child }) => {
      agyExec = { args, stdin }
      child.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Antigravity已接力结论X" } }) + "\n")
      child.stdout.end()
      child.emit("close", 0)
    }),
  })

  const services = createServices({
    root: process.cwd(),
    demo: false,
    codexCliRunner: codexRunner,
    antigravityCliRunner: agyRunner,
    settings: {
      providers: {
        codex: { authMode: "codex-cli", cliPath: "codex", sandbox: "read-only" },
        gemini: { authMode: "antigravity-cli", cliPath: "agy", sandbox: "read-only" },
      },
    },
  })

  const doc = {
    formatVersion: 1,
    name: "cli-handoff",
    variables: [],
    nodes: [
      { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {}, custom: [] },
      { id: "codex", typeId: "ai.agent", version: 1, x: 200, y: 0, config: { agentId: "agent-codex", prompt: "分析模块 A" }, custom: [] },
      { id: "agy", typeId: "ai.agent", version: 1, x: 460, y: 0, config: { agentId: "agent-gemini", prompt: "基于上文总结" }, custom: [] },
      { id: "log", typeId: "debug.log", version: 1, x: 720, y: 0, config: { label: "ctx" }, custom: [] },
    ],
    edges: [
      { from: { nodeId: "start", pinId: "done" }, to: { nodeId: "codex", pinId: "in" } },
      { from: { nodeId: "codex", pinId: "done" }, to: { nodeId: "agy", pinId: "in" } },
      { from: { nodeId: "codex", pinId: "context" }, to: { nodeId: "agy", pinId: "context" } },
      { from: { nodeId: "agy", pinId: "done" }, to: { nodeId: "log", pinId: "in" } },
      { from: { nodeId: "agy", pinId: "context" }, to: { nodeId: "log", pinId: "value" } },
    ],
  }

  const events = []
  await runBlueprint(doc, { registry: createRegistry(), services, captureInputs: true, onEvent: (e) => events.push(e) })

  assert.ok(codexExec.args.includes("--ephemeral"), "Codex CLI must remain ephemeral (never write ~/.codex sessions)")
  const agyPayload = JSON.parse(agyExec.stdin.trim())
  assert.match(agyPayload.message.content, /\[历史对话上下文\]/)
  assert.match(agyPayload.message.content, /\[用户\]\n分析模块 A/)
  assert.match(agyPayload.message.content, /\[助手\]\nCodex已记录结论X/)
  assert.match(agyPayload.message.content, /\[任务提示词\]\n基于上文总结/)

  const agyFinal = events.filter((e) => e.type === "node" && e.nodeId === "agy" && e.state.phase === "completed").pop()
  assert.equal(agyFinal.state.replaySnapshot.outputValues.context.turns, 2)
  assert.equal(agyFinal.state.replaySnapshot.outputValues.context.messages.length, 4)
})

test("Antigravity CLI runner parses step_update traces and surfaces denied_actions on empty response", async () => {
  const traces = []
  const okRunner = createAntigravityCliRunner({
    root: process.cwd(),
    spawnImpl: makeMockSpawn(({ child }) => {
      child.stdout.write(JSON.stringify({
        event: "step_update",
        step_update: { step_type: "tool", state: "ACTIVE", tool_name: "read_file", tool_info: { parameters: { Path: "a.png" } } },
      }) + "\n")
      child.stdout.write(JSON.stringify({
        event: "step_update",
        step_update: { step_type: "tool", state: "DONE", tool_name: "read_file", tool_info: { output: "ok" } },
      }) + "\n")
      child.stdout.write(JSON.stringify({
        event: "step_update",
        step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: "{\"ok\":true}" },
      }) + "\n")
      child.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "" } }) + "\n")
      child.stdout.end()
      child.emit("close", 0)
    }),
  })
  const okRes = await okRunner.run({ prompt: "test" }, undefined, { onTrace: (t) => traces.push(t) })
  assert.equal(okRes.response, "{\"ok\":true}")
  assert.equal(okRes.trace.toolCalls.length, 1)
  assert.equal(okRes.trace.toolCalls[0].tool, "read_file")
  assert.ok(traces.some((t) => t.kind === "tool" && t.status === "completed"))

  let retryAttempt = 0
  const retryPrompts = []
  const retryTraces = []
  const recoveringRunner = createAntigravityCliRunner({
    root: process.cwd(),
    spawnImpl: makeMockSpawn(({ child, stdin }) => {
      retryAttempt++
      retryPrompts.push(JSON.parse(stdin.trim()).message.content)
      if (retryAttempt === 1) {
        child.stdout.write(JSON.stringify({
          event: "result",
          result: { status: "SUCCESS", response: "", denied_actions: [{ action: "command", display_name: "Bash" }] },
        }) + "\n")
      } else {
        child.stdout.write(JSON.stringify({
          event: "result",
          result: { status: "SUCCESS", response: "{\"recovered\":true}" },
        }) + "\n")
      }
      child.stdout.end()
      child.emit("close", 0)
    }),
  })
  const recovered = await recoveringRunner.run({ prompt: "规划 JSON" }, undefined, { onTrace: (t) => retryTraces.push(t) })
  assert.equal(retryAttempt, 2)
  assert.equal(retryPrompts[0], "规划 JSON")
  assert.match(retryPrompts[1], /严格禁止调用 Bash/)
  assert.equal(recovered.response, "{\"recovered\":true}")
  assert.equal(recovered.trace.retriedAfterDenied, "Bash")
  assert.ok(retryTraces.some((t) => t.title.includes("无工具自动重试")))

  const deniedRunner = createAntigravityCliRunner({
    root: process.cwd(),
    spawnImpl: makeMockSpawn(({ child }) => {
      child.stdout.write(JSON.stringify({
        event: "result",
        result: { status: "SUCCESS", response: "", denied_actions: [{ action: "command", display_name: "Bash" }] },
      }) + "\n")
      child.stdout.end()
      child.emit("close", 0)
    }),
  })
  await assert.rejects(
    () => deniedRunner.run({ prompt: "test" }),
    /未授权操作（Bash）/,
  )
  const sandboxWarnTraces = []
  await assert.rejects(
    () => deniedRunner.run({ prompt: "test", sandbox: "read-only", approveForMe: true }, undefined, { onTrace: (t) => sandboxWarnTraces.push(t) }),
    /只读（read-only）/,
  )
  assert.ok(sandboxWarnTraces.some((t) => t.title.includes("沙箱边界提示")))
})

test("Antigravity CLI runner automatically retries transient empty conversation id startup failures safely", async () => {
  // 1. Recovers when initial startup returns empty conversation id before any turns/tools
  let calls = 0
  const traces = []
  const logs = []
  const flakyRunner = createAntigravityCliRunner({
    root: process.cwd(),
    startupRetries: 2,
    startupRetryDelayMs: 0,
    spawnImpl: makeMockSpawn(({ child }) => {
      calls++
      if (calls <= 2) {
        child.stderr.write("failed to start conversation: backend returned an empty conversation id\n")
        child.stderr.end()
        child.stdout.end()
        child.emit("close", 1)
        return
      }
      child.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "{\"ok\":true}" } }) + "\n")
      child.stdout.end()
      child.emit("close", 0)
    }),
  })
  const okOut = await flakyRunner.run({ prompt: "设计布局" }, undefined, {
    log: (msg, level) => logs.push({ msg, level }),
    onTrace: (t) => traces.push(t),
  })
  assert.equal(calls, 3)
  assert.equal(okOut.response, "{\"ok\":true}")
  assert.equal(okOut.trace.startupRetries, 2)
  assert.equal(traces.filter((t) => t.title === "Antigravity CLI 启动会话重试").length, 2)
  assert.ok(logs.some((l) => l.level === "warn" && l.msg.includes("empty conversation id")))

  // 2. Surfaces actionable message after exhausting retries
  let exhaustedCalls = 0
  const exhaustedRunner = createAntigravityCliRunner({
    root: process.cwd(),
    startupRetries: 2,
    startupRetryDelayMs: 0,
    spawnImpl: makeMockSpawn(({ child }) => {
      exhaustedCalls++
      child.stdout.write(JSON.stringify({
        event: "result",
        result: { status: "ERROR", error: "failed to start conversation: backend returned an empty conversation id" },
      }) + "\n")
      child.stdout.end()
      child.emit("close", 0)
    }),
  })
  await assert.rejects(
    () => exhaustedRunner.run({ prompt: "设计布局" }),
    /Antigravity CLI 执行失败：failed to start conversation: backend returned an empty conversation id（已自动重试 2 次/,
  )
  assert.equal(exhaustedCalls, 3)

  // 3. Never retries if tools/turns already started (idempotency guard)
  let afterTurnCalls = 0
  const afterTurnRunner = createAntigravityCliRunner({
    root: process.cwd(),
    startupRetries: 2,
    startupRetryDelayMs: 0,
    spawnImpl: makeMockSpawn(({ child }) => {
      afterTurnCalls++
      child.stdout.write(JSON.stringify({
        event: "step_update",
        step_update: { step_type: "tool", state: "DONE", tool_name: "write_file", tool_info: { output: "ok" } },
      }) + "\n")
      child.stdout.write(JSON.stringify({
        event: "result",
        result: { status: "ERROR", error: "failed to start conversation: backend returned an empty conversation id" },
      }) + "\n")
      child.stdout.end()
      child.emit("close", 0)
    }),
  })
  await assert.rejects(
    () => afterTurnRunner.run({ prompt: "写文件" }),
    /Antigravity CLI 执行失败：failed to start conversation: backend returned an empty conversation id$/,
  )
  assert.equal(afterTurnCalls, 1)
})
