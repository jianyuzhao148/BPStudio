"use strict"
const path = require("node:path")

const TOKEN_PATTERN = /^\d+:[A-Za-z0-9_-]+$/
const IMAGE_MIME_BY_EXT = Object.freeze({
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
})
const EXT_BY_MIME = Object.freeze({
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/bmp": ".bmp",
})

function requireBotToken(pluginConfig) {
  const token = String(pluginConfig?.botToken ?? "").trim()
  if (!TOKEN_PATTERN.test(token)) {
    throw new Error("请先在扩展设置中填写 BotFather 提供的 Bot Token")
  }
  return token
}

function parseAllowedChatIds(pluginConfig) {
  const raw = pluginConfig?.allowedChatIds
  if (Array.isArray(raw)) {
    return new Set(raw.map((v) => String(v ?? "").trim()).filter(Boolean))
  }
  const text = String(raw ?? "").trim()
  if (!text) return new Set()
  return new Set(text.split(/[\s,;，；]+/).map((v) => v.trim()).filter(Boolean))
}

function isChatAllowed(pluginConfig, chatId) {
  const allowed = parseAllowedChatIds(pluginConfig)
  if (allowed.size === 0) return true
  if (chatId == null || chatId === "") return false
  return allowed.has(String(chatId).trim())
}

function extractLargestPhotoFileId(message) {
  if (!message || typeof message !== "object") return ""
  if (Array.isArray(message.photo) && message.photo.length > 0) {
    let best = message.photo[message.photo.length - 1]
    for (const item of message.photo) {
      if (!item || typeof item.file_id !== "string") continue
      const bestScore = Number(best?.file_size) || ((Number(best?.width) || 0) * (Number(best?.height) || 0))
      const curScore = Number(item.file_size) || ((Number(item.width) || 0) * (Number(item.height) || 0))
      if (curScore >= bestScore) best = item
    }
    return typeof best?.file_id === "string" ? best.file_id : ""
  }
  if (message.document && typeof message.document.file_id === "string"
      && /^image\//i.test(String(message.document.mime_type || ""))) {
    return message.document.file_id
  }
  return ""
}

