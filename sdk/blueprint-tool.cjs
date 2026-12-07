"use strict"
const { asRecord } = require("./node.cjs")

const LIST_BLUEPRINTS_TOOL_NAME = "list_blueprints"
const RUN_BLUEPRINT_TOOL_NAME = "run_blueprint"

const BLUEPRINT_TOOL_MODES = new Set(["off", "subgraphs", "workspace"])

const LIST_BLUEPRINTS_TOOL_DESCRIPTION = "列出当前蓝图内可调用的子蓝图（subgraph）以及指定工作区目录中可调用的外部蓝图文件（*.bp.js），返回每个蓝图的名称、说明、输入引脚（inputs）与输出引脚（outputs）。在调用 run_blueprint 前应先调用此工具确认准确的目标 ID/路径和入参格式。"

const LIST_BLUEPRINTS_TOOL_SCHEMA = {
  type: "object",
  properties: {
    dir: {
      type: "string",
      description: "可选：相对工作目录的子目录（留空则使用默认允许目录，例如 '.' 或 'workflows'）",
    },
    recursive: {
      type: "boolean",
      description: "可选：是否递归扫描子目录，默认 true",
    },
  },
}

const RUN_BLUEPRINT_TOOL_DESCRIPTION = "调用一个当前蓝图内的子蓝图（targetType='subgraph'）或工作区内的外部蓝图文件（targetType='blueprint'），按其声明的 inputs 传参并等待执行完成，返回结构化 outputs 与执行摘要。"

const RUN_BLUEPRINT_TOOL_SCHEMA = {
  type: "object",
  properties: {
    targetType: {
      type: "string",
      enum: ["subgraph", "blueprint"],
      description: "调用目标类型：'subgraph' 表示当前蓝图内的子蓝图；'blueprint' 表示工作区中的外部 .bp.js 蓝图文件（省略时根据 path/subgraphId 自动推断）",
    },
    subgraphId: {
      type: "string",
      description: "子蓝图 ID（targetType='subgraph' 时必填；当 targetType='blueprint' 且需直接调用外部蓝图内某个具名子蓝图时可选填写）",
    },
    path: {
      type: "string",
      description: "外部蓝图相对路径（例如 'workflows/publish.bp.js'，targetType='blueprint' 时必填）",
    },
    inputs: {
      type: "object",
      description: "传给目标蓝图或子蓝图的输入参数对象（键名须匹配 list_blueprints 返回的 inputs.id；Image/File 引脚可直接传文件路径字符串）",
    },
  },
}

const BLUEPRINT_TOOLS_SYSTEM_HINT = [
  "你可以使用蓝图调度工具（list_blueprints、run_blueprint）按需发现并调用可复用的子蓝图或工作区蓝图：",
  "1. 先调用 list_blueprints 获取可用的子蓝图 ID、外部 .bp.js 路径及其声明的 inputs / outputs 签名；",
  "2. 再调用 run_blueprint 传入准确的目标和 inputs，等待其完成并依据返回的结构化 outputs 继续推理。",
].join("\n")

function normalizeBlueprintToolMode(raw) {
  if (raw === true) return "workspace"
  const val = String(raw ?? "off").trim().toLowerCase()
  return BLUEPRINT_TOOL_MODES.has(val) ? val : "off"
}

function summarizePins(pins) {
  if (!Array.isArray(pins)) return []
  return pins
    .filter((p) => p && typeof p.id === "string" && p.id)
    .map((p) => ({
      id: p.id,
      label: typeof p.label === "string" && p.label ? p.label : p.id,
      type: typeof p.type === "string" ? p.type : "Any",
    }))
}

function summarizeBlueprintSignature(doc, { relPath = "", riskSummary = null } = {}) {
  const subgraphs = (doc?.subgraphs ?? [])
    .filter((sg) => asRecord(sg) && typeof sg.id === "string" && sg.id)
    .map((sg) => ({
      id: sg.id,
      name: sg.name || sg.id,
      inputs: summarizePins(sg.inputs),
      outputs: summarizePins(sg.outputs),
    }))
  return {
    ...(relPath ? { path: relPath } : {}),
    name: doc?.name || relPath || "未命名蓝图",
    ...(typeof doc?.description === "string" && doc.description.trim() ? { description: doc.description.trim() } : {}),
    inputs: summarizePins(doc?.inputs),
    outputs: summarizePins(doc?.outputs),
    ...(subgraphs.length ? { subgraphs } : {}),
    ...(riskSummary ? { risk: riskSummary } : {}),
  }
}

