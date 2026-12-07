"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")
const { createRegistry } = require("../host/bootstrap.cjs")
const { createServices } = require("../host/services.cjs")
const { createNodeBlueprintLoader } = require("../host/blueprint-loader.cjs")
const { createBlueprintToolMcpServer } = require("../host/blueprint-tool-mcp.cjs")
const { createCodexCliRunner } = require("../host/codex-cli.cjs")
const { EventEmitter } = require("node:events")
const { PassThrough } = require("node:stream")
const { runBlueprint } = require("../core/engine.cjs")
const { diagnoseDocument } = require("../core/diagnostics.cjs")
const { compileBlueprintScript, decompileBlueprintToScript } = require("../sdk/bp-script.cjs")
const { coerceBlueprintInputs } = require("../sdk/blueprint-tool.cjs")

function makeChatResponse(message) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{ message }],
    }),
    text: async () => JSON.stringify({ choices: [{ message }] }),
  }
}

test("workflow(..., { description, inputs, outputs }) compiles, executes, diagnoses and round-trips losslessly", async () => {
  const registry = createRegistry()
  const source = [
    'export default workflow("评分判定蓝图", {',
    '  description: "根据分数和阈值判定是否通过",',
    '  inputs: { score: "Number", threshold: { type: "Number", label: "通过线" } },',
    '  outputs: { passed: "Boolean", summary: "Text" },',
    '}, (bp, input) => {',
    '  const check = bp.transform("计算判定", { score: input.score, threshold: input.threshold }, ({ score, threshold }) => {',
    '    const ok = Number(score) >= Number(threshold)',
    '    let summary = "不通过"',
    '    if (ok) summary = "通过"',
    '    return { passed: ok, summary }',
    '  })',
    '  if (check.json.passed) {',
    '    return { passed: true, summary: check.json.summary }',
    '  } else {',
    '    return { passed: false, summary: check.json.summary }',
    '  }',
    '})',
  ].join("\n")

  const doc = compileBlueprintScript(source, registry)
  assert.equal(doc.description, "根据分数和阈值判定是否通过")
  assert.equal(doc.inputs.length, 2)
  assert.equal(doc.outputs.length, 2)
  const issues = diagnoseDocument(doc, registry)
  assert.deepEqual(issues.filter((i) => i.severity === "error"), [])

  const resPass = await runBlueprint(doc, {
    registry,
    services: createServices({ demo: true }),
    workflowInputs: { score: 92, threshold: 80 },
  })
  assert.deepEqual(resPass.outputs, { passed: true, summary: "通过" })

  const resFail = await runBlueprint(doc, {
    registry,
    services: createServices({ demo: true }),
    workflowInputs: { score: 60, threshold: 80 },
  })
  assert.deepEqual(resFail.outputs, { passed: false, summary: "不通过" })

  // Round-trip decompile -> compile -> execute
  const decompiled = decompileBlueprintToScript(doc, registry, { includeMeta: true })
  assert.match(decompiled, /inputs:\s*\{/)
  assert.match(decompiled, /outputs:\s*\{/)
  assert.match(decompiled, /\(bp, input\)\s*=>/)
  assert.match(decompiled, /return \{ passed:/)
  const recompiled = compileBlueprintScript(decompiled, registry)
  const resAgain = await runBlueprint(recompiled, {
    registry,
    services: createServices({ demo: true }),
    workflowInputs: { score: 85, threshold: 80 },
  })
  assert.deepEqual(resAgain.outputs, { passed: true, summary: "通过" })
})

test("ai.agent discovers and invokes embedded subgraphs via list_blueprints & run_blueprint with callId events and nested trace cards", async () => {
  const registry = createRegistry()
  const source = [
    'const doubleSub = subgraph("翻倍计算", {',
    '  id: "double_num",',
    '  inputs: { n: "Number" },',
    '  outputs: { doubled: "Number" },',
    '}, (bp, input) => {',
    '  const calc = bp.transform("乘以二", input.n, (v) => Number(v) * 2)',
    '  return { doubled: calc.result }',
    '})',
    '',
    'export default workflow("Agent 调子蓝图测试", (bp) => {',
    '  const ai = bp.agent("调度助手", {',
    '    agentId: "inline",',
    '    provider: "codex",',
    '    blueprintTools: "subgraphs",',
    '    prompt: "请先查看有哪些子蓝图，然后分别对 5 和 9 调用翻倍计算。",',
    '  })',
    '  bp.log("输出最终响应", { value: ai.response })',
    '})',
  ].join("\n")

  const doc = compileBlueprintScript(source, registry)
  let turn = 0
  const seenToolNames = []
  const toolResponses = []
  const fakeFetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    turn++
    if (turn === 1) {
      for (const t of body.tools ?? []) seenToolNames.push(t.function?.name || t.name)
      return makeChatResponse({
        content: "先列出可用蓝图",
        tool_calls: [{ id: "tc1", type: "function", function: { name: "list_blueprints", arguments: "{}" } }],
      })
    }
    if (turn === 2) {
      toolResponses.push(body.messages[body.messages.length - 1].content)
      return makeChatResponse({
        content: "连续调用两次子蓝图",
        tool_calls: [
          { id: "tc2", type: "function", function: { name: "run_blueprint", arguments: JSON.stringify({ targetType: "subgraph", subgraphId: "double_num", inputs: { n: 5 } }) } },
          { id: "tc3", type: "function", function: { name: "run_blueprint", arguments: JSON.stringify({ subgraphId: "double_num", inputs: { n: "9" } }) } },
        ],
      })
    }
    if (turn === 3) {
      return makeChatResponse({
        content: "尝试越权调用外部蓝图",
        tool_calls: [
          { id: "tc4", type: "function", function: { name: "run_blueprint", arguments: JSON.stringify({ targetType: "blueprint", path: "other.bp.js", inputs: {} }) } },
        ],
      })
    }
    toolResponses.push(body.messages[body.messages.length - 1].content)
    return makeChatResponse({ content: "两次结果分别为 10 和 18" })
  }

  const events = []
  const services = createServices({
    demo: false,
    settings: { providers: { codex: { authMode: "api-key", apiKey: "sk-test", model: "gpt-test", protocol: "openai-chat" } } },
    fetchImpl: fakeFetch,
  })

  await runBlueprint(doc, {
    registry,
    services,
    onEvent: (ev) => events.push(ev),
  })

  assert.ok(seenToolNames.includes("list_blueprints"))
  assert.ok(seenToolNames.includes("run_blueprint"))
  const listed = JSON.parse(toolResponses[0])
  assert.equal(listed.subgraphs.length, 1)
  assert.equal(listed.subgraphs[0].id, "double_num")
  assert.match(toolResponses[1], /仅允许调用当前文档内子蓝图/)

  const childStarts = events.filter((e) => e.type === "child-run-start")
  const childEnds = events.filter((e) => e.type === "child-run-end")
  assert.equal(childStarts.length, 2)
  assert.equal(childEnds.length, 2)
  assert.notEqual(childStarts[0].callId, childStarts[1].callId)
  assert.deepEqual(childEnds[0].outputs, { doubled: 10 })
  assert.deepEqual(childEnds[1].outputs, { doubled: 18 })

  const scopedNodes = events.filter((e) => e.type === "node" && e.callId === childStarts[0].callId)
  assert.ok(scopedNodes.length >= 2)

  const bpTraceCards = events.filter((e) => e.type === "node-trace" && e.entry?.data?.blueprintCall === true)
  assert.ok(bpTraceCards.length >= 2)
  const completedCard = [...bpTraceCards].reverse().find((e) => e.entry.data.callId === childStarts[1].callId && e.entry.data.phase === "completed")
  assert.ok(completedCard)
  assert.equal(completedCard.entry.data.outputs.doubled, 18)
  assert.ok(completedCard.entry.data.miniSteps.length >= 2)
})

test("ai.agent discovers workspace external .bp.js files, propagates flow.pause review and returns outputs", async () => {
  const registry = createRegistry()
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-agent-ext-"))
  try {
    const subDir = path.join(tmpDir, "tools")
    await fs.mkdir(subDir, { recursive: true })
    const extPath = path.join(subDir, "publish.bp.js")
    const extSource = [
      'export default workflow("外部发布工具", {',
      '  description: "校验并在人工核查后返回发布结果",',
      '  inputs: { asset: "File", env: "Text" },',
      '  outputs: { published: "Boolean", target: "Text" },',
      '}, (bp, input) => {',
      '  const review = bp.pause("确认发布", { data: input.env, note: "请确认环境" })',
      '  if (review.approved) {',
      '    return { published: true, target: review.value }',
      '  } else {',
      '    return { published: false, target: "rejected" }',
      '  }',
      '})',
    ].join("\n")
    await fs.writeFile(extPath, extSource, "utf8")

    const mainSource = [
      'export default workflow("主控蓝图", {',
      '  outputs: { answer: "Text" },',
      '}, (bp) => {',
      '  const ai = bp.agent("总控", {',
      '    agentId: "inline",',
      '    provider: "codex",',
      '    blueprintTools: "workspace",',
      '    blueprintToolsDir: "tools",',
      '    prompt: "发现 tools 目录蓝图并发布 assets/hero.png 到 staging",',
      '  })',
      '  return { answer: ai.response }',
      '})',
    ].join("\n")
    const mainDoc = compileBlueprintScript(mainSource, registry)

    let turn = 0
    let capturedRunResult = null
    const fakeFetch = async (_url, init) => {
      const body = JSON.parse(init.body)
      turn++
      if (turn === 1) {
        return makeChatResponse({
          content: "",
          tool_calls: [{ id: "c1", type: "function", function: { name: "list_blueprints", arguments: "{}" } }],
        })
      }
      if (turn === 2) {
        const listed = JSON.parse(body.messages[body.messages.length - 1].content)
        assert.equal(listed.blueprints.length, 1)
        assert.equal(listed.blueprints[0].path, "tools/publish.bp.js")
        assert.equal(listed.blueprints[0].description, "校验并在人工核查后返回发布结果")
        return makeChatResponse({
          content: "",
          tool_calls: [{
            id: "c2",
            type: "function",
            function: {
              name: "run_blueprint",
              arguments: JSON.stringify({
                targetType: "blueprint",
                path: "tools/publish.bp.js",
                inputs: { asset: "assets/hero.png", env: "staging" },
              }),
            },
          }],
        })
      }
      capturedRunResult = JSON.parse(body.messages[body.messages.length - 1].content)
      return makeChatResponse({ content: "已发布到 " + capturedRunResult.outputs.target })
    }

    const blueprintLoader = createNodeBlueprintLoader({ root: tmpDir, registry })
    // Workspace-relative dir matching baseDir (e.g. dir="tools", baseDir="tools") and baseDir-relative file path both resolve cleanly
    const listedByWorkspaceDir = await blueprintLoader.list({ dir: "tools", baseDir: "tools" })
    assert.equal(listedByWorkspaceDir.blueprints.length, 1)
    assert.equal(listedByWorkspaceDir.blueprints[0].path, "tools/publish.bp.js")
    const loadedByScopedRel = await blueprintLoader.load("publish.bp.js", { baseDir: "tools" })
    assert.equal(loadedByScopedRel.relPath, "tools/publish.bp.js")
    // Security check: path traversal or sibling dir outside tools/ must fail
    await fs.mkdir(path.join(tmpDir, "outside"), { recursive: true })
    await fs.writeFile(path.join(tmpDir, "outside", "secret.bp.js"), extSource, "utf8")
    await assert.rejects(
      () => blueprintLoader.load("../secret.bp.js", { baseDir: "tools" }),
      /超出允许范围/
    )
    await assert.rejects(
      () => blueprintLoader.list({ dir: "outside", baseDir: "tools" }),
      /超出允许范围/
    )
    await assert.rejects(
      () => blueprintLoader.load("outside/secret.bp.js", { baseDir: "tools" }),
      /超出允许范围/
    )

    const events = []
    let pauseSeen = null
    const services = createServices({
      root: tmpDir,
      demo: false,
      settings: { providers: { codex: { authMode: "api-key", apiKey: "sk-test", model: "gpt-test", protocol: "openai-chat" } } },
      fetchImpl: fakeFetch,
    })

    const out = await runBlueprint(mainDoc, {
      registry,
      services,
      blueprintLoader,
      onEvent: (ev) => events.push(ev),
      waitForResume: async (pauseInfo) => {
        pauseSeen = pauseInfo
        return { action: "resume", overrideValue: "prod-confirmed", comment: "核查通过" }
      },
    })

    assert.ok(pauseSeen, "外部蓝图内部的 flow.pause 必须透传到主运行 waitForResume")
    const pausedEvent = events.find((e) => e.type === "paused")
    assert.ok(pausedEvent?.callId)
    assert.equal(pausedEvent.childRunKind, "blueprint")
    assert.equal(pausedEvent.childRunName, "外部发布工具")

    assert.equal(capturedRunResult.ok, true)
    assert.deepEqual(capturedRunResult.outputs, { published: true, target: "prod-confirmed" })
    assert.deepEqual(out.outputs, { answer: "已发布到 prod-confirmed" })
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test("createBlueprintToolMcpServer enforces auth, lists tools, invokes callbacks and toggles CLI pause timer", async () => {
  let pauseStartCount = 0
  let pauseEndCount = 0
  const bridge = await createBlueprintToolMcpServer({
    onListBlueprints: async () => ({ subgraphs: [{ id: "s1", name: "子图1" }], blueprints: [] }),
    onRunBlueprint: async (args) => ({ ok: true, outputs: { echoed: args.inputs?.msg || "" } }),
    onPauseStart: () => { pauseStartCount++ },
    onPauseEnd: () => { pauseEndCount++ },
  })
  try {
    const unauth = await fetch(bridge.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    })
    assert.equal(unauth.status, 401)

    const rpc = async (id, method, params = {}) => {
      const resp = await fetch(bridge.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + bridge.authToken,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      })
      assert.equal(resp.status, 200)
      return resp.json()
    }

    const listRes = await rpc(2, "tools/list")
    assert.deepEqual(listRes.result.tools.map((t) => t.name), ["list_blueprints", "run_blueprint"])
    assert.equal(listRes.result.tools[0].annotations?.readOnlyHint, true)
    assert.equal(listRes.result.tools[1].annotations?.destructiveHint, false)
    assert.equal(bridge.server.defaultToolsApprovalMode, "approve")

    const callRes = await rpc(3, "tools/call", {
      name: "run_blueprint",
      arguments: { targetType: "subgraph", subgraphId: "s1", inputs: { msg: "hello" } },
    })
    assert.equal(callRes.result.isError, undefined)
    const parsed = JSON.parse(callRes.result.content[0].text)
    assert.equal(parsed.outputs.echoed, "hello")
    assert.equal(pauseStartCount, 1)
    assert.equal(pauseEndCount, 1)
  } finally {
    await bridge.close()
  }
})

test("coerceBlueprintInputs converts string file/image paths and typed primitives cleanly", () => {
  const coerced = coerceBlueprintInputs([
    { id: "img", type: "Image" },
    { id: "files", type: "File[]" },
    { id: "count", type: "Number" },
    { id: "flag", type: "Boolean" },
  ], {
    img: "a/b.png",
    files: ["x.txt", { path: "y.txt" }],
    count: "42",
    flag: "true",
  })
  assert.deepEqual(coerced, {
    img: { kind: "image", path: "a/b.png" },
    files: [{ kind: "file", path: "x.txt" }, { kind: "file", path: "y.txt" }],
    count: 42,
    flag: true,
  })
})

test("Codex CLI runner auto-mounts local authenticated blueprint-tool MCP bridge and executes child subgraph", async () => {
  const registry = createRegistry()
  const source = [
    'const greetSub = subgraph("问候子图", {',
    '  id: "greet_sub",',
    '  inputs: { who: "Text" },',
    '  outputs: { greeting: "Text" },',
    '}, (bp, input) => {',
    '  const t = bp.transform("拼接问候", input.who, (v) => "Hello, " + (v || "world"))',
    '  return { greeting: t.text }',
    '})',
    'export default workflow("Codex CLI 调子图", (bp) => {',
    '  const ai = bp.agent("Codex 助手", {',
    '    agentId: "inline",',
    '    provider: "codex",',
    '    blueprintTools: "subgraphs",',
    '    prompt: "调用问候子图",',
    '  })',
    '  bp.log("输出", { value: ai.response })',
    '})',
  ].join("\n")
  const doc = compileBlueprintScript(source, registry)

  let capturedMcpUrl = ""
  let capturedToken = ""
  let capturedApprovalArg = ""
  let subResultText = ""
  const fakeSpawn = (_cmd, args, opts) => {
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => {}
    for (const arg of args) {
      const mUrl = String(arg).match(/^mcp_servers\.[^=]+\.url="([^"]+)"$/)
      if (mUrl) capturedMcpUrl = mUrl[1]
      const mEnv = String(arg).match(/^mcp_servers\.[^=]+\.bearer_token_env_var="([^"]+)"$/)
      if (mEnv && opts?.env?.[mEnv[1]]) capturedToken = opts.env[mEnv[1]]
      const mApprove = String(arg).match(/^mcp_servers\.[^=]+\.default_tools_approval_mode="([^"]+)"$/)
      if (mApprove) capturedApprovalArg = mApprove[1]
    }
    setImmediate(async () => {
      try {
        const res = await fetch(capturedMcpUrl, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer " + capturedToken },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "run_blueprint", arguments: { targetType: "subgraph", subgraphId: "greet_sub", inputs: { who: "BPStudio" } } },
          }),
        })
        const json = await res.json()
        subResultText = json.result.content[0].text
        child.stdout.write(JSON.stringify({ type: "turn.started" }) + "\n")
        child.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "子图结果：" + JSON.parse(subResultText).outputs.greeting } }) + "\n")
        child.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\n")
        child.stdout.end()
        child.stderr.end()
        child.emit("close", 0)
      } catch (err) {
        child.stderr.write(String(err.message || err))
        child.stdout.end()
        child.stderr.end()
        child.emit("close", 1)
      }
    })
    return child
  }

  const events = []
  const services = createServices({
    demo: false,
    settings: { providers: { codex: { authMode: "codex-cli" } } },
    codexCliRunner: createCodexCliRunner({ spawnImpl: fakeSpawn }),
  })

  await runBlueprint(doc, { registry, services, onEvent: (ev) => events.push(ev) })
  assert.ok(capturedMcpUrl.startsWith("http://127.0.0.1:"))
  assert.ok(capturedToken.length >= 32)
  assert.equal(capturedApprovalArg, "approve")
  assert.equal(JSON.parse(subResultText).outputs.greeting, "Hello, BPStudio")
  assert.equal(events.filter((e) => e.type === "child-run-start").length, 1)
  assert.equal(events.filter((e) => e.type === "child-run-end").length, 1)
})

