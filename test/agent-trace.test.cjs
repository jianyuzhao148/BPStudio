"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const { EventEmitter } = require("node:events")
const { PassThrough } = require("node:stream")
const { runBlueprint } = require("../core/engine.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { createServices } = require("../host/services.cjs")
const { createCodexCliRunner } = require("../host/codex-cli.cjs")
const { createAntigravityCliRunner } = require("../host/antigravity-cli.cjs")
const { pin, action, describe } = require("../sdk/node.cjs")

function makeFakeSpawn(stdoutLines, exitCode = 0) {
  return () => {
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.stdin = new PassThrough()
    child.kill = () => {}
    process.nextTick(() => {
      for (const line of stdoutLines) {
        child.stdout.write((typeof line === "string" ? line : JSON.stringify(line)) + "\n")
      }
      child.stdout.end()
      child.stderr.end()
      child.emit("close", exitCode)
    })
    return child
  }
}

test("engine ctx.trace enforces 16KB text cap, 200-event cap, subgraph forwarding, and populates outputDetails", async () => {
  const tracePlugin = {
    group: "TraceTest",
    meta: { id: "trace-test", name: "Trace Test", version: "1.0.0", source: "external", namespace: "tracetest" },
    nodes: [{
      id: "tracetest.emit",
      label: "Emit Traces",
      mode: "action",
      inputs: [pin("in", "执行", "Exec", true)],
      outputs: [pin("done", "完成", "Exec"), pin("big", "大文本", "Text")],
      steps: describe(["work"], ["执行"]),
      async run(ctx) {
        await ctx.step("work", () => {
          ctx.trace({ kind: "tool", title: "oversized", detail: "X".repeat(20000), data: { raw: "Y".repeat(20000) } })
          for (let i = 0; i < 205; i++) {
            ctx.trace({ kind: "info", title: "tick-" + i })
          }
        })
        return action({ big: "Z".repeat(18000) })
      },
    }],
  }

  const registry = createRegistry([tracePlugin])
  const doc = {
    formatVersion: 1,
    name: "trace-caps",
    variables: [],
    subgraphs: [{
      id: "sg-trace",
      name: "TraceSub",
      inputs: [],
      outputs: [{ id: "big", label: "大文本", type: "Text" }],
      variables: [],
      nodes: [
        { id: "in", typeId: "subgraph.input", version: 1, x: 0, y: 0, config: {}, custom: [] },
        { id: "emit", typeId: "tracetest.emit", version: 1, x: 200, y: 0, config: {}, custom: [] },
        { id: "out", typeId: "subgraph.output", version: 1, x: 400, y: 0, config: {}, custom: [] },
      ],
      edges: [
        { from: { nodeId: "in", pinId: "done" }, to: { nodeId: "emit", pinId: "in" } },
        { from: { nodeId: "emit", pinId: "done" }, to: { nodeId: "out", pinId: "in" } },
        { from: { nodeId: "emit", pinId: "big" }, to: { nodeId: "out", pinId: "big" } },
      ],
    }],
    nodes: [
      { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {}, custom: [] },
      { id: "call", typeId: "flow.subgraph", version: 1, x: 200, y: 0, config: { subgraphId: "sg-trace" }, custom: [] },
    ],
    edges: [{ from: { nodeId: "start", pinId: "done" }, to: { nodeId: "call", pinId: "in" } }],
  }

  const events = []
  await runBlueprint(doc, { registry, services: createServices({ demo: true }), onEvent: (e) => events.push(e) })

  const traceEvents = events.filter((e) => e.type === "node-trace" && e.nodeId === "emit" && e.subgraphId === "sg-trace")
  assert.equal(traceEvents.length, 200, "should cap trace events at 200 per activation")
  assert.ok(traceEvents[0].entry.detail.includes("已截断"), "detail > 16KB should be truncated")
  assert.ok(traceEvents[0].entry.detail.length < 16500)
  assert.ok(traceEvents[0].entry.data.raw.includes("已截断"), "nested data string > 16KB should be truncated")

  const finalNodeEvent = events.filter((e) => e.type === "node" && e.nodeId === "emit" && e.state.phase === "completed").pop()
  assert.equal(finalNodeEvent.state.traceTruncated, 6)
  assert.equal(finalNodeEvent.state.outputDetails.big.truncated, true)
  assert.equal(finalNodeEvent.state.outputDetails.big.totalLength, 18000)
})

test("API agent runtime streams input snapshot, reasoning, MCP tool calls and final reply without altering prompt", async () => {
  const capturedBodies = []
  let callNum = 0
  const fakeFetch = async (_url, init) => {
    capturedBodies.push(JSON.parse(init.body))
    callNum++
    if (callNum === 1) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          usage: { prompt_tokens: 120, completion_tokens: 45 },
          choices: [{
            message: {
              reasoning_content: "先查一下清单再汇总",
              content: "准备调用统计工具",
              tool_calls: [{ id: "tc-1", function: { name: "mcp_0_list_items", arguments: '{"dir":"assets"}' } }],
            },
          }],
        }),
      }
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        usage: { prompt_tokens: 210, completion_tokens: 30 },
        choices: [{ message: { content: "已完成检查，共 3 个资源。" } }],
      }),
    }
  }

  const fakeMcp = () => ({
    name: "LocalAssets",
    async connect() {},
    async listTools() { return [{ name: "list_items", description: "列出资源", inputSchema: { type: "object" } }] },
    async callTool(_name, args) { return "FOUND_ASSETS(" + args.dir + "): " + "A".repeat(400) },
    async close() {},
  })

  const services = createServices({
    demo: false,
    fetchImpl: fakeFetch,
    mcpClientFactory: fakeMcp,
    settings: {
      providers: { deepseek: { apiKey: "sk-test", model: "deepseek-reasoner" } },
      mcpServers: [{ id: "srv-assets", name: "LocalAssets", transport: "http", url: "http://127.0.0.1:9999/mcp" }],
      agents: [{
        id: "agent-deepseek",
        name: "DeepSeek 审查",
        provider: "deepseek",
        model: "deepseek-reasoner",
        systemPrompt: "严格审查资源",
        skills: [],
        mcpServers: ["srv-assets"],
        maxSteps: 4,
      }],
    },
  })

  const registry = createRegistry()
  const doc = {
    formatVersion: 1,
    name: "api-trace",
    variables: [],
    nodes: [
      { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {}, custom: [] },
      { id: "ag", typeId: "ai.agent", version: 1, x: 240, y: 0, config: { agentId: "agent-deepseek", prompt: "检查 assets 目录" }, custom: [] },
    ],
    edges: [{ from: { nodeId: "start", pinId: "done" }, to: { nodeId: "ag", pinId: "in" } }],
  }

  const events = []
  await runBlueprint(doc, { registry, services, onEvent: (e) => events.push(e) })

  assert.equal(capturedBodies[0].messages[1].content, "检查 assets 目录", "prompt must not be mutated for telemetry")
  const traces = events.filter((e) => e.type === "node-trace" && e.nodeId === "ag").map((e) => e.entry)
  assert.equal(traces[0].kind, "input")
  assert.equal(traces[0].data.prompt, "检查 assets 目录")
  assert.ok(traces.some((t) => t.kind === "reasoning" && t.detail.includes("先查一下清单")))
  const toolDone = traces.find((t) => t.kind === "tool" && t.status === "completed")
  assert.ok(toolDone, "should emit completed tool trace")
  assert.equal(toolDone.data.arguments.dir, "assets")
  assert.ok(toolDone.detail.length > 400, "tool output should NOT be truncated to 120 chars")
  assert.ok(traces.some((t) => t.kind === "message" && t.detail.includes("已完成检查")))
})

