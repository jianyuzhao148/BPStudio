"use strict"
const { asRecord } = require("./node.cjs")

function stripFence(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/^\uFEFF/, "")
    .replace(/^```(?:json)?\s*\r?\n?/i, "")
    .replace(/\r?\n?\s*```$/, "")
    .trim()
}

function findBalancedJsonSlice(text) {
  const openers = { "{": "}", "[": "]" }
  for (let start = 0; start < text.length; start++) {
    const ch = text[start]
    if (ch !== "{" && ch !== "[") continue
    const stack = [openers[ch]]
    let inString = false
    let escaped = false
    for (let i = start + 1; i < text.length; i++) {
      const c = text[i]
      if (inString) {
        if (escaped) escaped = false
        else if (c === "\\") escaped = true
        else if (c === '"') inString = false
        continue
      }
      if (c === '"') { inString = true; continue }
      if (c === "{" || c === "[") stack.push(openers[c])
      else if (c === "}" || c === "]") {
        if (stack[stack.length - 1] !== c) break
        stack.pop()
        if (stack.length === 0) {
          const slice = text.slice(start, i + 1)
          try {
            return { ok: true, value: JSON.parse(slice), rawJson: slice }
          } catch {
            break
          }
        }
      }
    }
  }
  return null
}

function extractJsonValue(rawText) {
  const source = String(rawText ?? "").trim().replace(/^\uFEFF/, "")
  if (!source) return { ok: false, error: "输出为空，无法解析为 JSON" }

  const stripped = stripFence(source)
  try {
    return { ok: true, value: JSON.parse(stripped), rawJson: stripped }
  } catch {}

  const fencedMatches = [...source.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)]
  for (const match of fencedMatches) {
    const candidate = match[1]?.trim()
    if (!candidate) continue
    try {
      return { ok: true, value: JSON.parse(candidate), rawJson: candidate }
    } catch {}
  }

  const balanced = findBalancedJsonSlice(source)
  if (balanced) return balanced

  try {
    JSON.parse(stripped)
  } catch (error) {
    return { ok: false, error: "输出不是合法 JSON：" + error.message }
  }
  return { ok: false, error: "输出不是合法 JSON" }
}

function parseSchemaText(raw) {
  if (asRecord(raw)) return { ok: true, schema: raw }
  const cleaned = stripFence(raw)
  if (!cleaned) return { ok: false, error: "请填写有效的 JSON Schema 对象" }
  let parsed
  try {
    parsed = JSON.parse(cleaned)
  } catch (error) {
    return { ok: false, error: "JSON Schema 语法无效：" + error.message }
  }
  if (!asRecord(parsed)) {
    return { ok: false, error: "JSON Schema 顶层必须是 JSON 对象" }
  }
  return { ok: true, schema: parsed }
}

function matchesSchemaType(value, expected) {
  if (expected === "null") return value === null
  if (expected === "boolean") return typeof value === "boolean"
  if (expected === "string") return typeof value === "string"
  if (expected === "number") return typeof value === "number" && Number.isFinite(value)
  if (expected === "integer") return typeof value === "number" && Number.isInteger(value)
  if (expected === "array") return Array.isArray(value)
  if (expected === "object") return asRecord(value)
  return true
}

function actualTypeName(value) {
  if (value === null) return "null"
  if (Array.isArray(value)) return "array"
  return typeof value
}

function deepEqual(a, b) {
  if (a === b) return true
  if (typeof a !== typeof b || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((item, idx) => deepEqual(item, b[idx]))
  }
  if (asRecord(a) && asRecord(b)) {
    const keysA = Object.keys(a)
    const keysB = Object.keys(b)
    if (keysA.length !== keysB.length) return false
    return keysA.every((key) => Object.prototype.hasOwnProperty.call(b, key) && deepEqual(a[key], b[key]))
  }
  return false
}

