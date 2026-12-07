"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const { EventEmitter } = require("node:events")
const { PassThrough } = require("node:stream")
const {
  ASK_USER_TOOL_NAME,
  normalizeAskUserRequest,
  formatQuestionAnswerForAgent,
} = require("../sdk/agent-question.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { runBlueprint } = require("../core/engine.cjs")
const { createServices } = require("../host/services.cjs")
const { createCodexCliRunner } = require("../host/codex-cli.cjs")
const { createAntigravityCliRunner } = require("../host/antigravity-cli.cjs")

const node = (id, typeId, config = {}, extra = {}) => ({ id, typeId, config, x: 0, y: 0, version: 1, ...extra })
const edge = (a, out, b, input) => ({ from: { nodeId: a, pinId: out }, to: { nodeId: b, pinId: input } })

test("sdk/agent-question normalizes single/multi questions and formats answers including skip", () => {
  const single = normalizeAskUserRequest({
    question: "  目标部署环境是哪里？ ",
    options: ["测试环境", "生产环境", "测试环境"],
    context: "决定是否启用严格校验",
  })
  assert.equal(single.questions.length, 1)
  assert.deepEqual(single.questions[0].options, ["测试环境", "生产环境"])
  assert.equal(single.questions[0].allowCustom, true)
  assert.equal(
    formatQuestionAnswerForAgent(single, { action: "resume", answers: [{ id: "q1", selected: ["测试环境"], text: "仅跑冒烟" }] }),
    "测试环境（补充：仅跑冒烟）",
  )
  assert.match(
    formatQuestionAnswerForAgent(single, { action: "reject", comment: "稍后再定" }),
    /跳过了此提问.*稍后再定/,
  )

  const multi = normalizeAskUserRequest({
    questions: [
      { question: "选择语言", options: ["TS", "JS"] },
      { question: "是否需要单测", options: ["是", "否"] },
    ],
  })
  assert.equal(multi.questions.length, 2)
  const formatted = formatQuestionAnswerForAgent(multi, {
    action: "resume",
    answers: [
      { id: "q1", selected: ["TS"], text: "" },
      { id: "q2", selected: ["是"], text: "覆盖边界" },
    ],
  })
  assert.match(formatted, /1\. 选择语言\n答复：TS/)
  assert.match(formatted, /2\. 是否需要单测\n答复：是（补充：覆盖边界）/)
})

test("API mode ai.agent exposes built-in ask_user tool only when interactionMode is ask-when-needed and resumes with user answer", async () => {
  const calls = []
  const fakeFetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    calls.push(body)
    if (calls.length === 1) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{
            message: {
              content: "",
              tool_calls: [{
                id: "tc_ask_1",
                type: "function",
                function: {
                  name: ASK_USER_TOOL_NAME,
                  arguments: JSON.stringify({
                    question: "输出报告采用什么格式？",
                    options: ["Markdown", "纯文本"],
                    context: "下游将直接归档该报告",
                  }),
                },
              }],
            },
          }],
        }),
      }
    }
    const toolMsg = body.messages.find((m) => m.role === "tool" && m.tool_call_id === "tc_ask_1")
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{
          message: { content: "已按要求生成：" + (toolMsg?.content || "") },
        }],
      }),
    }
  }

  const registry = createRegistry()
  const settings = {
    providers: {
      deepseek: { endpoint: "https://api.deepseek.com/v1/chat/completions", model: "deepseek-chat", apiKey: "sk-test" },
    },
  }
  const graph = {
    formatVersion: 1,
    name: "交互提问测试",
    nodes: [
      node("start", "flow.start"),
      node("ag", "ai.agent", {
        agentId: "inline",
        provider: "deepseek",
        interactionMode: "ask-when-needed",
        prompt: "帮我生成一份发布报告",
      }),
    ],
    edges: [edge("start", "done", "ag", "in")],
  }

  const pausedEvents = []
  const traceEvents = []
  let finalResponse = ""
  const res = await runBlueprint(graph, {
    registry,
    services: createServices({ settings, fetchImpl: fakeFetch }),
    onEvent(ev) {
      if (ev.type === "paused") pausedEvents.push(ev)
      if (ev.type === "node-trace") traceEvents.push(ev.entry)
      if (ev.type === "node" && ev.nodeId === "ag" && ev.state?.phase === "completed") {
        finalResponse = ev.state.outputDetails?.response?.text ?? ev.state.outputs?.response ?? ""
      }
    },
    async waitForResume(pauseInfo) {
      assert.equal(pauseInfo.reason, "question")
      assert.equal(pauseInfo.questions.length, 1)
      assert.equal(pauseInfo.questions[0].question, "输出报告采用什么格式？")
      assert.deepEqual(pauseInfo.questions[0].options, ["Markdown", "纯文本"])
      return {
        action: "resume",
        answers: [{ id: pauseInfo.questions[0].id, selected: ["Markdown"], text: "带目录" }],
      }
    },
  })

  assert.deepEqual(res.failures, [])
  assert.equal(pausedEvents.length, 1)
  assert.equal(calls.length, 2)
  assert.ok(calls[0].tools.some((t) => t.function?.name === ASK_USER_TOOL_NAME))
  assert.equal(finalResponse, "已按要求生成：Markdown（补充：带目录）")
  assert.ok(traceEvents.some((t) => t.title.includes("Agent 向用户提问")))
  assert.ok(traceEvents.some((t) => t.title.includes("用户已回复")))

  // Default autonomous mode must NOT inject ask_user or modify empty systemPrompt; headless run degrades cleanly
  const autoCalls = []
  const autoFetch = async (_url, init) => {
    autoCalls.push(JSON.parse(init.body))
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "直接完成" } }] }) }
  }
  const autoGraph = {
    formatVersion: 1,
    name: "无人值守测试",
    nodes: [
      node("start", "flow.start"),
      node("ag", "ai.agent", { agentId: "inline", provider: "deepseek", prompt: "直接生成" }),
    ],
    edges: [edge("start", "done", "ag", "in")],
  }
  let autoResponse = ""
  await runBlueprint(autoGraph, {
    registry,
    services: createServices({ settings, fetchImpl: autoFetch }),
    onEvent(ev) {
      if (ev.type === "node" && ev.nodeId === "ag" && ev.state?.phase === "completed") {
        autoResponse = ev.state.outputDetails?.response?.text ?? ev.state.outputs?.response ?? ""
      }
    },
  })
  assert.equal(autoResponse, "直接完成")
  assert.equal(autoCalls[0].tools, undefined)
  assert.equal(autoCalls[0].messages.some((m) => m.role === "system"), false)

  // Headless (no waitForResume) with ask-when-needed must warn and complete autonomously without throwing/hanging
  const logs = []
  let headlessResponse = ""
  await runBlueprint(graph, {
    registry,
    services: createServices({ settings, fetchImpl: autoFetch }),
    onEvent(ev) {
      if (ev.type === "log") logs.push(ev.message)
      if (ev.type === "node" && ev.nodeId === "ag" && ev.state?.phase === "completed") {
        headlessResponse = ev.state.outputDetails?.response?.text ?? ev.state.outputs?.response ?? ""
      }
    },
  })
  assert.equal(headlessResponse, "直接完成")
  assert.ok(logs.some((msg) => msg.includes("不支持人工交互")))
})

