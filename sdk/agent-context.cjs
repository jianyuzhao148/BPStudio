"use strict"
const { asRecord } = require("./node.cjs")

const AGENT_MEMORY_MARKER = "agent-memory"
const AGENT_MEMORY_VERSION = 1
const DEFAULT_MAX_TOOL_RESULT_CHARS = 24 * 1024
const DEFAULT_MAX_CONTEXT_CHARS = 120 * 1024

function compactHeadTail(value, maxChars = DEFAULT_MAX_TOOL_RESULT_CHARS) {
  const text = String(value ?? "")
  const cap = Math.max(256, Number(maxChars) || DEFAULT_MAX_TOOL_RESULT_CHARS)
  if (text.length <= cap) return { text, trimmed: false, originalLength: text.length }
  const markerReserve = 120
  const bodyBudget = Math.max(120, cap - markerReserve)
  const headLen = Math.floor(bodyBudget * 0.65)
  const tailLen = Math.max(40, bodyBudget - headLen)
  const omitted = text.length - headLen - tailLen
  const compacted = text.slice(0, headLen)
    + "\n\n… [BP Studio 上下文防护：已省略中间 " + omitted + " 字符（原长 " + text.length + " 字符），保留首尾关键内容] …\n\n"
    + text.slice(text.length - tailLen)
  return { text: compacted, trimmed: true, originalLength: text.length, omitted }
}

function measureMessagesChars(messages) {
  let total = 0
  for (const msg of messages ?? []) {
    if (typeof msg?.text === "string") total += msg.text.length
    if (typeof msg?.content === "string") total += msg.content.length
    if (Array.isArray(msg?.toolCalls)) {
      for (const call of msg.toolCalls) {
        total += String(call.name || "").length + JSON.stringify(call.arguments ?? {}).length
      }
    }
  }
  return total
}

function compactConversationHistory(messages, maxChars = DEFAULT_MAX_CONTEXT_CHARS) {
  const budget = Math.max(2048, Number(maxChars) || DEFAULT_MAX_CONTEXT_CHARS)
  const beforeChars = measureMessagesChars(messages)
  if (beforeChars <= budget) return { compacted: false, beforeChars, afterChars: beforeChars, touched: 0 }
  let touched = 0
  const protectedTail = Math.max(1, messages.length - 2)
  for (let i = 1; i < protectedTail && measureMessagesChars(messages) > budget; i++) {
    const msg = messages[i]
    if (msg.role === "tool" && typeof msg.content === "string" && msg.content.length > 2048) {
      const res = compactHeadTail(msg.content, 2048)
      if (res.trimmed) { msg.content = res.text; touched++ }
    }
  }
  for (let i = 1; i < protectedTail && measureMessagesChars(messages) > budget; i++) {
    const msg = messages[i]
    if (msg.role === "assistant" && typeof msg.text === "string" && msg.text.length > 2048) {
      const res = compactHeadTail(msg.text, 2048)
      if (res.trimmed) { msg.text = res.text; touched++ }
    }
  }
  for (let i = 0; i < protectedTail && measureMessagesChars(messages) > budget; i++) {
    const msg = messages[i]
    if (msg.role === "user" && typeof msg.text === "string") {
      const limit = i === 0 && messages.length <= 2 ? Math.max(1024, Math.floor(budget * 0.75)) : 2048
      if (msg.text.length > limit) {
        const res = compactHeadTail(msg.text, limit)
        if (res.trimmed) { msg.text = res.text; touched++ }
      }
    }
  }
  if (measureMessagesChars(messages) > budget && messages[0] && typeof messages[0].text === "string" && messages[0].text.length > budget * 0.75) {
    const targetLen = Math.max(1024, Math.floor(budget * 0.75))
    const res = compactHeadTail(messages[0].text, targetLen)
    if (res.trimmed) { messages[0].text = res.text; touched++ }
  }
  const afterChars = measureMessagesChars(messages)
  return { compacted: touched > 0, beforeChars, afterChars, touched }
}

function normalizeMemoryMessages(rawMessages) {
  if (!Array.isArray(rawMessages)) return []
  const normalized = []
  for (const item of rawMessages) {
    if (!asRecord(item)) continue
    const role = item.role === "user" || item.role === "assistant"
      ? item.role
      : (item.role === "model" ? "assistant" : null)
    if (!role) continue
    const rawText = typeof item.text === "string"
      ? item.text
      : (typeof item.content === "string" ? item.content : "")
    const text = rawText.trim()
    if (!text) continue
    const prev = normalized[normalized.length - 1]
    if (prev && prev.role === role) {
      prev.text = prev.text + "\n\n" + text
    } else {
      normalized.push({ role, text })
    }
  }
  while (normalized.length && normalized[0].role !== "user") {
    normalized.shift()
  }
  return normalized
}

function isAgentMemoryContext(value) {
  return Boolean(asRecord(value) && value.__bpContext === AGENT_MEMORY_MARKER && Array.isArray(value.messages))
}

function parseAgentContext(raw) {
  if (raw === undefined || raw === null) {
    return { isMemory: false, history: [], staticData: undefined }
  }
  if (isAgentMemoryContext(raw)) {
    const history = normalizeMemoryMessages(raw.messages)
    const staticData = raw.data !== undefined ? structuredClone(raw.data) : undefined
    return { isMemory: true, history, staticData }
  }
  if (asRecord(raw) && Object.keys(raw).length === 0) {
    return { isMemory: false, history: [], staticData: undefined }
  }
  return { isMemory: false, history: [], staticData: structuredClone(raw) }
}