test("Codex CLI and Antigravity CLI runners stream full native JSONL telemetry into onTrace", async () => {
  const codexTrace = []
  const codexRunner = createCodexCliRunner({
    spawnImpl: makeFakeSpawn([
      { type: "turn.started" },
      { type: "item.completed", item: { type: "reasoning", text: "分析配置文件差异" } },
      { type: "item.started", item: { type: "command_execution", command: "git status" } },
      { type: "item.completed", item: { type: "command_execution", command: "git status", exit_code: 0, aggregated_output: "M src/app.js" } },
      { type: "item.completed", item: { type: "file_change", changes: [{ kind: "update", path: "src/app.js" }] } },
      { type: "item.completed", item: { type: "agent_message", text: "全部检查通过" } },
      { type: "turn.completed", usage: { input_tokens: 500, output_tokens: 80 } },
    ]),
  })
  const codexOut = await codexRunner.run({ prompt: "检查仓库" }, undefined, { onTrace: (e) => codexTrace.push(e) })
  assert.equal(codexOut.response, "全部检查通过")
  assert.equal(codexOut.trace.fileChanges.length, 1)
  assert.equal(codexOut.trace.usage.input_tokens, 500)
  assert.ok(codexTrace.some((e) => e.kind === "reasoning" && e.detail.includes("分析配置文件")))
  assert.ok(codexTrace.some((e) => e.kind === "tool" && e.status === "completed" && e.detail.includes("M src/app.js")))
  assert.ok(codexTrace.some((e) => e.kind === "file" && e.data.changes[0].path === "src/app.js"))

  const agyTrace = []
  const agyRunner = createAntigravityCliRunner({
    spawnImpl: makeFakeSpawn([
      { event: "turn.started" },
      { event: "thought", text: "先读取图片尺寸信息" },
      { event: "tool_call", name: "read_file", arguments: { path: "meta.json" } },
      { event: "tool_result", name: "read_file", output: '{"width":1024}' },
      { event: "file_change", path: "report.md", action: "create" },
      { event: "result", result: { status: "SUCCESS", response: "审核完成" } },
    ]),
  })
  const agyOut = await agyRunner.run({ prompt: "审核素材" }, undefined, { onTrace: (e) => agyTrace.push(e) })
  assert.equal(agyOut.response, "审核完成")
  assert.equal(agyOut.trace.turns, 1)
  assert.equal(agyOut.trace.toolCalls.length, 1)
  assert.equal(agyOut.trace.fileChanges.length, 1)
  assert.ok(agyTrace.some((e) => e.kind === "reasoning" && e.detail.includes("读取图片尺寸")))
  assert.ok(agyTrace.some((e) => e.kind === "tool" && e.status === "completed" && e.detail.includes("1024")))
  assert.ok(agyTrace.some((e) => e.kind === "file" && e.data.changes[0].path === "report.md"))
})