test("Codex CLI runner mounts local authenticated ask_user HTTP MCP bridge and completes in-session", async () => {
  let seenAuth401 = false
  let bridgeUrl = ""
  const spawnImpl = (_bin, args, options) => {
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => child.emit("close", 1)

    const urlArg = args.find((a) => /^mcp_servers\.bp_ask_user\.url=/.test(a))
    const tokenArg = args.find((a) => /^mcp_servers\.bp_ask_user\.bearer_token_env_var=/.test(a))
    const approveArg = args.find((a) => /^mcp_servers\.bp_ask_user\.default_tools_approval_mode="approve"$/.test(a))
    assert.ok(urlArg, "Codex CLI 应注入本地 bp_ask_user MCP URL")
    assert.ok(tokenArg, "Codex CLI 应注入本地 bp_ask_user Bearer Token 环境变量名")
    assert.ok(approveArg, "Codex CLI 应对本地 bp_ask_user 注入 default_tools_approval_mode=approve")
    bridgeUrl = JSON.parse(urlArg.split("=").slice(1).join("="))
    const envVar = JSON.parse(tokenArg.split("=").slice(1).join("="))
    const token = options.env[envVar]
    assert.ok(token && token.length >= 32, "本地 MCP 应生成随机高熵 Token")

    ;(async () => {
      // 1. Verify unauthorized access is rejected with 401
      const unauth = await fetch(bridgeUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/list" }),
      })
      seenAuth401 = unauth.status === 401

      const headers = { "content-type": "application/json", authorization: "Bearer " + token }
      const initRes = await (await fetch(bridgeUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      })).json()
      assert.equal(initRes.result.serverInfo.name, "bp-studio-ask-user")

      const listRes = await (await fetch(bridgeUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      })).json()
      assert.equal(listRes.result.tools[0].name, ASK_USER_TOOL_NAME)

      child.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thr_codex_99" }) + "\n")
      child.stdout.write(JSON.stringify({ type: "turn.started" }) + "\n")

      const callRes = await (await fetch(bridgeUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: ASK_USER_TOOL_NAME,
            arguments: { question: "是否覆盖已有配置文件？", options: ["覆盖", "保留原文件"] },
          },
        }),
      })).json()
      const userAnswer = callRes.result.content[0].text
      child.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Codex 已根据答复处理：" + userAnswer } }) + "\n")
      child.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\n")
      child.stdout.end()
      child.stderr.end()
      child.emit("close", 0)
    })().catch((err) => {
      child.stderr.write(err.stack || err.message)
      child.emit("close", 1)
    })
    return child
  }

  const runner = createCodexCliRunner({ spawnImpl })
  const asked = []
  const out = await runner.run(
    { prompt: "更新部署配置", interactionMode: "ask-when-needed", mcpServers: [] },
    new AbortController().signal,
    {
      async onAskUser(payload) {
        asked.push(payload)
        return { action: "resume", answer: "保留原文件" }
      },
    },
  )

  assert.equal(seenAuth401, true, "未携带 Bearer Token 的请求必须返回 401")
  assert.equal(asked.length, 1)
  assert.equal(asked[0].question, "是否覆盖已有配置文件？")
  assert.equal(out.response, "Codex 已根据答复处理：保留原文件")
  assert.equal(out.trace.threadId, "thr_codex_99")
  // Bridge server must be closed after run finishes
  await assert.rejects(() => fetch(bridgeUrl, { method: "POST" }))
})

