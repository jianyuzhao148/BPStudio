"use strict"
const test = require("node:test")
const assert = require("node:assert/strict")
const path = require("node:path")
const sdk = require("../sdk/index.cjs")
const { createTriggerWatcher } = require("../host/trigger-runner.cjs")
const { verifyExternalPlugin, loadExternalPlugins } = require("../host/plugin-loader.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { compileBlueprintScript } = require("../sdk/bp-script.cjs")
const { runBlueprint } = require("../core/engine.cjs")
const { createServices } = require("../host/services.cjs")
const { watchMessages, messageEntry } = require("../examples/plugins/telegram-chat/message-trigger.cjs")
const createBotApiNodes = require("../examples/plugins/telegram-chat/bot-api.cjs")
const {
  isChatAllowed,
  extractLargestPhotoFileId,
  normalizeInlineKeyboard,
  callTelegramMultipart,
} = require("../examples/plugins/telegram-chat/helpers.cjs")

test("Telegram long polling queues every incoming message, advances its cursor and stops on abort", async () => {
  const spec = messageEntry(sdk)
  let busy = true
  const delivered = []
  const polling = []
  const secondPoll = Promise.withResolvers()
  const messages = [1, 2, 3].map(id => ({
    update_id: id, message: { message_id: id, chat: { id: -123 }, caption: "photo " + id },
  }))
  messages[1].message.from = { is_bot: true }
  const watcher = createTriggerWatcher({
    doc: { nodes: [{ id: "input", typeId: spec.id }] },
    registry: { nodes: new Map([[spec.id, spec]]) },
    triggerDrivers: { "telegram-message": (item, ctx) => watchMessages(item, {
      ...ctx, pluginConfig: { botToken: "123:offline-test" },
      fetch: async (_url, req) => {
        polling.push(JSON.parse(req.body))
        if (polling.length === 1) return { ok: true, status: 200, json: async () => ({ ok: true, result: messages }) }
        secondPoll.resolve(req.signal)
        return new Promise((_, reject) => req.signal.addEventListener("abort", () => reject(req.signal.reason), { once: true }))
      },
    }) },
    isBusy: () => busy,
    onFire: event => delivered.push(spec.run({ trigger: event }).outputs),
  })
  try {
    await watcher.start()
    const signal = await secondPoll.promise
    assert.equal(polling[1].offset, 4)
    assert.equal(delivered.length, 0)
    busy = false
    await watcher.notifyIdle()
    assert.deepEqual(delivered.map(m => [m.messageId, m.chatId, m.text]), [[1, "-123", "photo 1"], [3, "-123", "photo 3"]])
    watcher.stop()
    assert.ok(signal.aborted)
  } finally { watcher.stop() }
})

test("Telegram trigger supports callback_query, allowedChatIds whitelist and inbound photo download", async () => {
  const spec = messageEntry(sdk)
  const delivered = []
  const apiCalls = []
  const secondPoll = Promise.withResolvers()
  let pollCount = 0
  const updates = [
    // Disallowed chat should be silently skipped
    { update_id: 10, message: { message_id: 10, chat: { id: 99999 }, text: "intruder" } },
    // Allowed callback_query button press
    {
      update_id: 11,
      callback_query: {
        id: "cbq-1",
        from: { id: 42, is_bot: false },
        message: { message_id: 55, chat: { id: 777 } },
        data: "ui:approve:arena",
      },
    },
    // Allowed photo message with caption
    {
      update_id: 12,
      message: {
        message_id: 56,
        chat: { id: 777 },
        caption: "标题偏左20px",
        photo: [
          { file_id: "small_id", width: 90, height: 90, file_size: 1000 },
          { file_id: "large_id", width: 1280, height: 720, file_size: 50000 },
        ],
      },
    },
  ]

  const watcher = createTriggerWatcher({
    doc: { nodes: [{ id: "input", typeId: spec.id }] },
    registry: { nodes: new Map([[spec.id, spec]]) },
    triggerDrivers: {
      "telegram-message": (item, ctx) => watchMessages(item, {
        ...ctx,
        pluginConfig: { botToken: "456:callback-test", allowedChatIds: "777, 888" },
        fetch: async (url, req) => {
          const method = url.split("/").pop()
          const body = JSON.parse(req.body)
          apiCalls.push({ method, body })
          if (method === "answerCallbackQuery") {
            return { ok: true, status: 200, json: async () => ({ ok: true, result: true }) }
          }
          pollCount++
          if (pollCount === 1) return { ok: true, status: 200, json: async () => ({ ok: true, result: updates }) }
          secondPoll.resolve(req.signal)
          return new Promise((_, reject) => req.signal.addEventListener("abort", () => reject(req.signal.reason), { once: true }))
        },
      }),
    },
    isBusy: () => false,
    onFire: (event) => delivered.push(event),
  })

  const origFetch = globalThis.fetch
  try {
    await watcher.start()
    await secondPoll.promise
    assert.equal(delivered.length, 2)
    assert.ok(apiCalls.some((c) => c.method === "answerCallbackQuery" && c.body.callback_query_id === "cbq-1"))

    const cbOut = spec.run({ trigger: delivered[0] }).outputs
    assert.equal(cbOut.eventType, "callback")
    assert.equal(cbOut.callbackData, "ui:approve:arena")
    assert.equal(cbOut.chatId, "777")
    assert.equal(cbOut.messageId, 55)

    // Test photo auto-download when saveArtifact service is provided
    globalThis.fetch = async (url) => {
      if (url.endsWith("/getFile")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, result: { file_path: "photos/annotated.jpg" } }) }
      }
      if (url.includes("/file/bot456:callback-test/photos/annotated.jpg")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "image/jpeg" }),
          arrayBuffer: async () => Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]).buffer,
        }
      }
      throw new Error("unexpected fetch: " + url)
    }
    const saved = []
    const photoAction = await spec.run({
      trigger: delivered[1],
      pluginConfig: { botToken: "456:callback-test" },
      services: {
        saveArtifact: async (name, bytes) => {
          saved.push({ name, len: bytes.byteLength })
          return "/workspace/.bp-artifacts/" + name
        },
      },
    })
    assert.equal(photoAction.outputs.eventType, "message")
    assert.equal(photoAction.outputs.text, "标题偏左20px")
    assert.equal(photoAction.outputs.photoFileId, "large_id")
    assert.deepEqual(photoAction.outputs.image, { kind: "image", path: "/workspace/.bp-artifacts/tg-annotated.jpg" })
    assert.equal(saved[0].len, 4)
  } finally {
    globalThis.fetch = origFetch
    watcher.stop()
  }
})

