"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const { extractJsonValue, validateJsonSchema, verifyStructuredOutput } = require("../sdk/json-contract.cjs")
const { compactHeadTail, compactConversationHistory } = require("../host/agent-runtime.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { createServices } = require("../host/services.cjs")
const { diagnoseDocument } = require("../core/diagnostics.cjs")
const { runBlueprint } = require("../core/engine.cjs")

test("json-contract extracts JSON from fences/prose and validates JSON Schema constraints", () => {
  const fromProse = extractJsonValue('分析完成：\n```json\n{"approved": true, "score": 92, "tags": ["ok"]}\n```\n以上。')
  assert.equal(fromProse.ok, true)
  assert.equal(fromProse.value.score, 92)

  const schema = {
    type: "object",
    required: ["approved", "score", "tags"],
    additionalProperties: false,
    properties: {
      approved: { type: "boolean" },
      score: { type: "integer", minimum: 0, maximum: 100 },
      tags: { type: "array", minItems: 1, items: { type: "string" } },
    },
  }
  assert.equal(validateJsonSchema(fromProse.value, schema).ok, true)

  const bad = validateJsonSchema({ approved: "yes", score: 150, extra: 1 }, schema)
  assert.equal(bad.ok, false)
  assert.ok(bad.errors.some((e) => e.includes("$.approved")))
  assert.ok(bad.errors.some((e) => e.includes("$.score")))
  assert.ok(bad.errors.some((e) => e.includes("tags")))
  assert.ok(bad.errors.some((e) => e.includes("extra")))

  const passive = verifyStructuredOutput("plain text reply", "text")
  assert.equal(passive.ok, true)
  assert.equal(passive.value, null)
})

test("context hygiene compacts oversized MCP tool outputs head+tail and trims old history under soft budget", async () => {
  const headTail = compactHeadTail("HEAD_START:" + "A".repeat(30000) + ":TAIL_END", 2048)
  assert.equal(headTail.trimmed, true)
  assert.ok(headTail.text.startsWith("HEAD_START:"))
  assert.ok(headTail.text.endsWith(":TAIL_END"))
  assert.ok(headTail.text.length <= 2048)

  const msgs = [
    { role: "user", text: "Initial goal" },
    { role: "assistant", text: "Calling tool 1", toolCalls: [{ id: "1", name: "t", arguments: {} }] },
    { role: "tool", toolCallId: "1", content: "OLD_HEAD_" + "X".repeat(12000) + "_OLD_TAIL" },
    { role: "assistant", text: "Recent assistant" },
    { role: "tool", toolCallId: "2", content: "LATEST_RESULT" },
  ]
  const compacted = compactConversationHistory(msgs, 5000)
  assert.equal(compacted.compacted, true)
  assert.ok(msgs[2].content.includes("上下文防护"))
  assert.equal(msgs[4].content, "LATEST_RESULT", "most recent messages should remain untouched")

  // End-to-end API run verifies oversized MCP tool output is compacted before second turn
  const seenToolPayloads = []
  let turnNum = 0
  const fakeFetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    turnNum++
    if (turnNum === 1) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: "", tool_calls: [{ id: "c1", function: { name: "mcp_0_dump", arguments: "{}" } }] } }],
        }),
      }
    }
    const toolMsg = body.messages.find((m) => m.role === "tool")
    seenToolPayloads.push(toolMsg?.content || "")
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: "done" } }] }),
    }
  }

  const fakeMcp = () => ({
    name: "BigDump",
    async connect() {},
    async listTools() { return [{ name: "dump", description: "dump", inputSchema: { type: "object" } }] },
    async callTool() { return "BEGIN_LOG\n" + "B".repeat(35000) + "\nEND_LOG" },
    async close() {},
  })

  const services = createServices({
    demo: false,
    fetchImpl: fakeFetch,
    mcpClientFactory: fakeMcp,
    settings: {
      providers: { deepseek: { apiKey: "sk-test", model: "deepseek-chat" } },
      mcpServers: [{ id: "srv-dump", name: "BigDump", transport: "http", url: "http://127.0.0.1:9999/mcp" }],
      agents: [{ id: "ag", name: "GuardAgent", provider: "deepseek", model: "deepseek-chat", systemPrompt: "", skills: [], mcpServers: ["srv-dump"], maxSteps: 4 }],
    },
  })

  const events = []
  await runBlueprint({
    formatVersion: 1,
    name: "ctx-guard",
    variables: [],
    nodes: [
      { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {}, custom: [] },
      { id: "ag", typeId: "ai.agent", version: 1, x: 240, y: 0, config: { agentId: "ag", prompt: "analyze" }, custom: [] },
    ],
    edges: [{ from: { nodeId: "start", pinId: "done" }, to: { nodeId: "ag", pinId: "in" } }],
  }, { registry: createRegistry(), services, onEvent: (e) => events.push(e) })

  assert.equal(seenToolPayloads.length, 1)
  assert.ok(seenToolPayloads[0].startsWith("BEGIN_LOG"))
  assert.ok(seenToolPayloads[0].endsWith("END_LOG"))
  assert.ok(seenToolPayloads[0].length <= 24 * 1024)
  assert.ok(events.some((e) => e.type === "node-trace" && e.entry.title.includes("工具输出裁剪")))
})

