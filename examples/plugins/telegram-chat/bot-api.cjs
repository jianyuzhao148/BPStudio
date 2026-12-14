"use strict"
const {
  requireBotToken,
  isChatAllowed,
  extractLargestPhotoFileId,
  normalizeInlineKeyboard,
  readImageForUpload,
  callTelegramMultipart,
  downloadTelegramPhoto,
} = require("./helpers.cjs")

async function call(ctx, method, body) {
  const token = requireBotToken(ctx.pluginConfig)
  ctx.signal?.throwIfAborted()
  let response
  try {
    response = await ctx.services.http({
      method: "POST", url: "https://api.telegram.org/bot" + token + "/" + method,
      body, timeoutMs: ((body.timeout || 0) + 15) * 1000,
    }, ctx.signal)
  } catch (err) {
    ctx.signal?.throwIfAborted()
    const status = /^HTTP (\d{3})\b/.exec(err.message)?.[1]
    if (status === "409") throw new Error("Telegram 收信冲突，请检查是否已启用 webhook 或其他轮询实例")
    if (status === "401") throw new Error("Telegram 拒绝了 Bot Token，请检查扩展设置")
    throw new Error("Telegram " + method + " 请求失败" + (status ? "（HTTP " + status + "）" : "，请检查网络"))
  }
  const data = JSON.parse(response.text)
  if (data.ok !== true) throw new Error("Telegram " + method + " 未成功" + (data.description ? "：" + data.description : ""))
  return data.result
}

function normalizeParseMode(raw) {
  const value = String(raw ?? "").trim()
  if (!value) return ""
  if (value === "HTML" || value === "MarkdownV2" || value === "Markdown") return value
  throw new Error("不支持的 parseMode：" + value)
}

function normalizeReplyTo(replyTo) {
  if (replyTo == null || replyTo === "") return undefined
  const num = Number(replyTo)
  if (!Number.isSafeInteger(num) || num < 1) throw new Error("回复消息 ID 必须为正整数")
  return { message_id: num }
}