test("Telegram send-message, send-photo and send-media-group support inline buttons and multipart uploads", async () => {
  const nodes = Object.fromEntries(createBotApiNodes(sdk).map((n) => [n.id, n]))
  const sentHttp = []
  const sendMsgOut = await nodes["telegram.send-message"].run({
    pluginConfig: { botToken: "789:send-test" },
    node: { config: { parseMode: "HTML" } },
    input: async (id) => ({
      chatId: "777",
      text: "<b>UI 待审批</b>",
      buttons: [
        [["✅ 通过", "approve:bag"], ["✏️ 未通过", "reject:bag"]],
        [{ text: "⏭️ 跳过", data: "skip:bag" }],
      ],
    }[id]),
    services: {
      http: async (req) => {
        sentHttp.push(req)
        return { status: 200, text: JSON.stringify({ ok: true, result: { message_id: 101 } }) }
      },
    },
  })
  assert.equal(sendMsgOut.outputs.messageId, 101)
  assert.equal(sentHttp[0].body.parse_mode, "HTML")
  assert.deepEqual(sentHttp[0].body.reply_markup, {
    inline_keyboard: [
      [{ text: "✅ 通过", callback_data: "approve:bag" }, { text: "✏️ 未通过", callback_data: "reject:bag" }],
      [{ text: "⏭️ 跳过", callback_data: "skip:bag" }],
    ],
  })

  const multipartCalls = []
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, req) => {
    const method = url.split("/").pop()
    multipartCalls.push({ method, body: req.body })
    if (method === "sendMediaGroup") {
      return { ok: true, status: 200, json: async () => ({ ok: true, result: [{ message_id: 201 }, { message_id: 202 }] }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 200 } }) }
  }
  try {
    const mockServices = {
      readBinary: async () => Uint8Array.from([137, 80, 78, 71]),
    }
    const photoRes = await nodes["telegram.send-photo"].run({
      pluginConfig: { botToken: "789:send-test" },
      node: { config: { parseMode: "" } },
      input: async (id) => ({
        chatId: "777",
        image: { kind: "image", path: "runtime.png" },
        caption: "游戏实机截图",
        buttons: [["✅ 通过", "approve"]],
      }[id]),
      services: mockServices,
    })
    assert.equal(photoRes.outputs.messageId, 200)
    assert.equal(multipartCalls[0].method, "sendPhoto")
    assert.ok(multipartCalls[0].body instanceof FormData)
    assert.equal(multipartCalls[0].body.get("caption"), "游戏实机截图")
    assert.ok(multipartCalls[0].body.get("reply_markup").includes("approve"))

    const albumRes = await nodes["telegram.send-media-group"].run({
      pluginConfig: { botToken: "789:send-test" },
      node: { config: { parseMode: "" } },
      input: async (id) => ({
        chatId: "777",
        images: [{ kind: "image", path: "design.jpg" }, { kind: "image", path: "runtime.png" }],
        caption: "左：设计图 / 右：实机图",
      }[id]),
      services: mockServices,
    })
    assert.deepEqual(albumRes.outputs.messageIds, [201, 202])
    assert.equal(albumRes.outputs.firstMessageId, 201)
    assert.equal(multipartCalls[1].method, "sendMediaGroup")
    const mediaSpec = JSON.parse(multipartCalls[1].body.get("media"))
    assert.equal(mediaSpec.length, 2)
    assert.equal(mediaSpec[0].media, "attach://file0")
    assert.equal(mediaSpec[1].media, "attach://file1")
    assert.equal(mediaSpec[0].caption, "左：设计图 / 右：实机图")

    // Single-image fallback to sendPhoto
    const singleFallback = await nodes["telegram.send-media-group"].run({
      pluginConfig: { botToken: "789:send-test" },
      node: { config: { parseMode: "" } },
      input: async (id) => ({
        chatId: "777",
        images: [{ kind: "image", path: "only_runtime.png" }],
        caption: "无设计图-仅实机图",
      }[id]),
      services: mockServices,
    })
    assert.deepEqual(singleFallback.outputs.messageIds, [200])
    assert.equal(multipartCalls[2].method, "sendPhoto")
  } finally {
    globalThis.fetch = origFetch
  }
})

