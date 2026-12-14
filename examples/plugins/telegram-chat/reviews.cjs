"use strict"
const { randomUUID } = require("node:crypto")

const keyFor = (chat, id) => String(chat) + ":" + id
const object = v => v != null && typeof v === "object" && !Array.isArray(v)
const scalar = (old, raw) => {
  if (typeof old === "string") return raw
  if (typeof old === "boolean" && /^(是|否|true|false)$/i.test(raw)) return /^(是|true)$/i.test(raw)
  if (typeof old === "number" && raw && Number.isFinite(Number(raw))) return Number(raw)
  if (old === null) {
    // Preserve arbitrary text, including leading zeros. Allow quoted numeric text.
    if (/^(true|false|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(raw)) return JSON.parse(raw)
    if (raw.startsWith('"')) { try { return JSON.parse(raw) } catch {} }
    return raw
  }
  throw new Error("请检查值的类型，布尔值用 true 或 false")
}

function edit(data, text) {
  if (!object(data)) return scalar(data, text)
  const result = { ...data }
  for (const line of text.split(/\r?\n/)) {
    const pos = line.indexOf("=")
    const key = line.slice(0, pos).trim()
    if (pos < 1 || !Object.hasOwn(result, key)) throw new Error("请按参数 ID=值 修改，每行一个")
    result[key] = scalar(result[key], line.slice(pos + 1).trim())
  }
  return result
}

// One map per active Bot. Replies are resolved here before the keyed queue,
// so the originating run can continue without admitting a second invocation.
function createReviews(token, request, watchSignal, timeoutMs = 600000) {
  const pending = new Map()
  async function api(method, body, signal = watchSignal) {
    const res = await request("https://api.telegram.org/bot" + token + "/" + method, {
      method: "POST", redirect: "error", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    })
    const data = await res.json()
    if (!res.ok || !data.ok) throw new Error("无法发送核查消息")
    return data.result
  }

  async function ask(payload, req, signal, deadline = Date.now() + timeoutMs) {
    const msg = payload.message
    const chat = msg?.chat?.id
    const owner = msg?.from?.id
    if (!chat || !owner || msg.sender_chat || msg.from.is_bot || !msg.message_id ||
        payload.botUserId !== token.split(":")[0]) throw new Error("无法验证发起人，请在桌面核查")
    const question = req.reason === "question"
    const values = req.data
    const fields = object(values) ? Object.entries(values) : []
    const details = question ? req.questions.map(q => [q.question, ...(q.options ?? [])].join(" · ")).join("\n") :
      object(values) ? fields.map(([key, value]) => key + " = " + (value ?? "待填写")).join("\n") :
      String(values ?? "")
    const hint = question ? "直接回复本条消息回答问题。" : req.editable
      ? (object(values) ? "回复本条消息修改，每行一个 ID=值。待填的纯数字文本请加英文双引号。" : "回复本条消息输入新值。") + " 修改后请再次确认。"
      : "请核查后确认。"
    const note = String(req.note || "").replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\s，。；）]+/g, "（本地路径）")
    const text = [req.title, note, details, hint, "仅发起人可操作，首次发卡后 10 分钟内有效。"].filter(Boolean).join("\n\n")
    if (!question && (fields.some(([key]) => /password|token|secret|api[_-]?key|密码|密钥|凭据/i.test(key))
        || /(?:[A-Za-z]:[\\/]|\\\\|https?:\/\/)/i.test(details))) {
      throw new Error("含敏感字段，请在桌面核查")
    }
    if (text.length > 3800 || (!question && (Array.isArray(values) || fields.some(([,v]) => v && typeof v === "object")))) {
      throw new Error("复杂数据请在桌面核查")
    }
    const id = randomUUID()
    const buttons = [{ text: "取消", callback_data: "review:no:" + id }]
    if (!question) buttons.unshift({ text: "确认执行", callback_data: "review:yes:" + id })
    const sent = await api("sendMessage", {
      chat_id: chat, text, reply_parameters: { message_id: msg.message_id },
      ...(msg.message_thread_id ? { message_thread_id: msg.message_thread_id } : {}),
      reply_markup: { inline_keyboard: [buttons] },
    }, signal)
    const key = keyFor(chat, sent.message_id)
    const stop = AbortSignal.any([watchSignal, signal])
    return new Promise(resolve => {
      const cancel = () => finish({ action: "reject", comment: "等待取消或超时" })
      const timer = setTimeout(cancel, Math.max(0, deadline - Date.now()))
      const finish = decision => {
        if (!pending.delete(key)) return
        clearTimeout(timer)
        stop.removeEventListener("abort", cancel)
        void api("editMessageReplyMarkup", { chat_id: chat, message_id: sent.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {})
        resolve(decision)
      }
      pending.set(key, { owner, id, req, finish, payload, signal, question, deadline })
      if (stop.aborted) cancel()
      else stop.addEventListener("abort", cancel, { once: true })
    })
  }

  async function consume(update) {
    const cb = update.callback_query
    const msg = cb?.message || update.message
    const replyId = cb ? msg?.message_id : msg?.reply_to_message?.message_id
    const chat = msg?.chat?.id
    const entry = pending.get(keyFor(chat, replyId))
    if (!entry) return Boolean(cb?.data?.startsWith("review:"))
    const actor = cb?.from || msg.from
    if (actor?.id !== entry.owner || actor.is_bot || (!cb && msg.sender_chat)) return true
    const { req, id, finish, question } = entry
    const text = String(msg?.text ?? "").trim()
    if (cb ? cb.data === "review:no:" + id : text === "取消") {
      finish({ action: "reject", comment: "发起人取消" })
    } else if (question && !cb && text) {
      const answers = text.split(/\r?\n/)
      if (req.questions.length > 1 && answers.length !== req.questions.length) {
        await api("sendMessage", { chat_id: chat, text: "请回复原问题，每个问题的答案写一行。" })
      } else finish({ action: "resume", answer: text, answers: req.questions.length > 1 ? answers : [text] })
    } else if (!question && cb?.data === "review:yes:" + id) {
      if (req.editable && object(req.data) && Object.values(req.data).some(v => v === null || v === "")) {
        await api("sendMessage", { chat_id: chat, text: "仍有参数待填写，请回复原核查消息补充。" })
      } else finish({ action: "resume", ...(req.editable ? { overrideValue: req.data } : {}) })
    } else if (!question && !cb && text && req.editable) {
      let data
      try { data = edit(req.data, text) }
      catch (err) {
        await api("sendMessage", { chat_id: chat, text: err.message + "，请回复原核查消息重试。" })
        return true
      }
      // Retire old buttons before the replacement is sent. Promise adoption
      // lets only the newest confirmation resolve the original RPC.
      finish(ask(entry.payload, { ...req, data }, entry.signal, entry.deadline))
    }
    return true
  }
  return { ask, consume }
}
module.exports = { createReviews }
