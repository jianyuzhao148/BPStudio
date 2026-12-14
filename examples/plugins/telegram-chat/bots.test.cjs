"use strict"
const test = require("node:test")
const assert = require("node:assert/strict")
const { createPluginSdk } = require("../../../crates/bp-core/plugin-sdk/node/sdk.cjs")
const plugin = require("./index.cjs")(createPluginSdk())
const watch = plugin.triggers["telegram-message"]
const node = id => plugin.nodes.find(n => n.id === "telegram." + id)
const config = {
  botToken: "101:fake_main", allowedChatIds: "11",
  bots: [{ id: "other", name: "副号", allowedChatIds: "22" }],
  botsSecret_other: "202:fake_other",
}
const context = (botId, inputs = {}) => ({
  pluginConfig: config, node: { config: { botId } }, input: async key => inputs[key],
})
const messages = [11, 22].map(id => ({ update_id: id, message: { chat: { id }, message_id: id, text: "hi" } }))

test("two watchers filter independently and release their own polling locks", async t => {
  function start(botId, token) {
    const ctl = new AbortController()
    t.after(() => ctl.abort())
    const events = []
    const options = {
      pluginConfig: config, signal: ctl.signal, updateStatus() {}, fire: e => events.push(e),
      async fetch(url, { signal, body }) {
        assert.equal(url, "https://api.telegram.org/bot" + token + "/getUpdates")
        if (JSON.parse(body).offset) return new Promise((_, reject) => signal.addEventListener("abort", reject))
        return { ok: true, json: async () => ({ ok: true, result: messages }) }
      },
    }
    const begin = () => watch({ config: { botId } }, options)
    begin()
    return { ctl, events, begin }
  }
  const main = start(undefined, config.botToken)
  const other = start("other", config.botsSecret_other)
  await new Promise(setImmediate)
  assert.deepEqual(main.events.map(e => e.chatId), ["11"])
  assert.deepEqual(other.events.map(e => e.chatId), ["22"])
  assert.throws(main.begin, /已有/)
  await assert.rejects(node("receive-message").run(context("other")), /已有/)
  main.ctl.abort()
  await new Promise(setImmediate)
  start("", config.botToken)
  assert.throws(other.begin, /已有/)
  const out = await node("on-message").run({ ...context("other"), trigger: { payload: other.events[0] } })
  assert.equal(out.outputs.botId, "other")
  for (const changed of [{ ...config, botsSecret_other: "303:new" },
    { ...config, bots: [{ id: "other", allowedChatIds: "33" }] }]) {
    await assert.rejects(node("on-message").run({
      ...context("other"), pluginConfig: changed, trigger: { payload: other.events[0] },
    }), /已变更/)
  }
  assert.equal(JSON.stringify(out).includes(config.botsSecret_other), false)
})

test("legacy default, explicit selection and reply wire resolve the expected sender", async () => {
  for (const [id, wire, expected] of [[undefined, undefined, config.botToken], ["other", undefined, config.botsSecret_other],
    ["", "other", config.botsSecret_other], ["other", "", config.botToken]]) {
    const ctx = context(id, { chatId: "22", text: "hello", botId: wire })
    let request
    ctx.services = { http: async r => {
      request = r
      return { text: JSON.stringify({ ok: true, result: { message_id: 1 } }) }
    } }
    await node("send-message").run(ctx)
    assert.equal(request.url, "https://api.telegram.org/bot" + expected + "/sendMessage")
  }
  await assert.rejects(node("send-message").run(context("deleted")), /不存在/)
  for (const n of plugin.nodes.filter(n => n.id !== "telegram.ask-bot")) {
    assert.equal(n.fields.find(f => f.id === "botId").pluginProfiles, "bots")
  }
})

test("probe handles secondary-only profiles and reports failures without tokens", async () => {
  const probe = plugin.probes[0]
  const fetch = async url => {
    if (url.includes(config.botToken)) throw new Error(url)
    return { ok: true, json: async () => ({ ok: true, result: { username: "test_bot" } }) }
  }
  const result = await probe.run(config, { fetch })
  assert.equal(result.ok, false)
  assert.match(result.message, /副号 → @test_bot/)
  assert.ok(!result.message.includes(config.botToken))
  assert.ok((await probe.run({ ...config, botToken: "" }, { fetch })).ok)
})