test("Telegram helpers validate allowlist, photo extraction, inline keyboards and plugin manifest contract", () => {
  assert.equal(isChatAllowed({}, "123"), true)
  assert.equal(isChatAllowed({ allowedChatIds: "100, 200\n300" }, "200"), true)
  assert.equal(isChatAllowed({ allowedChatIds: "100, 200" }, "999"), false)
  assert.equal(extractLargestPhotoFileId({ document: { file_id: "doc_img", mime_type: "image/png" } }), "doc_img")
  assert.throws(() => normalizeInlineKeyboard([["超长按钮", "x".repeat(65)]]), /64 字节/)

  const verified = verifyExternalPlugin(path.join(__dirname, "../examples/plugins/telegram-chat"))
  assert.equal(verified.ok, true, "telegram-chat verify errors: " + verified.errors.join("; "))
  assert.ok(verified.nodeIds.includes("telegram.send-photo"))
  assert.ok(verified.nodeIds.includes("telegram.send-media-group"))
  assert.ok(verified.nodeIds.includes("telegram.edit-buttons"))
})

test("Telegram trigger executes end-to-end in BPStudio engine for text-only messages without Image type error", async () => {
  const loaded = loadExternalPlugins([path.join(__dirname, "../examples/plugins/telegram-chat")])
  const registry = createRegistry(loaded.plugins)
  const doc = compileBlueprintScript(`
    export default workflow("TG 纯文本触发回归测试", { noStart: true }, (bp) => {
      bp.onTelegramMessage("收信", (ev) => {
        const imgs = bp.list("组装可选图片", { images: [ev.image] })
        bp.log("收到纯文本", { value: ev.text, label: "TG_TEXT" })
        bp.log("图片数", { value: imgs.items, label: "TG_IMGS" })
      })
    })
  `, registry)
  const triggerNode = doc.nodes.find((n) => n.typeId === "telegram.on-message")
  const logs = []
  const result = await runBlueprint(doc, {
    registry,
    trigger: {
      nodeId: triggerNode.id,
      kind: "telegram-message",
      payload: {
        eventType: "message",
        message: { message_id: 99, chat: { id: 12345 }, text: "/status" },
        photoFileId: "",
      },
    },
    services: createServices({ root: process.cwd(), demo: true }),
    onEvent: (ev) => { if (ev.type === "log") logs.push(ev.message) },
  })
  assert.equal(result.failures.length, 0)
  assert.ok(logs.some((m) => m.includes("TG_TEXT") && m.includes("/status")))
  assert.ok(logs.some((m) => m.includes("TG_IMGS") && m.includes("[]")))
})