test("Antigravity CLI runner sustains bidirectional stream-json to pause on ask_question and feed user reply back", async () => {
  const receivedFrames = []
  let stdinClosed = false
  const spawnImpl = () => {
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => child.emit("close", 1)

    let buf = ""
    child.stdin.setEncoding("utf8")
    child.stdin.on("data", (chunk) => {
      buf += chunk
      const lines = buf.split("\n")
      buf = lines.pop()
      for (const line of lines) {
        if (!line.trim()) continue
        const frame = JSON.parse(line)
        receivedFrames.push(frame)
        if (receivedFrames.length === 1) {
          // Emit an interactive ask_question event on stdout while keeping process alive
          child.stdout.write(JSON.stringify({ event: "turn.started" }) + "\n")
          child.stdout.write(JSON.stringify({
            event: "ask_question",
            requestId: "req-agy-1",
            question: "选择代码重构范围",
            options: ["仅当前模块", "整个仓库"],
          }) + "\n")
        } else if (receivedFrames.length === 2) {
          const replyText = frame.message?.content || ""
          child.stdout.write(JSON.stringify({
            event: "result",
            result: { status: "SUCCESS", response: "Antigravity 已按范围执行：" + replyText },
          }) + "\n")
        }
      }
    })
    child.stdin.on("end", () => {
      stdinClosed = true
      child.stdout.end()
      child.stderr.end()
      child.emit("close", 0)
    })
    return child
  }

  const runner = createAntigravityCliRunner({ spawnImpl })
  const asked = []
  const out = await runner.run(
    { prompt: "重构数据层", interactionMode: "ask-when-needed" },
    new AbortController().signal,
    {
      async onAskUser(payload) {
        asked.push(payload)
        return { action: "resume", answer: "仅当前模块" }
      },
    },
  )

  assert.equal(asked.length, 1)
  assert.equal(asked[0].question, "选择代码重构范围")
  assert.equal(receivedFrames.length, 2)
  assert.equal(receivedFrames[1].event, "user")
  assert.equal(receivedFrames[1].requestId, "req-agy-1")
  assert.equal(receivedFrames[1].message.content, "仅当前模块")
  assert.equal(stdinClosed, true, "收到最终 result 后必须关闭 stdin 防止子进程挂起")
  assert.equal(out.response, "Antigravity 已按范围执行：仅当前模块")
})