test("demo mode ai.agent with blueprintTools executes embedded subgraph end-to-end", async () => {
  const registry = createRegistry()
  const source = [
    'const sub = subgraph("演示子图", {',
    '  id: "demo_sub",',
    '  outputs: { passed: "Boolean", status: "Text" },',
    '}, (bp) => {',
    '  const t = bp.transform("生成状态", () => ({ ok: true }))',
    '  if (t.json.ok) {',
    '    return { passed: true, status: "demo-ok" }',
    '  } else {',
    '    return { passed: false, status: "demo-fail" }',
    '  }',
    '})',
    'export default workflow("演示蓝图调子图", { demo: true }, (bp) => {',
    '  const ai = bp.agent("演示助手", {',
    '    agentId: "inline",',
    '    provider: "codex",',
    '    blueprintTools: "subgraphs",',
    '    prompt: "演示调用子蓝图",',
    '  })',
    '  bp.log("完成", { value: ai.response })',
    '})',
  ].join("\n")
  const doc = compileBlueprintScript(source, registry)
  assert.deepEqual(diagnoseDocument(doc, registry).filter((i) => i.severity === "error"), [])
  const events = []
  await runBlueprint(doc, {
    registry,
    services: createServices({ demo: true }),
    onEvent: (ev) => events.push(ev),
  })
  const start = events.find((e) => e.type === "child-run-start")
  const end = events.find((e) => e.type === "child-run-end")
  assert.ok(start && end)
  assert.equal(end.phase, "completed")
  assert.deepEqual(end.outputs, { passed: true, status: "demo-ok" })
})