test("mention mode only dispatches exact Bot entities, strips addressing, advances ignored updates", async t => {
  const ctl = new AbortController()
  t.after(() => ctl.abort())
  const sent = []
  const mention = { type: "mention", offset: 0, length: 9 }
  const events = [
    { text: "普通消息" }, { text: "回复", reply_to_message: { message_id: 1 } },
    { text: "@Else_bot", entities: [mention] },
    { text: "@Test_bot2", entities: [{ ...mention, length: 10 }] },
    { text: "@Test_bot", entities: [{ ...mention, type: "code" }] },
    { text: "🙂 @tEST_bot 帮忙", entities: [{ ...mention, offset: 3 }] },
    { caption: "@Test_bot 图片说明", caption_entities: [mention] },
    { text: "/ask@Test_bot 问题", entities: [{ type: "bot_command", offset: 0, length: 13 }] },
    { text: "/ask@Else_bot 问题", entities: [{ type: "bot_command", offset: 0, length: 13 }] },
    { text: "@Test_bot", entities: [mention] },
    { text: "@Test_bot 错误群组", entities: [mention], chat: { id: 11 } },
  ].map((m, i) => ({ update_id: i, message: { chat: { id: 22 }, message_id: i + 1, ...m } }))
  events.push({ update_id: 11, callback_query: { id: "q", from: { id: 22 }, data: "run" } })
  const calls = []
  const item = { config: { botId: "other", requireMention: true } }
  watch(item, {
    pluginConfig: config, signal: ctl.signal, updateStatus() {}, fire: e => sent.push(e),
    async fetch(url, options) {
      calls.push(url.split("/").pop())
      if (url.endsWith("/getMe")) return { ok: true, json: async () => ({ ok: true, result: { username: "Test_bot" } }) }
      if (url.endsWith("/answerCallbackQuery")) return {}
      const { offset } = JSON.parse(options.body)
      if (offset !== undefined) {
        calls.push(offset)
        ctl.abort()
      }
      return { ok: true, json: async () => ({ ok: true, result: events }) }
    },
  })
  await new Promise(setImmediate)
  assert.deepEqual(calls, ["getMe", "getUpdates", "answerCallbackQuery", "getUpdates", 12])
  assert.deepEqual(sent.map(e => e.addressedText), ["🙂   帮忙", "图片说明", "问题", ""])
  const ctx = { ...context("other"), node: item, trigger: { payload: sent[1] } }
  assert.equal((await node("on-message").run(ctx)).outputs.text, "图片说明")
  await assert.rejects(node("on-message").run({ ...ctx, trigger: { payload: events[0] } }), /重新开启/)
})

test("photo and image document round trip as an uncompressed reply from the receiving Bot", async t => {
  const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
  const requests = []
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push({ url, body: options.body })
    if (url.endsWith("/getFile")) return Response.json({ok:true, result:{file_path:"photos/demo.png"}})
    if (url.endsWith("/photos/demo.png")) return new Response(bytes)
    return Response.json({ok:true, result:{message_id:99}})
  })
  for (const media of [
    {photo:[{file_id:"thumbnail"},{file_id:"full"}]},
    {document:{file_id:"full",mime_type:"image/png"}},
  ]) {
    requests.length=0
    const incoming = await node("on-message").run({
      ...context("other"),
      trigger:{payload:{botUserId:"202",message:{chat:{id:22},message_id:17,caption:"抠图",...media}}},
      services:{saveArtifact:async (name, data) => {
        assert.deepEqual(data,bytes)
        return "incoming.png"
      }},
    })
    assert.equal(JSON.parse(requests[0].body).file_id,"full")
    assert.equal(incoming.outputs.image.path,"incoming.png")
    const send=context("",{botId:incoming.outputs.botId,chatId:incoming.outputs.chatId,
      replyTo:incoming.outputs.messageId,image:{kind:"image",path:"cutout.png"}})
    send.node.config.asDocument=true
    send.services={readBinary:async path=>{assert.equal(path,"cutout.png");return bytes}}
    await node("send-photo").run(send)
    const {url,body}=requests[2]
    assert.equal(url,"https://api.telegram.org/bot202:fake_other/sendDocument")
    assert.equal(body.get("chat_id"),"22")
    assert.equal(JSON.parse(body.get("reply_parameters")).message_id,17)
    assert.equal(body.get("document").type,"image/png")
    assert.deepEqual(new Uint8Array(await body.get("document").arrayBuffer()),bytes)
    assert.equal(body.has("photo"),false)
    send.node.config.asDocument=false
    await node("send-photo").run(send)
    assert.ok(requests[3].url.endsWith("/sendPhoto"))
  }
})