function buildProviderMessages(history, currentUserMessage) {
  const result = []
  for (const item of normalizeMemoryMessages(history)) {
    result.push({ role: item.role, text: item.text })
  }
  const current = {
    role: "user",
    text: String(currentUserMessage?.text ?? ""),
    ...(currentUserMessage?.images?.length ? { images: currentUserMessage.images } : {}),
  }
  const last = result[result.length - 1]
  if (last && last.role === "user") {
    last.text = last.text ? (last.text + "\n\n" + current.text) : current.text
    if (current.images?.length) last.images = current.images
  } else {
    result.push(current)
  }
  return result
}

function compactMemoryMessages(messages, maxChars = DEFAULT_MAX_CONTEXT_CHARS) {
  const budget = Math.max(2048, Number(maxChars) || DEFAULT_MAX_CONTEXT_CHARS)
  const list = messages.map((msg) => ({ role: msg.role, text: String(msg.text ?? "") }))
  let trimmed = 0
  let dropped = 0

  const protectedStart = Math.max(0, list.length - 2)
  for (let i = 0; i < protectedStart && measureMessagesChars(list) > budget; i++) {
    if (list[i].text.length > 2048) {
      const res = compactHeadTail(list[i].text, 2048)
      if (res.trimmed) {
        list[i].text = res.text
        trimmed++
      }
    }
  }

  while (list.length > 2 && measureMessagesChars(list) > budget) {
    if (list.length >= 4 && list[0].role === "user" && list[1].role === "assistant") {
      list.splice(0, 2)
      dropped += 2
    } else {
      list.shift()
      dropped += 1
    }
  }
  while (list.length > 2 && list[0].role !== "user") {
    list.shift()
    dropped += 1
  }

  if (measureMessagesChars(list) > budget) {
    const perMsgBudget = Math.max(512, Math.floor(budget / Math.max(1, list.length)))
    for (const msg of list) {
      if (msg.text.length > perMsgBudget) {
        const res = compactHeadTail(msg.text, perMsgBudget)
        if (res.trimmed) {
          msg.text = res.text
          trimmed++
        }
      }
    }
  }

  return { messages: list, trimmed, dropped }
}

function formatImageAttachmentNote(imagePaths) {
  if (!Array.isArray(imagePaths) || !imagePaths.length) return ""
  const names = imagePaths.map((p) => String(p).split(/[\\/]/).pop() || String(p))
  return "\n\n[附带图片: " + names.join(", ") + "]"
}

function buildUpdatedAgentContext({
  parsedContext,
  userText,
  assistantText,
  imagePaths = [],
  maxContextChars = DEFAULT_MAX_CONTEXT_CHARS,
  meta,
} = {}) {
  const prior = Array.isArray(parsedContext?.history) ? parsedContext.history : []
  const recordedUserText = String(userText ?? "") + formatImageAttachmentNote(imagePaths)
  const combined = normalizeMemoryMessages([
    ...prior,
    { role: "user", text: recordedUserText },
    { role: "assistant", text: String(assistantText ?? "") },
  ])
  const compacted = compactMemoryMessages(combined, maxContextChars)
  const turns = compacted.messages.filter((m) => m.role === "assistant").length
    || Math.ceil(compacted.messages.length / 2)
  const contextMeta = asRecord(meta) ? { ...meta } : {}
  if (compacted.trimmed || compacted.dropped) {
    contextMeta.compacted = true
    if (compacted.dropped) contextMeta.droppedMessages = compacted.dropped
  }
  return {
    __bpContext: AGENT_MEMORY_MARKER,
    version: AGENT_MEMORY_VERSION,
    updatedAt: new Date().toISOString(),
    turns,
    ...(parsedContext?.staticData !== undefined ? { data: structuredClone(parsedContext.staticData) } : {}),
    ...(Object.keys(contextMeta).length ? { meta: contextMeta } : {}),
    messages: compacted.messages,
  }
}

function formatHistoryPrompt(history, maxChars = DEFAULT_MAX_CONTEXT_CHARS) {
  const normalized = normalizeMemoryMessages(history)
  if (!normalized.length) return ""
  const compacted = compactMemoryMessages(normalized, Math.max(2048, Math.floor((Number(maxChars) || DEFAULT_MAX_CONTEXT_CHARS) * 0.75)))
  if (!compacted.messages.length) return ""
  const lines = [
    "[历史对话上下文]",
    "以下是此前已经完成的对话记忆，请结合这些上下文继续完成当前任务：",
    "",
  ]
  for (const msg of compacted.messages) {
    lines.push(msg.role === "user" ? "[用户]" : "[助手]")
    lines.push(msg.text)
    lines.push("")
  }
  return lines.join("\n").trimEnd()
}

module.exports = {
  AGENT_MEMORY_MARKER,
  AGENT_MEMORY_VERSION,
  DEFAULT_MAX_TOOL_RESULT_CHARS,
  DEFAULT_MAX_CONTEXT_CHARS,
  compactHeadTail,
  measureMessagesChars,
  compactConversationHistory,
  normalizeMemoryMessages,
  isAgentMemoryContext,
  parseAgentContext,
  buildProviderMessages,
  compactMemoryMessages,
  buildUpdatedAgentContext,
  formatHistoryPrompt,
}
