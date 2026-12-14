"use strict"
const { setTimeout: wait } = require("node:timers/promises")
const {
  TOKEN_PATTERN,
  isChatAllowed,
  extractLargestPhotoFileId,
  downloadTelegramPhoto,
} = require("./helpers.cjs")

const { createReviews } = require("./reviews.cjs")
const { selectBot, claimPolling } = require("./bots.cjs")

function buildTriggerOutputs(payload) {
  if (payload?.eventType === "callback" && payload.callbackQuery) {
    const cb = payload.callbackQuery
    const msg = cb.message ?? payload.message ?? {}
    const chatId = msg.chat?.id ?? cb.from?.id ?? ""
    const messageId = Number(msg.message_id) || 0
    return {
      chatId: String(chatId),
      messageId,
      replyToMessageId: Number(payload?.replyToMessageId) || messageId,
      text: String(cb.data ?? payload.callbackData ?? ""),
      message: cb,
      eventType: "callback",
      callbackData: String(cb.data ?? payload.callbackData ?? ""),
      photoFileId: "",
    }
  }
  const message = payload?.message
  if (!message) throw new Error("请开启监听，然后向 Bot 发送消息或点击审批按钮")
  const photoFileId = typeof payload?.photoFileId === "string"
    ? payload.photoFileId
    : extractLargestPhotoFileId(message)
  const replyToMessageId = Number(payload?.replyToMessageId ?? message.reply_to_message?.message_id) || 0
  return {
    chatId: String(message.chat.id),
    messageId: message.message_id,
    replyToMessageId,
    text: message.text ?? message.caption ?? "",
    message,
    eventType: "message",
    callbackData: "",
    photoFileId,
  }
}

// Telegram entity offsets and JavaScript string indexes both use UTF-16.
function addressedRequest(message, username) {
  const caption = message.text == null
  const text = caption ? message.caption : message.text
  const entities = caption ? message.caption_entities : message.entities
  if (typeof text !== "string" || !Array.isArray(entities)) return null
  const target = "@" + username.toLowerCase()
  let result = text
  let matched = false
  for (const { type, offset, length } of [...entities].sort((a, b) => b.offset - a.offset)) {
    if (!Number.isInteger(offset) || !Number.isInteger(length) || offset < 0 || length < 1
        || offset + length > text.length) continue
    const value = text.slice(offset, offset + length).toLowerCase()
    if (type === "mention" ? value !== target :
      type !== "bot_command" || !/^\/\w+@/.test(value) || value.slice(value.indexOf("@")) !== target) continue
    matched = true
    result = result.slice(0, offset) + " " + result.slice(offset + length)
  }
  return matched ? result.trim() : null
}

function messageEntry(sdk) {
  const concurrencyDefaults = typeof sdk.triggerConcurrencyDefaults === "function"
    ? sdk.triggerConcurrencyDefaults({ concurrencyMode: "parallel", maxConcurrency: 4 })
    : { concurrencyMode: "parallel", maxConcurrency: 4 }
  const concurrencyFields = typeof sdk.triggerConcurrencyFields === "function"
    ? sdk.triggerConcurrencyFields({ defaultMode: "parallel", includeKeyed: true })
    : []
  return {
    id: "telegram.on-message", label: "Telegram 用户消息触发", glyph: "radar", style: "trigger",
    mode: "action", entry: true,
    trigger: { kind: "telegram-message", queue: "all", concurrency: "parallel", maxConcurrency: 4, groupKeyField: "groupKey" },
    audit: { tier: "gate", label: "收到用户消息或按钮审批" },
    script: { alias: "onTelegramMessage" },
    inputs: [], outputs: [
      sdk.pin("done", "收到消息", "Exec"), sdk.pin("chatId", "聊天 ID", "Text"),
      sdk.pin("messageId", "消息 ID", "Number"),
      sdk.pin("replyToMessageId", "被回复消息 ID", "Number"),
      sdk.pin("text", "消息文本或媒体说明", "Text"),
      sdk.pin("message", "原始消息", "JSON"),
      sdk.pin("eventType", "事件类型", "Text"),
      sdk.pin("callbackData", "按钮回调值", "Text"),
      sdk.pin("photoFileId", "图片文件 ID", "Text"),
      sdk.pin("image", "用户回传图片", "Image"),
    ],
    defaults: { ...concurrencyDefaults, requireMention: false, triggerReview: false },
    fields: [
      sdk.field("requireMention", "收信范围", "Boolean", "select", {
        options: [[false, "全部允许的消息"], [true, "仅明确 @ 当前 Bot"]],
      }),
      sdk.field("triggerReview", "参数与核查", "Boolean", "select", {
        options: [[false, "仅在桌面处理"], [true, "发起人可在聊天中修改并确认"]],
      }),
      ...concurrencyFields,
    ],
    run(ctx) {
      const payload = ctx.trigger?.payload
      const outputs = buildTriggerOutputs(payload)
      if (ctx.node.config.requireMention === true) {
        if (typeof payload.addressedText !== "string") throw new Error("请重新开启仅 @ 当前 Bot 的监听")
        outputs.text = payload.addressedText
      }
      const token = String(ctx.pluginConfig?.botToken ?? "").trim()
      if (payload.botUserId && (payload.botUserId !== token.split(":")[0]
        || !isChatAllowed(ctx.pluginConfig, outputs.chatId))) {
        throw new Error("Bot 身份或白名单已变更，请重新开启对应监听")
      }
      if (outputs.photoFileId && TOKEN_PATTERN.test(token) && typeof ctx.services?.saveArtifact === "function") {
        return downloadTelegramPhoto(token, outputs.photoFileId, ctx).then(
          (image) => sdk.action(image ? { ...outputs, image } : outputs),
          (err) => {
            ctx.log?.("下载 Telegram 用户回传图片失败：" + (err?.message || String(err)), "warn")
            return sdk.action(outputs)
          }
        )
      }
      return sdk.action(outputs)
    },
  }
}

