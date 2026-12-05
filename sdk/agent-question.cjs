"use strict"

const ASK_USER_TOOL_NAME = "ask_user"

const ASK_USER_TOOL_DESCRIPTION = "当任务需求存在歧义、缺少必要前提或面临关键方案抉择时，暂停执行并向用户提出结构化问题，等待用户选择或输入回复后继续执行。"

const ASK_USER_TOOL_SCHEMA = {
  type: "object",
  properties: {
    question: {
      type: "string",
      description: "向用户提出的具体问题（简明清晰）",
    },
    options: {
      type: "array",
      items: { type: "string" },
      description: "可选：提供给用户点选的推荐选项列表",
    },
    multiSelect: {
      type: "boolean",
      description: "可选：是否允许多选，默认 false",
    },
    allowCustom: {
      type: "boolean",
      description: "可选：是否允许用户输入自定义补充回答，默认 true",
    },
    context: {
      type: "string",
      description: "可选：为什么需要用户确认的简短背景说明",
    },
    questions: {
      type: "array",
      description: "可选：一次提出多个关联问题时使用",
      items: {
        type: "object",
        properties: {
          question: { type: "string" },
          options: { type: "array", items: { type: "string" } },
          multiSelect: { type: "boolean" },
          allowCustom: { type: "boolean" },
          context: { type: "string" },
        },
        required: ["question"],
      },
    },
  },
}

const INTERACTIVE_SYSTEM_HINT = "当任务需求存在歧义、缺少关键上下文或需要用户做方案决策时，请调用 ask_user 工具向用户提问，收到用户答复后再继续完成任务；如果信息已充分，请直接完成不要多余打扰。"

function cleanText(raw, limit = 1200) {
  const text = String(raw ?? "").trim()
  return text.length > limit ? text.slice(0, limit) + "…" : text
}

function normalizeOptions(raw) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const out = []
  for (const item of raw) {
    const label = typeof item === "string"
      ? item.trim()
      : (item && typeof item === "object" ? String(item.label ?? item.text ?? item.value ?? "").trim() : "")
    if (!label || seen.has(label)) continue
    seen.add(label)
    out.push(label.slice(0, 160))
    if (out.length >= 12) break
  }
  return out
}

function normalizeSingleQuestion(entry, index) {
  const obj = entry && typeof entry === "object" ? entry : { question: String(entry ?? "") }
  const question = cleanText(obj.question ?? obj.prompt ?? obj.message ?? obj.title ?? obj.text ?? "", 1200)
  const options = normalizeOptions(obj.options ?? obj.choices)
  const multiSelect = Boolean(obj.multiSelect ?? obj.is_multi_select ?? obj.multiple)
  const allowCustom = obj.allowCustom === false && options.length > 0 ? false : true
  const context = cleanText(obj.context ?? obj.detail ?? obj.reason ?? "", 800)
  return {
    id: typeof obj.id === "string" && obj.id.trim() ? obj.id.trim().slice(0, 40) : ("q" + (index + 1)),
    question: question || "请补充或确认后续执行所需信息。",
    options,
    multiSelect,
    allowCustom,
    ...(context ? { context } : {}),
  }
}

function normalizeAskUserRequest(raw) {
  const source = raw && typeof raw === "object" ? raw : { question: String(raw ?? "") }
  let rawList
  if (Array.isArray(source.questions) && source.questions.length) {
    rawList = source.questions.slice(0, 6)
  } else {
    rawList = [source]
  }
  const questions = rawList.map((entry, idx) => normalizeSingleQuestion(entry, idx))
  return {
    questions,
    context: cleanText(source.context ?? questions[0]?.context ?? "", 800),
  }
}

function formatAnswerEntry(entry) {
  if (typeof entry === "string") return entry.trim()
  if (!entry || typeof entry !== "object") return ""
  const selected = Array.isArray(entry.selected)
    ? entry.selected.map((v) => String(v ?? "").trim()).filter(Boolean)
    : []
  const text = typeof entry.text === "string" ? entry.text.trim() : ""
  if (selected.length && text) return selected.join("、") + "（补充：" + text + "）"
  if (selected.length) return selected.join("、")
  return text
}

function formatQuestionAnswerForAgent(normalized, decision = {}) {
  const action = decision?.action === "reject" ? "reject" : "resume"
  const comment = typeof decision?.comment === "string" ? decision.comment.trim() : ""
  if (action === "reject") {
    return "用户跳过了此提问" + (comment ? "，补充说明：" + comment : "。请勿强行执行未经确认的高风险改动，按现有信息谨慎继续或明确说明限制。")
  }
  const questions = Array.isArray(normalized?.questions) ? normalized.questions : []
  const answers = Array.isArray(decision?.answers) ? decision.answers : []
  const directAnswer = typeof decision?.answer === "string" ? decision.answer.trim() : ""
  if (questions.length <= 1) {
    const first = answers.length ? formatAnswerEntry(answers[0]) : directAnswer
    const merged = [first, comment && comment !== first ? "补充：" + comment : ""].filter(Boolean).join("\n")
    return merged || "用户已确认继续，未提供额外补充说明。"
  }
  const lines = questions.map((q, index) => {
    const match = answers.find((item) => item && typeof item === "object" && item.id === q.id) ?? answers[index]
    const ans = formatAnswerEntry(match) || "(未填写)"
    return (index + 1) + ". " + q.question + "\n答复：" + ans
  })
  if (comment) lines.push("补充说明：" + comment)
  return lines.join("\n\n")
}

module.exports = {
  ASK_USER_TOOL_NAME,
  ASK_USER_TOOL_DESCRIPTION,
  ASK_USER_TOOL_SCHEMA,
  INTERACTIVE_SYSTEM_HINT,
  normalizeAskUserRequest,
  formatQuestionAnswerForAgent,
}