function validateJsonSchema(value, schema, path = "$", errors = []) {
  if (!asRecord(schema)) return { ok: errors.length === 0, errors }

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type]
    if (!allowed.some((t) => matchesSchemaType(value, t))) {
      errors.push(path + " 期望类型 " + allowed.join(" | ") + "，实际为 " + actualTypeName(value))
      return { ok: false, errors }
    }
  }

  if (Object.prototype.hasOwnProperty.call(schema, "const") && !deepEqual(value, schema.const)) {
    errors.push(path + " 必须等于常量 " + JSON.stringify(schema.const))
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((item) => deepEqual(value, item))) {
    errors.push(path + " 必须是允许值之一：" + schema.enum.map((v) => JSON.stringify(v)).join(", "))
  }

  if (typeof value === "string") {
    if (Number.isFinite(schema.minLength) && value.length < schema.minLength) {
      errors.push(path + " 长度不能小于 " + schema.minLength)
    }
    if (Number.isFinite(schema.maxLength) && value.length > schema.maxLength) {
      errors.push(path + " 长度不能大于 " + schema.maxLength)
    }
    if (typeof schema.pattern === "string" && schema.pattern) {
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          errors.push(path + " 不符合正则约束：" + schema.pattern)
        }
      } catch {}
    }
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    if (Number.isFinite(schema.minimum) && value < schema.minimum) {
      errors.push(path + " 不能小于 " + schema.minimum)
    }
    if (Number.isFinite(schema.maximum) && value > schema.maximum) {
      errors.push(path + " 不能大于 " + schema.maximum)
    }
  }

  if (Array.isArray(value)) {
    if (Number.isFinite(schema.minItems) && value.length < schema.minItems) {
      errors.push(path + " 元素数不能少于 " + schema.minItems)
    }
    if (Number.isFinite(schema.maxItems) && value.length > schema.maxItems) {
      errors.push(path + " 元素数不能超过 " + schema.maxItems)
    }
    if (asRecord(schema.items)) {
      for (let i = 0; i < value.length; i++) {
        validateJsonSchema(value[i], schema.items, path + "[" + i + "]", errors)
      }
    }
  }

  if (asRecord(value)) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(value, reqKey) || value[reqKey] === undefined) {
          errors.push(path + " 缺少必填字段：" + reqKey)
        }
      }
    }
    const props = asRecord(schema.properties) ? schema.properties : {}
    for (const [key, propSchema] of Object.entries(props)) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        validateJsonSchema(value[key], propSchema, path + "." + key, errors)
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(props, key)) {
          errors.push(path + " 包含未允许的额外字段：" + key)
        }
      }
    } else if (asRecord(schema.additionalProperties)) {
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(props, key)) {
          validateJsonSchema(value[key], schema.additionalProperties, path + "." + key, errors)
        }
      }
    }
  }

  if (Array.isArray(schema.anyOf) && schema.anyOf.length) {
    const matched = schema.anyOf.some((sub) => validateJsonSchema(value, sub, path, []).ok)
    if (!matched) errors.push(path + " 未满足 anyOf 中的任意约束")
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length) {
    const count = schema.oneOf.filter((sub) => validateJsonSchema(value, sub, path, []).ok).length
    if (count !== 1) errors.push(path + " 必须恰好满足 oneOf 中的 1 个约束（实际满足 " + count + " 个）")
  }

  return { ok: errors.length === 0, errors }
}

function verifyStructuredOutput(rawText, outputFormat = "text", schemaInput = null) {
  if (outputFormat !== "json" && outputFormat !== "json-schema") {
    const passive = extractJsonValue(rawText)
    return { ok: true, value: passive.ok ? passive.value : null, errors: [] }
  }
  const extracted = extractJsonValue(rawText)
  if (!extracted.ok) {
    return { ok: false, value: null, errors: [extracted.error] }
  }
  if (outputFormat === "json") {
    return { ok: true, value: extracted.value, rawJson: extracted.rawJson, errors: [] }
  }
  const parsedSchema = parseSchemaText(schemaInput)
  if (!parsedSchema.ok) {
    return { ok: false, value: null, errors: [parsedSchema.error] }
  }
  const checked = validateJsonSchema(extracted.value, parsedSchema.schema)
  return {
    ok: checked.ok,
    value: checked.ok ? extracted.value : null,
    rawJson: extracted.rawJson,
    errors: checked.errors,
  }
}

module.exports = {
  stripFence,
  extractJsonValue,
  parseSchemaText,
  validateJsonSchema,
  verifyStructuredOutput,
}