async function ackCallbackQuery(request, token, callbackQueryId, signal) {
  if (!callbackQueryId) return
  try {
    await request("https://api.telegram.org/bot" + token + "/answerCallbackQuery", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ callback_query_id: callbackQueryId }),
    })
  } catch {}
}

function watchMessages(item, { pluginConfig: settings, signal, fire, updateStatus, onReview, fetch: request = globalThis.fetch }) {
  const pluginConfig = selectBot(settings, item.config?.botId)
  const token = String(pluginConfig?.botToken ?? "").trim()
  if (!TOKEN_PATTERN.test(token)) throw new Error("请在扩展设置保存 Bot Token，并使用支持触发器配置的桌面宿主")
  const reviews = item.config?.triggerReview === true && createReviews(token, request, signal)
  if (reviews) {
    if (!onReview) throw new Error("请升级 BP Studio 以支持聊天核查")
    onReview(reviews.ask)
  }
  const release = claimPolling(token)
  const botUserId = token.split(":")[0]
  const requireMention = item.config?.requireMention === true
  let username
  async function poll() {
    let offset
    let delay = 1000
    while (!signal.aborted) {
      try {
        if (requireMention && !username) {
          const identity = await request("https://api.telegram.org/bot" + token + "/getMe", {
            method: "GET", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
          })
          if ([401, 404].includes(identity.status)) {
            updateStatus({ state: "error", error: "Token 无效，请更新配置并重新开启监听" })
            return
          }
          const me = await identity.json()
          if (!identity.ok || !me?.ok || !me.result?.username) throw new Error("getMe")
          username = me.result.username
        }
        const response = await request("https://api.telegram.org/bot" + token + "/getUpdates", {
          method: "POST", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(40000)]),
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            offset,
            timeout: 25,
            limit: 20,
            allowed_updates: ["message", "callback_query"],
          }),
        })
        if ([401, 404, 409].includes(response.status)) {
          const detail = response.status === 409 ? "收信冲突，请检查 webhook 或其他轮询实例" : "Token 无效，请更新配置并重新开启监听"
          updateStatus({ state: "error", error: detail, detail })
          return
        }
        const data = await response.json()
        if (!response.ok || !data.ok || !Array.isArray(data.result)) {
          if (response.status === 429 && Number.isSafeInteger(data.parameters?.retry_after)) {
            delay = Math.max(delay, data.parameters.retry_after * 1000)
          }
          throw new Error("poll")
        }
        signal.throwIfAborted()
        updateStatus({ state: "watching", error: null, detail: requireMention ? "仅接收 @" + username + " 的消息" : "正在监听 Telegram 消息与审批按钮" })
        for (const update of data.result) {
          signal.throwIfAborted()
          if (!Number.isSafeInteger(update.update_id)) throw new Error("invalid update")
          if (update.callback_query && !update.callback_query.from?.is_bot) {
            const cb = update.callback_query
            const chatId = cb.message?.chat?.id ?? cb.from?.id
            await ackCallbackQuery(request, token, cb.id, signal)
            if (reviews && await reviews.consume(update)) {
              offset = update.update_id + 1
              continue
            }
            if (!requireMention && isChatAllowed(pluginConfig, chatId)) {
              const callbackData = String(cb.data ?? "")
              const replyToMessageId = Number(cb.message?.message_id) || 0
              await fire({
                botUserId,
                eventType: "callback",
                callbackQuery: cb,
                callbackData,
                message: cb.message ?? null,
                chatId: String(chatId ?? ""),
                replyToMessageId,
                groupKey: String(chatId ?? ""),
                summary: "[按钮] " + (callbackData.slice(0, 32) || "回调"),
                updateId: update.update_id,
              })
            }
          } else if (update.message && !update.message.from?.is_bot) {
            const msg = update.message
            if (reviews && await reviews.consume(update)) {
              offset = update.update_id + 1
              continue
            }
            if (isChatAllowed(pluginConfig, msg.chat?.id)) {
              const addressedText = requireMention ? addressedRequest(msg, username) : undefined
              if (addressedText === null) {
                offset = update.update_id + 1
                continue
              }
              const photoFileId = extractLargestPhotoFileId(msg)
              const rawSummary = String(msg.text ?? msg.caption ?? "").trim().replace(/\s+/g, " ")
              const summary = rawSummary
                ? rawSummary.slice(0, 32)
                : (photoFileId ? "[图片消息]" : "Telegram 消息")
              await fire({
                botUserId,
                eventType: "message",
                addressedText,
                message: msg,
                chatId: String(msg.chat?.id ?? ""),
                replyToMessageId: Number(msg.reply_to_message?.message_id) || 0,
                groupKey: String(msg.chat?.id ?? ""),
                summary,
                photoFileId,
                updateId: update.update_id,
              })
            }
          }
          offset = update.update_id + 1
        }
        delay = 1000
      } catch {
        if (signal.aborted) return
        updateStatus({ state: "error", error: "Telegram 收信暂时失败", detail: "稍后自动重试" })
        await wait(delay, undefined, { signal }).catch(() => {})
        delay = Math.min(delay * 2, 30000)
      }
    }
  }
  updateStatus({ state: "watching", detail: "正在连接 Telegram" })
  void poll().finally(release)
}

module.exports = { messageEntry, watchMessages }