test("Telegram multipart upload retries transient fetch failures and surfaces root cause on exhaustion", async () => {
  const form = new FormData()
  form.append("chat_id", "777")
  form.append("photo", new Blob([Uint8Array.from([137, 80, 78, 71])], { type: "image/png" }), "shot.png")

  let calls = 0
  const retries = []
  const res = await callTelegramMultipart("123:retry-test", "sendPhoto", form, {
    maxAttempts: 3,
    retryDelayMs: 5,
    onRetry: (info) => retries.push(info),
    fetchImpl: async (_url, req) => {
      calls++
      assert.ok(req.body instanceof FormData)
      assert.equal(req.body.get("chat_id"), "777")
      if (calls === 1) {
        const err = new TypeError("fetch failed")
        err.cause = { code: "ECONNRESET" }
        throw err
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 555 } }) }
    },
  })
  assert.equal(calls, 2)
  assert.equal(retries.length, 1)
  assert.match(retries[0].reason, /ECONNRESET/)
  assert.equal(res.message_id, 555)

  await assert.rejects(
    () => callTelegramMultipart("123:retry-test", "sendPhoto", form, {
      maxAttempts: 2,
      retryDelayMs: 5,
      fetchImpl: async () => {
        const err = new TypeError("fetch failed")
        err.cause = { code: "ETIMEDOUT" }
        throw err
      },
    }),
    /Telegram sendPhoto 网络请求失败：fetch failed \(ETIMEDOUT\)/,
  )
})

test("Telegram trigger fires callbacks concurrently without blocking ongoing runs, exposes replyToMessageId, and edit-buttons clears markup", async () => {
  const spec = messageEntry(sdk)
  const nodes = Object.fromEntries(createBotApiNodes(sdk).map((n) => [n.id, n]))
  const fired = []
  const secondPoll = Promise.withResolvers()
  let pollCount = 0
  const updates = [
    {
      update_id: 201,
      message: {
        message_id: 300,
        chat: { id: 777 },
        text: "开始拼背包界面",
        reply_to_message: { message_id: 250 },
      },
    },
    {
      update_id: 202,
      callback_query: {
        id: "cbq-approve-1",
        from: { id: 42, is_bot: false },
        message: { message_id: 250, chat: { id: 777 } },
        data: "approve:ui_001",
      },
    },
  ]

  const watcher = createTriggerWatcher({
    doc: { nodes: [{ id: "tg", typeId: spec.id, config: { concurrencyMode: "parallel", maxConcurrency: 4 } }] },
    registry: { nodes: new Map([[spec.id, spec]]) },
    managedRuns: true,
    triggerDrivers: {
      "telegram-message": (item, ctx) => watchMessages(item, {
        ...ctx,
        pluginConfig: { botToken: "555:conc-test" },
        fetch: async (url, req) => {
          const method = url.split("/").pop()
          if (method === "answerCallbackQuery") {
            return { ok: true, status: 200, json: async () => ({ ok: true, result: true }) }
          }
          pollCount++
          if (pollCount === 1) return { ok: true, status: 200, json: async () => ({ ok: true, result: updates }) }
          secondPoll.resolve(req.signal)
          return new Promise((_, reject) => req.signal.addEventListener("abort", () => reject(req.signal.reason), { once: true }))
        },
      }),
    },
    onFire: (event) => fired.push(event),
  })

  try {
    await watcher.start()
    await secondPoll.promise
    // Both the message run AND the approval callback must have started concurrently (neither finished yet!)
    assert.equal(fired.length, 2)
    assert.equal(watcher.getActiveCount(), 2)
    assert.equal(fired[0].payload.summary, "开始拼背包界面")
    assert.equal(fired[1].payload.summary, "[按钮] approve:ui_001")

    const msgOut = spec.run({ trigger: fired[0] }).outputs
    assert.equal(msgOut.replyToMessageId, 250)
    assert.equal(msgOut.chatId, "777")

    const cbOut = spec.run({ trigger: fired[1] }).outputs
    assert.equal(cbOut.eventType, "callback")
    assert.equal(cbOut.callbackData, "approve:ui_001")
    assert.equal(cbOut.replyToMessageId, 250)

    await watcher.notifyRunFinished(fired[1].runId)
    assert.equal(watcher.getActiveCount(), 1)
    await watcher.notifyRunFinished(fired[0].runId)
    assert.equal(watcher.getActiveCount(), 0)
  } finally {
    watcher.stop()
  }

  // Test telegram.edit-buttons clears buttons when empty and sets new buttons when provided
  const httpCalls = []
  await nodes["telegram.edit-buttons"].run({
    pluginConfig: { botToken: "555:conc-test" },
    node: { config: {} },
    input: async (id) => ({ chatId: "777", messageId: 250, buttons: "" }[id]),
    services: {
      http: async (req) => {
        httpCalls.push(req)
        return { status: 200, text: JSON.stringify({ ok: true, result: true }) }
      },
    },
  })
  assert.equal(httpCalls.length, 1)
  assert.match(httpCalls[0].url, /\/editMessageReplyMarkup$/)
  assert.deepEqual(httpCalls[0].body, {
    chat_id: "777",
    message_id: 250,
    reply_markup: { inline_keyboard: [] },
  })
})