module.exports = (sdk) => {
  const pin = sdk.pin
  const input = pin("in", "执行", "Exec", true)
  const failed = pin("failed", "失败", "Exec")
  const error = pin("error", "错误", "Text")
  const parseModeField = sdk.field("parseMode", "文本格式", "Text", "select", {
    options: [
      ["", "纯文本（默认）"],
      ["HTML", "HTML"],
      ["MarkdownV2", "MarkdownV2"],
    ],
  })

  return [{
    id: "telegram.receive-message", label: "Bot 接收用户消息", mode: "action", glyph: "comment", style: "data",
    audit: { tier: "side-effect", label: "读取并确认 Telegram 更新" },
    script: { alias: "telegramReceiveMessage", defaultOutput: "text" },
    inputs: [input],
    outputs: [pin("done", "收到消息", "Exec"), pin("empty", "无消息", "Exec"), failed,
      pin("chatId", "聊天 ID", "Text"), pin("messageId", "消息 ID", "Number"),
      pin("text", "消息文本或媒体说明", "Text"), pin("message", "原始消息", "JSON"),
      pin("eventType", "事件类型", "Text"), pin("callbackData", "按钮回调值", "Text"),
      pin("photoFileId", "图片文件 ID", "Text"), pin("image", "用户回传图片", "Image"), error],
    defaults: { timeout: 20 },
    fields: [sdk.field("timeout", "等待秒数（0–50）", "Number", "number")],
    async run(ctx) {
      const timeout = Number(ctx.node.config.timeout ?? 20)
      if (!Number.isInteger(timeout) || timeout < 0 || timeout > 50) throw new Error("等待秒数应为 0–50 的整数")
      const query = { limit: 1, allowed_updates: ["message", "callback_query"] }
      const [update] = await call(ctx, "getUpdates", { ...query, timeout })
      if (!update) return sdk.action({}, "empty")
      if (!Number.isSafeInteger(update.update_id)) throw new Error("Telegram 返回了无效更新编号")
      // Advancing the offset confirms this update. The next one remains pending.
      await call(ctx, "getUpdates", { ...query, timeout: 0, offset: update.update_id + 1 })
      if (update.callback_query && !update.callback_query.from?.is_bot) {
        const cb = update.callback_query
        const chatId = cb.message?.chat?.id ?? cb.from?.id
        try { await call(ctx, "answerCallbackQuery", { callback_query_id: cb.id }) } catch {}
        if (!isChatAllowed(ctx.pluginConfig, chatId)) return sdk.action({}, "empty")
        return sdk.action({
          chatId: String(chatId),
          messageId: Number(cb.message?.message_id) || 0,
          text: String(cb.data ?? ""),
          message: cb,
          eventType: "callback",
          callbackData: String(cb.data ?? ""),
          photoFileId: "",
        })
      }
      const msg = update.message
      if (!msg || msg.from?.is_bot || !isChatAllowed(ctx.pluginConfig, msg.chat?.id)) return sdk.action({}, "empty")
      const photoFileId = extractLargestPhotoFileId(msg)
      let image = undefined
      if (photoFileId && typeof ctx.services?.saveArtifact === "function") {
        try {
          image = await downloadTelegramPhoto(requireBotToken(ctx.pluginConfig), photoFileId, ctx)
        } catch (err) {
          ctx.log?.("下载 Telegram 图片失败：" + (err?.message || String(err)), "warn")
        }
      }
      return sdk.action({
        chatId: String(msg.chat.id),
        messageId: msg.message_id,
        text: msg.text ?? msg.caption ?? "",
        message: msg,
        eventType: "message",
        callbackData: "",
        photoFileId,
        ...(image ? { image } : {}),
      })
    },
  }, {
    id: "telegram.send-message", label: "Bot 发送文本", mode: "action", glyph: "comment", style: "data",
    audit: { tier: "side-effect", label: "向聊天发送消息" },
    script: { alias: "telegramSendMessage", defaultOutput: "messageId" },
    inputs: [
      input,
      pin("chatId", "聊天 ID", "Text"),
      pin("text", "发送文本", "Text"),
      pin("replyTo", "回复消息 ID（可选）", "Number"),
      pin("buttons", "内联按钮（可选）", "JSON"),
    ],
    outputs: [pin("done", "已发送", "Exec"), failed, pin("messageId", "已发消息 ID", "Number"), error],
    defaults: { chatId: "", text: "", parseMode: "", buttons: "" },
    fields: [
      sdk.field("chatId", "聊天 ID", "Text", "text", { required: true }),
      sdk.field("text", "发送文本", "Text", "textarea", { required: true }),
      parseModeField,
      sdk.field("buttons", "内联按钮 JSON（可选，如 [[\"✅ 通过\",\"approve\"]]）", "JSON", "textarea"),
    ],
    async run(ctx) {
      const chatId = String(await ctx.input("chatId") ?? "").trim()
      const text = String(await ctx.input("text") ?? "")
      if (!chatId || !text.trim() || Array.from(text).length > 4096) throw new Error("请提供聊天 ID 和 1–4096 个字符的文本")
      const body = { chat_id: chatId, text }
      const parseMode = normalizeParseMode(ctx.node.config?.parseMode)
      if (parseMode) body.parse_mode = parseMode
      const replyParameters = normalizeReplyTo(await ctx.input("replyTo"))
      if (replyParameters) body.reply_parameters = replyParameters
      const replyMarkup = normalizeInlineKeyboard(await ctx.input("buttons"))
      if (replyMarkup) body.reply_markup = replyMarkup
      const message = await call(ctx, "sendMessage", body)
      return sdk.action({ messageId: message.message_id })
    },
  }, {
    id: "telegram.send-photo", label: "Bot 发送图片", mode: "action", glyph: "image", style: "data",
    audit: { tier: "side-effect", label: "向 Telegram 发送图片" },
    script: { alias: "telegramSendPhoto", defaultOutput: "messageId" },
    inputs: [
      input,
      pin("chatId", "聊天 ID", "Text"),
      pin("image", "图片", "Image"),
      pin("caption", "说明文案（可选）", "Text"),
      pin("replyTo", "回复消息 ID（可选）", "Number"),
      pin("buttons", "内联按钮（可选）", "JSON"),
    ],
    outputs: [pin("done", "已发送", "Exec"), failed, pin("messageId", "已发消息 ID", "Number"), error],
    defaults: { chatId: "", caption: "", asDocument: false, parseMode: "", buttons: "" },
    fields: [
      sdk.field("chatId", "聊天 ID", "Text", "text", { required: true }),
      sdk.field("caption", "说明文案（最多 1024 字）", "Text", "textarea"),
      sdk.field("asDocument", "以文件发送（保留透明通道）", "Boolean", "select", { options: [[false, "照片"], [true, "原文件"]] }),
      parseModeField,
      sdk.field("buttons", "内联按钮 JSON（可选）", "JSON", "textarea"),
    ],
    async run(ctx) {
      const token = requireBotToken(ctx.pluginConfig)
      const chatId = String(await ctx.input("chatId") ?? "").trim()
      if (!chatId) throw new Error("请提供聊天 ID")
      const caption = String(await ctx.input("caption") ?? "")
      if (Array.from(caption).length > 1024) throw new Error("图片说明文案不能超过 1024 个字符")
      const parseMode = normalizeParseMode(ctx.node.config?.parseMode)
      const replyParameters = normalizeReplyTo(await ctx.input("replyTo"))
      const replyMarkup = normalizeInlineKeyboard(await ctx.input("buttons"))
      const rawImage = await ctx.input("image")
      const { bytes, filename, mimeType } = await readImageForUpload(ctx, rawImage, "photo.png")
      const form = new FormData()
      form.append("chat_id", chatId)
      const document = ctx.node.config?.asDocument === true
      const method = document ? "sendDocument" : "sendPhoto"
      form.append(document ? "document" : "photo", new Blob([bytes], { type: mimeType }), filename)
      if (caption.trim()) form.append("caption", caption)
      if (parseMode) form.append("parse_mode", parseMode)
      if (replyParameters) form.append("reply_parameters", JSON.stringify(replyParameters))
      if (replyMarkup) form.append("reply_markup", JSON.stringify(replyMarkup))
      const message = await callTelegramMultipart(token, method, form, {
        signal: ctx.signal,
        onRetry: ({ attempt, maxAttempts, reason }) => ctx.log?.("Telegram " + method + " 第 " + attempt + "/" + maxAttempts + " 次上传失败（" + reason + "），正在自动重试…", "warn"),
      })
      return sdk.action({ messageId: message.message_id })
    },
  }, {
    id: "telegram.send-media-group", label: "Bot 发送图片组", mode: "action", glyph: "image", style: "data",
    audit: { tier: "side-effect", label: "向 Telegram 发送多图相册" },
    script: { alias: "telegramSendMediaGroup", defaultOutput: "firstMessageId" },
    inputs: [
      input,
      pin("chatId", "聊天 ID", "Text"),
      pin("images", "图片列表（1–10 张）", "Image[]"),
      pin("caption", "首图说明文案（可选）", "Text"),
      pin("replyTo", "回复消息 ID（可选）", "Number"),
    ],
    outputs: [
      pin("done", "已发送", "Exec"),
      failed,
      pin("messageIds", "已发消息 ID 列表", "Number[]"),
      pin("firstMessageId", "首条消息 ID", "Number"),
      error,
    ],
    defaults: { chatId: "", caption: "", parseMode: "" },
    fields: [
      sdk.field("chatId", "聊天 ID", "Text", "text", { required: true }),
      sdk.field("caption", "首图说明文案（最多 1024 字）", "Text", "textarea"),
      parseModeField,
    ],
    async run(ctx) {
      const token = requireBotToken(ctx.pluginConfig)
      const chatId = String(await ctx.input("chatId") ?? "").trim()
      if (!chatId) throw new Error("请提供聊天 ID")
      const rawImages = await ctx.input("images")
      const list = (Array.isArray(rawImages) ? rawImages : [rawImages]).filter(Boolean)
      if (list.length === 0) throw new Error("请至少提供 1 张图片")
      if (list.length > 10) throw new Error("Telegram 单次图片组最多支持 10 张图片")
      const caption = String(await ctx.input("caption") ?? "")
      if (Array.from(caption).length > 1024) throw new Error("图片说明文案不能超过 1024 个字符")
      const parseMode = normalizeParseMode(ctx.node.config?.parseMode)
      const replyParameters = normalizeReplyTo(await ctx.input("replyTo"))

      // 仅 1 张图片时优雅回退到 sendPhoto，避免 Telegram sendMediaGroup 要求至少 2 项而报错
      if (list.length === 1) {
        const { bytes, filename, mimeType } = await readImageForUpload(ctx, list[0], "photo.png")
        const form = new FormData()
        form.append("chat_id", chatId)
        form.append("photo", new Blob([bytes], { type: mimeType }), filename)
        if (caption.trim()) form.append("caption", caption)
        if (parseMode) form.append("parse_mode", parseMode)
        if (replyParameters) form.append("reply_parameters", JSON.stringify(replyParameters))
        const msg = await callTelegramMultipart(token, "sendPhoto", form, {
          signal: ctx.signal,
          onRetry: ({ attempt, maxAttempts, reason }) => ctx.log?.("Telegram sendPhoto 第 " + attempt + "/" + maxAttempts + " 次上传失败（" + reason + "），正在自动重试…", "warn"),
        })
        return sdk.action({ messageIds: [msg.message_id], firstMessageId: msg.message_id })
      }

      const form = new FormData()
      form.append("chat_id", chatId)
      const media = []
      for (let i = 0; i < list.length; i++) {
        const attachKey = "file" + i
        const { bytes, filename, mimeType } = await readImageForUpload(ctx, list[i], "photo-" + i + ".png")
        form.append(attachKey, new Blob([bytes], { type: mimeType }), filename)
        const entry = { type: "photo", media: "attach://" + attachKey }
        if (i === 0 && caption.trim()) {
          entry.caption = caption
          if (parseMode) entry.parse_mode = parseMode
        }
        media.push(entry)
      }
      form.append("media", JSON.stringify(media))
      if (replyParameters) form.append("reply_parameters", JSON.stringify(replyParameters))
      const messages = await callTelegramMultipart(token, "sendMediaGroup", form, {
        signal: ctx.signal,
        onRetry: ({ attempt, maxAttempts, reason }) => ctx.log?.("Telegram sendMediaGroup 第 " + attempt + "/" + maxAttempts + " 次上传失败（" + reason + "），正在自动重试…", "warn"),
      })
      const ids = Array.isArray(messages) ? messages.map((m) => m.message_id).filter(Number.isSafeInteger) : []
      return sdk.action({ messageIds: ids, firstMessageId: ids[0] ?? 0 })
    },
  }, {
    id: "telegram.edit-buttons", label: "Bot 更新或清除按钮", mode: "action", glyph: "comment", style: "data",
    audit: { tier: "side-effect", label: "更新 Telegram 消息内联按钮" },
    script: { alias: "telegramEditButtons" },
    inputs: [
      input,
      pin("chatId", "聊天 ID", "Text"),
      pin("messageId", "消息 ID", "Number"),
      pin("buttons", "新内联按钮（留空则清除）", "JSON"),
    ],
    outputs: [pin("done", "已更新", "Exec"), failed, error],
    defaults: { chatId: "", messageId: 0, buttons: "" },
    fields: [
      sdk.field("chatId", "聊天 ID", "Text", "text", { required: true }),
      sdk.field("messageId", "目标消息 ID", "Number", "number"),
      sdk.field("buttons", "新内联按钮 JSON（留空则移除旧按钮）", "JSON", "textarea"),
    ],
    async run(ctx) {
      const chatId = String(await ctx.input("chatId") ?? "").trim()
      const messageId = Number(await ctx.input("messageId") ?? ctx.node.config?.messageId)
      if (!chatId) throw new Error("请提供聊天 ID")
      if (!Number.isSafeInteger(messageId) || messageId < 1) throw new Error("目标消息 ID 必须为正整数")
      const rawButtons = await ctx.input("buttons")
      const replyMarkup = normalizeInlineKeyboard(rawButtons) ?? { inline_keyboard: [] }
      await call(ctx, "editMessageReplyMarkup", {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: replyMarkup,
      })
      return sdk.action({})
    },
  }]
}
