"use strict"
const test = require("node:test")
const assert = require("node:assert/strict")
const { createReviews } = require("./reviews.cjs")

function setup(timeout) {
  const ctl = new AbortController()
  const sent = []
  const api = async (url, opts) => {
    if (url.endsWith("/sendMessage")) sent.push(JSON.parse(opts.body))
    return { ok: true, json: async () => ({ ok: true, result: { message_id: sent.length } }) }
  }
  const reviews = createReviews("123:fake", api, ctl.signal, timeout)
  const payload = { botUserId: "123", message: { message_id: 17, chat: { id: -10 }, from: { id: 42 } } }
  const req = { reason: "gate", editable: true, title: "测试", data: { channels: "demo", update: false } }
  const ask = (r = req) => reviews.ask(payload, r, ctl.signal)
  const click = (id, user = 42, choice = 0, chat = -10) => reviews.consume({
    callback_query: { message: { message_id: id, chat: { id: chat } }, from: { id: user },
      data: sent[id - 1].reply_markup.inline_keyboard[0][choice].callback_data },
  })
  const reply = (id, text, user = 42) => reviews.consume({
    message: { chat: { id: -10 }, from: { id: user }, reply_to_message: { message_id: id }, text },
  })
  return { ask, click, reply, ctl, sent }
}

test("only the initiator can change and confirm the latest card in the same chat", async () => {
  const { ask, click, reply, sent } = setup()
  const promise = ask()
  await new Promise(setImmediate)
  await click(1, 7)
  await click(1, 42, 0, -22)
  await reply(1, "channels=fake", 7)
  assert.equal(sent.length, 1)
  await reply(1, "channels=jjw2\nupdate=true")
  await new Promise(setImmediate)
  assert.match(sent[1].text, /channels = jjw2/)
  await click(1, 42, 1)
  await click(2)
  assert.deepEqual(await promise, { action: "resume", overrideValue: { channels: "jjw2", update: true } })
})

test("cancellation, timeout and watch shutdown do not approve", async () => {
  const { ask, click, ctl } = setup(100)
  const first = ask()
  await new Promise(setImmediate)
  await click(1, 42, 1)
  assert.equal((await first).action, "reject")
  assert.equal((await ask()).action, "reject")
  const third = ask()
  await new Promise(setImmediate)
  ctl.abort()
  assert.equal((await third).action, "reject")
})

test("input questions and child gates resume separately", async () => {
  const { ask, click, reply } = setup()
  const question = ask({ reason: "question", questions: [{ question: "哪个渠道？" }] })
  await new Promise(setImmediate)
  await reply(1, "jjw2")
  assert.equal((await question).answer, "jjw2")
  const gate = ask({ reason: "gate", editable: true, data: "demo" })
  await new Promise(setImmediate)
  await reply(2, "jjw2")
  await new Promise(setImmediate)
  await click(3)
  assert.equal((await gate).overrideValue, "jjw2")
})

test("missing values block approval and accept typed replies", async () => {
  const { ask, click, reply, sent } = setup()
  const promise = ask({ reason: "gate", editable: true, data: { label: null, count: null, active: null } })
  await new Promise(setImmediate)
  await click(1)
  assert.match(sent[1].text, /待填写/)
  await reply(1, 'label="123"\ncount=42\nactive=false')
  await new Promise(setImmediate)
  await click(3)
  assert.deepEqual((await promise).overrideValue, { label: "123", count: 42, active: false })
})