function coerceSingleValue(type, rawValue) {
  if (rawValue === undefined) return undefined
  if (type === "Any") return rawValue
  if (type === "Image") {
    if (typeof rawValue === "string") return { kind: "image", path: rawValue }
    if (asRecord(rawValue) && typeof rawValue.path === "string") return { kind: "image", path: rawValue.path }
    return rawValue
  }
  if (type === "File") {
    if (typeof rawValue === "string") return { kind: "file", path: rawValue }
    if (asRecord(rawValue) && typeof rawValue.path === "string") return { kind: "file", path: rawValue.path }
    return rawValue
  }
  if (type === "Text") {
    if (typeof rawValue === "string") return rawValue
    if (typeof rawValue === "number" || typeof rawValue === "boolean") return String(rawValue)
    return JSON.stringify(rawValue)
  }
  if (type === "Number") {
    if (typeof rawValue === "number") return rawValue
    if (typeof rawValue === "string" && rawValue.trim() && Number.isFinite(Number(rawValue))) return Number(rawValue)
    return rawValue
  }
  if (type === "Boolean") {
    if (typeof rawValue === "boolean") return rawValue
    if (rawValue === "true") return true
    if (rawValue === "false") return false
    return rawValue
  }
  if (type === "JSON" || type === "Record" || type === "XML") {
    if (typeof rawValue === "string") {
      try { return JSON.parse(rawValue) } catch { return rawValue }
    }
    return rawValue
  }
  return rawValue
}

function coerceBlueprintInputValue(pin, rawValue) {
  if (rawValue === undefined) return undefined
  const type = String(pin?.type || "Any")
  if (type.endsWith("[]") && type.length > 2) {
    const innerType = type.slice(0, -2)
    let list = rawValue
    if (typeof list === "string") {
      try {
        const parsed = JSON.parse(list)
        if (Array.isArray(parsed)) list = parsed
        else list = [list]
      } catch {
        list = [list]
      }
    } else if (!Array.isArray(list)) {
      list = [list]
    }
    return list.map((item) => coerceSingleValue(innerType, item))
  }
  return coerceSingleValue(type, rawValue)
}

function coerceBlueprintInputs(declaredInputs = [], rawInputs = {}) {
  const source = asRecord(rawInputs) ? rawInputs : {}
  const out = {}
  const declaredById = new Map()
  for (const pin of declaredInputs ?? []) {
    if (pin?.id) declaredById.set(pin.id, pin)
  }
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue
    const pin = declaredById.get(key)
    out[key] = pin ? coerceBlueprintInputValue(pin, value) : value
  }
  return out
}

function normalizeRunBlueprintArgs(raw) {
  const obj = asRecord(raw) ? raw : {}
  const pathStr = typeof obj.path === "string" ? obj.path.trim() : ""
  const subgraphId = typeof obj.subgraphId === "string" ? obj.subgraphId.trim() : ""
  let targetType = typeof obj.targetType === "string" ? obj.targetType.trim().toLowerCase() : ""
  if (targetType !== "subgraph" && targetType !== "blueprint") {
    targetType = pathStr ? "blueprint" : "subgraph"
  }
  const inputs = asRecord(obj.inputs) ? obj.inputs : {}
  return {
    targetType,
    path: pathStr,
    subgraphId,
    inputs,
  }
}

module.exports = {
  LIST_BLUEPRINTS_TOOL_NAME,
  RUN_BLUEPRINT_TOOL_NAME,
  BLUEPRINT_TOOL_MODES,
  LIST_BLUEPRINTS_TOOL_DESCRIPTION,
  LIST_BLUEPRINTS_TOOL_SCHEMA,
  RUN_BLUEPRINT_TOOL_DESCRIPTION,
  RUN_BLUEPRINT_TOOL_SCHEMA,
  BLUEPRINT_TOOLS_SYSTEM_HINT,
  normalizeBlueprintToolMode,
  summarizePins,
  summarizeBlueprintSignature,
  coerceBlueprintInputValue,
  coerceBlueprintInputs,
  normalizeRunBlueprintArgs,
}