function normalizeButton(item) {
  if (Array.isArray(item) && item.length >= 2 && typeof item[0] === "string") {
    const text = item[0].trim()
    const target = String(item[1] ?? "").trim()
    if (!text || !target) throw new Error("内联按钮文本与回调值均不能为空")
    if (/^https?:\/\//i.test(target)) return { text, url: target }
    if (Buffer.byteLength(target, "utf8") > 64) {
      throw new Error("内联按钮 callback_data 超过 Telegram 64 字节上限：" + target)
    }
    return { text, callback_data: target }
  }
  if (item && typeof item === "object" && !Array.isArray(item)) {
    const text = String(item.text ?? item.label ?? "").trim()
    if (!text) throw new Error("内联按钮缺少 text 字段")
    if (typeof item.url === "string" && item.url.trim()) {
      const url = item.url.trim()
      if (!/^https?:\/\//i.test(url)) throw new Error("内联按钮 url 必须以 http:// 或 https:// 开头")
      return { text, url }
    }
    const callbackData = String(item.callback_data ?? item.callbackData ?? item.data ?? "").trim()
    if (!callbackData) throw new Error("内联按钮「" + text + "」缺少 callback_data 或 url")
    if (Buffer.byteLength(callbackData, "utf8") > 64) {
      throw new Error("内联按钮「" + text + "」的 callback_data 超过 Telegram 64 字节上限")
    }
    return { text, callback_data: callbackData }
  }
  throw new Error("内联按钮格式无效，应为 { text, callback_data } 或 [文本, 回调值]")
}

function normalizeInlineKeyboard(raw) {
  if (raw === undefined || raw === null || raw === "") return undefined
  let parsed = raw
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    try { parsed = JSON.parse(trimmed) } catch {
      throw new Error("内联按钮 JSON 格式无效，请检查语法")
    }
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray(parsed.inline_keyboard)) {
    parsed = parsed.inline_keyboard
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return undefined

  const isRowArray = Array.isArray(parsed[0]) && !(typeof parsed[0][0] === "string" && parsed[0].length === 2)
  const rawRows = isRowArray ? parsed : [parsed]
  const rows = []
  for (const row of rawRows) {
    if (!Array.isArray(row) || row.length === 0) continue
    rows.push(row.map(normalizeButton))
  }
  return rows.length ? { inline_keyboard: rows } : undefined
}

function sanitizeTelegramError(method, status, description) {
  if (status === 409) return new Error("Telegram 收信冲突，请检查是否已启用 webhook 或其他轮询实例")
  if (status === 401) return new Error("Telegram 拒绝了 Bot Token，请检查扩展设置")
  const detail = description ? "：" + String(description).slice(0, 180) : ""
  return new Error("Telegram " + method + " 请求失败" + (status ? "（HTTP " + status + "）" : "") + detail)
}

function resolveImagePath(raw) {
  if (typeof raw === "string") return raw.trim()
  if (raw && typeof raw === "object" && typeof raw.path === "string") return raw.path.trim()
  return ""
}

async function readImageForUpload(ctx, rawImage, fallbackName = "image.png") {
  const filePath = resolveImagePath(rawImage)
  if (!filePath) throw new Error("请提供有效的图片输入（Image 引脚或工作区路径）")
  const bytes = await ctx.services.readBinary(filePath)
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new Error("图片内容为空：" + filePath)
  }
  const baseName = path.basename(filePath) || fallbackName
  const ext = path.extname(baseName).toLowerCase()
  const mimeType = IMAGE_MIME_BY_EXT[ext] || "application/octet-stream"
  return { bytes, filename: baseName, mimeType }
}

function makeTimeoutSignal(timeoutMs, signal) {
  const timer = AbortSignal.timeout(Math.max(1000, timeoutMs))
  return signal ? AbortSignal.any([signal, timer]) : timer
}

function describeNetworkError(err) {
  const base = String(err?.message || "请检查网络")
  const cause = err?.cause
  const extra = cause?.code || cause?.message || ""
  if (extra && !base.includes(String(extra))) {
    return base + " (" + String(extra) + ")"
  }
  return base
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error("Aborted"))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, Math.max(0, ms))
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason || new Error("Aborted"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function buildFreshFormData(formOrFactory) {
  if (typeof formOrFactory === "function") return formOrFactory()
  if (!(formOrFactory instanceof FormData)) return formOrFactory
  const fresh = new FormData()
  for (const [key, value] of formOrFactory.entries()) {
    if (value && typeof value === "object" && typeof value.arrayBuffer === "function") {
      if (typeof value.name === "string") fresh.append(key, value, value.name)
      else fresh.append(key, value)
    } else {
      fresh.append(key, value)
    }
  }
  return fresh
}

async function callTelegramMultipart(
  token,
  method,
  formData,
  { timeoutMs = 60000, signal, fetchImpl = globalThis.fetch, maxAttempts = 3, retryDelayMs = 1500, onRetry } = {},
) {
  signal?.throwIfAborted()
  if (typeof fetchImpl !== "function") throw new Error("当前运行环境不支持文件上传请求")
  const attempts = Math.max(1, Number(maxAttempts) || 1)
  let lastError = null

  for (let attempt = 1; attempt <= attempts; attempt++) {
    signal?.throwIfAborted()
    let response
    try {
      const body = attempt === 1 && typeof formData !== "function" ? formData : buildFreshFormData(formData)
      response = await fetchImpl("https://api.telegram.org/bot" + token + "/" + method, {
        method: "POST",
        body,
        redirect: "error",
        signal: makeTimeoutSignal(timeoutMs, signal),
      })
    } catch (err) {
      signal?.throwIfAborted()
      lastError = new Error("Telegram " + method + " 网络请求失败：" + describeNetworkError(err))
      if (attempt < attempts) {
        onRetry?.({ attempt, maxAttempts: attempts, reason: describeNetworkError(err) })
        await sleepAbortable(retryDelayMs * attempt, signal)
        continue
      }
      throw lastError
    }
    let data = null
    try { data = await response.json() } catch {}
    if (response.ok && data?.ok === true) {
      return data.result
    }
    const status = response.status
    const retryableHttp = status === 429 || (status >= 500 && status <= 599)
    lastError = sanitizeTelegramError(method, status, data?.description)
    if (retryableHttp && attempt < attempts) {
      const retryAfterSec = Number(data?.parameters?.retry_after)
      const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? Math.min(10000, retryAfterSec * 1000)
        : retryDelayMs * attempt
      onRetry?.({ attempt, maxAttempts: attempts, reason: "HTTP " + status })
      await sleepAbortable(waitMs, signal)
      continue
    }
    throw lastError
  }
  throw lastError || new Error("Telegram " + method + " 请求失败")
}

async function fetchWithRetry(url, init, { timeoutMs = 45000, signal, fetchImpl = globalThis.fetch, maxAttempts = 3, retryDelayMs = 1200 } = {}) {
  const attempts = Math.max(1, Number(maxAttempts) || 1)
  let lastErr = null
  for (let attempt = 1; attempt <= attempts; attempt++) {
    signal?.throwIfAborted()
    try {
      const resp = await fetchImpl(url, {
        ...init,
        signal: makeTimeoutSignal(timeoutMs, signal),
      })
      if (resp.status >= 500 && resp.status <= 599 && attempt < attempts) {
        await sleepAbortable(retryDelayMs * attempt, signal)
        continue
      }
      return resp
    } catch (err) {
      signal?.throwIfAborted()
      lastErr = err
      if (attempt < attempts) {
        await sleepAbortable(retryDelayMs * attempt, signal)
        continue
      }
      throw lastErr
    }
  }
  throw lastErr || new Error("网络请求失败")
}

async function downloadTelegramPhoto(token, fileId, ctx, { timeoutMs = 45000, fetchImpl = globalThis.fetch, maxAttempts = 3, retryDelayMs = 1200 } = {}) {
  if (!fileId || !ctx?.services?.saveArtifact) return null
  if (typeof fetchImpl !== "function") return null
  const signal = ctx.signal
  signal?.throwIfAborted()
  const metaResp = await fetchWithRetry("https://api.telegram.org/bot" + token + "/getFile", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ file_id: fileId }),
    redirect: "error",
  }, { timeoutMs, signal, fetchImpl, maxAttempts, retryDelayMs })
  const meta = await metaResp.json().catch(() => null)
  if (!metaResp.ok || meta?.ok !== true || typeof meta?.result?.file_path !== "string") {
    throw sanitizeTelegramError("getFile", metaResp.status, meta?.description)
  }
  const remotePath = meta.result.file_path.replace(/^\/+/, "")
  if (!remotePath || remotePath.includes("..") || /^[A-Za-z]+:/.test(remotePath)) {
    throw new Error("Telegram 返回了无效的媒体文件路径")
  }
  const fileResp = await fetchWithRetry("https://api.telegram.org/file/bot" + token + "/" + remotePath, {
    method: "GET",
    redirect: "error",
  }, { timeoutMs, signal, fetchImpl, maxAttempts, retryDelayMs })
  if (!fileResp.ok) {
    throw sanitizeTelegramError("downloadFile", fileResp.status)
  }
  const bytes = new Uint8Array(await fileResp.arrayBuffer())
  if (!bytes.byteLength) throw new Error("Telegram 下载的图片内容为空")
  const rawName = path.basename(remotePath) || "telegram-photo"
  const rawExt = path.extname(rawName).toLowerCase()
  const mime = String(fileResp.headers?.get?.("content-type") || "").split(";")[0].trim().toLowerCase()
  const ext = IMAGE_MIME_BY_EXT[rawExt] ? rawExt : (EXT_BY_MIME[mime] || ".jpg")
  const filename = rawExt ? rawName : (rawName + ext)
  const savedPath = await ctx.services.saveArtifact("tg-" + filename, bytes, signal)
  return { kind: "image", path: savedPath }
}

module.exports = {
  TOKEN_PATTERN,
  requireBotToken,
  parseAllowedChatIds,
  isChatAllowed,
  extractLargestPhotoFileId,
  normalizeInlineKeyboard,
  sanitizeTelegramError,
  resolveImagePath,
  readImageForUpload,
  callTelegramMultipart,
  downloadTelegramPhoto,
}