test("ai.agent Verifier Loop repairs invalid JSON Schema output and routes exhausted failures to failed branch", async () => {
  const schema = JSON.stringify({
    type: "object",
    required: ["passed", "reason"],
    properties: {
      passed: { type: "boolean" },
      reason: { type: "string", minLength: 1 },
    },
  })

  // Case 1: Turn 1 returns invalid JSON, repair attempt 1 succeeds and populates json pin
  let attempt = 0
  const repairFetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    attempt++
    if (attempt === 1) {
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"passed": "yes"}' } }] }) }
    }
    const lastUser = body.messages[body.messages.length - 1]?.content || ""
    assert.ok(lastUser.includes("reason"), "repair prompt should feed back exact missing field error")
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"passed": true, "reason": "ok"}' } }] }) }
  }

  const makeServices = (fetchImpl) => createServices({
    demo: false,
    fetchImpl,
    settings: {
      providers: { deepseek: { apiKey: "sk-test", model: "deepseek-chat" } },
      agents: [{ id: "ag", name: "Checker", provider: "deepseek", model: "deepseek-chat", systemPrompt: "审查", skills: [], mcpServers: [], maxSteps: 4 }],
    },
  })

  const registry = createRegistry()
  const events1 = []
  await runBlueprint({
    formatVersion: 1,
    name: "repair-pass",
    variables: [],
    nodes: [
      { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {}, custom: [] },
      { id: "ag", typeId: "ai.agent", version: 1, x: 240, y: 0, config: { agentId: "ag", prompt: "check", outputFormat: "json-schema", outputSchema: schema, repairAttempts: 2 }, custom: [] },
      { id: "get", typeId: "json.get", version: 1, x: 480, y: 0, config: { path: "reason" }, custom: [] },
      { id: "log", typeId: "debug.log", version: 1, x: 700, y: 0, config: { label: "reason" }, custom: [] },
    ],
    edges: [
      { from: { nodeId: "start", pinId: "done" }, to: { nodeId: "ag", pinId: "in" } },
      { from: { nodeId: "ag", pinId: "done" }, to: { nodeId: "log", pinId: "in" } },
      { from: { nodeId: "ag", pinId: "json" }, to: { nodeId: "get", pinId: "source" } },
      { from: { nodeId: "get", pinId: "text" }, to: { nodeId: "log", pinId: "value" } },
    ],
  }, { registry, services: makeServices(repairFetch), onEvent: (e) => events1.push(e) })

  assert.equal(attempt, 2)
  assert.ok(events1.some((e) => e.type === "node-trace" && e.entry.title.includes("契约修复")))
  assert.ok(events1.some((e) => e.type === "log" && e.message.includes("reason") && e.message.includes("ok")))

  // Case 2: Exhausted repairs route to failed branch with error pin populated
  const alwaysBadFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { content: "not json at all" } }] }),
  })
  const events2 = []
  await runBlueprint({
    formatVersion: 1,
    name: "repair-fail",
    variables: [],
    nodes: [
      { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {}, custom: [] },
      { id: "ag", typeId: "ai.agent", version: 1, x: 240, y: 0, config: { agentId: "ag", prompt: "check", outputFormat: "json-schema", outputSchema: schema, repairAttempts: 1 }, custom: [] },
      { id: "errlog", typeId: "debug.log", version: 1, x: 480, y: 120, config: { label: "caught" }, custom: [] },
    ],
    edges: [
      { from: { nodeId: "start", pinId: "done" }, to: { nodeId: "ag", pinId: "in" } },
      { from: { nodeId: "ag", pinId: "failed" }, to: { nodeId: "errlog", pinId: "in" } },
      { from: { nodeId: "ag", pinId: "error" }, to: { nodeId: "errlog", pinId: "value" } },
    ],
  }, { registry, services: makeServices(alwaysBadFetch), onEvent: (e) => events2.push(e) })

  assert.ok(events2.some((e) => e.type === "log" && e.nodeId === "errlog" && e.message.includes("未满足结构化契约")))

  // Case 3: Static diagnostics catches malformed outputSchema
  const issues = diagnoseDocument({
    formatVersion: 1,
    name: "bad-schema",
    variables: [],
    nodes: [
      { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {}, custom: [] },
      { id: "ag", typeId: "ai.agent", version: 1, x: 240, y: 0, config: { prompt: "ok", outputFormat: "json-schema", outputSchema: "{ broken" }, custom: [] },
    ],
    edges: [{ from: { nodeId: "start", pinId: "done" }, to: { nodeId: "ag", pinId: "in" } }],
  }, registry)
  assert.ok(issues.some((i) => i.nodeId === "ag" && i.severity === "error" && i.code === "invalid-output-schema"))
})
