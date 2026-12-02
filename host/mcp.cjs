"use strict"
const { asRecord } = require("../sdk/node.cjs")

function normalizeMcpServer(raw, index = 0) {
  if (!asRecord(raw)) return null
  const name = typeof raw.name === "string" ? raw.name.trim() : ""
  const id = typeof raw.id === "string" && raw.id.trim()
    ? raw.id.trim()
    : (name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "mcp-" + (index + 1))
  const transport = raw.transport === "stdio" ? "stdio" : "http"
  const args = Array.isArray(raw.args)
    ? raw.args.map((item) => String(item))
    : typeof raw.args === "string" && raw.args.trim()
      ? raw.args.trim().split(/\s+/)
      : []
  const headers = asRecord(raw.headers)
    ? Object.fromEntries(Object.entries(raw.headers).map(([k, v]) => [String(k), String(v)]))
    : {}
  const env = asRecord(raw.env)
    ? Object.fromEntries(Object.entries(raw.env).map(([k, v]) => [String(k), String(v)]))
    : {}
  return {
    id,
    name: name || id,
    transport,
    url: typeof raw.url === "string" ? raw.url.trim() : "",
    authToken: typeof raw.authToken === "string" ? raw.authToken.trim() : "",
    headers,
    command: typeof raw.command === "string" ? raw.command.trim() : "",
    args,
    env,
  }
}

function parseJsonRpcResponse(text, expectedId) {
  const trimmed = String(text ?? "").trim()
  if (!trimmed) return null
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed)
    if (Array.isArray(parsed)) return parsed.find((item) => item?.id === expectedId) ?? parsed[0]
    return parsed
  }
  let matched = null
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue
    const body = line.slice(5).trim()
    if (!body || body === "[DONE]") continue
    try {
      const msg = JSON.parse(body)
      if (msg?.id === expectedId) return msg
      if (msg?.result !== undefined || msg?.error !== undefined) matched = msg
    } catch {}
  }
  return matched
}

function formatToolResult(result) {
  if (result === null || result === undefined) return ""
  if (typeof result === "string") return result
  if (Array.isArray(result?.content)) {
    const parts = result.content.map((item) => {
      if (typeof item === "string") return item
      if (item?.type === "text" && typeof item.text === "string") return item.text
      if (item?.type === "resource" && item.resource?.text) return item.resource.text
      return JSON.stringify(item)
    })
    return parts.join("\n")
  }
  return JSON.stringify(result)
}

function createHttpMcpClient(server, fetchImpl = globalThis.fetch) {
  let nextId = 1
  let sessionId = null

  async function rpc(method, params, signal, isNotification = false) {
    if (!server.url) throw new Error("MCP 服务「" + server.name + "」缺少 HTTP URL")
    if (typeof fetchImpl !== "function") throw new Error("当前运行环境不支持 HTTP MCP 调用")
    const id = isNotification ? undefined : nextId++
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(server.headers ?? {}),
      ...(server.authToken ? { Authorization: "Bearer " + server.authToken } : {}),
      ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
    }
    const payload = isNotification
      ? { jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }
      : { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) }
    const response = await fetchImpl(server.url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal,
    })
    const nextSession = response.headers?.get?.("mcp-session-id") || response.headers?.get?.("Mcp-Session-Id")
    if (nextSession) sessionId = nextSession
    if (isNotification) return null
    if (!response.ok) {
      const detail = await response.text().catch(() => "")
      throw new Error("MCP 服务「" + server.name + "」请求失败 (" + response.status + ")：" + (detail.slice(0, 160) || response.statusText))
    }
    const text = await response.text()
    const message = parseJsonRpcResponse(text, id)
    if (!message) throw new Error("MCP 服务「" + server.name + "」返回了空响应")
    if (message.error) throw new Error("MCP 错误 (" + server.name + ")：" + (message.error.message || JSON.stringify(message.error)))
    return message.result
  }

  return {
    id: server.id,
    name: server.name,
    async connect(signal) {
      await rpc("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "BP Studio", version: "0.1.0" },
      }, signal)
      await rpc("notifications/initialized", {}, signal, true).catch(() => {})
    },
    async listTools(signal) {
      const result = await rpc("tools/list", {}, signal)
      return (result?.tools ?? []).map((tool) => ({
        name: tool.name,
        description: tool.description ?? "",
        inputSchema: asRecord(tool.inputSchema) ? tool.inputSchema : { type: "object", properties: {} },
      }))
    },
    async callTool(name, args, signal) {
      const result = await rpc("tools/call", { name, arguments: asRecord(args) ? args : {} }, signal)
      return formatToolResult(result)
    },
    async close() {
      sessionId = null
    },
  }
}

module.exports = { normalizeMcpServer, parseJsonRpcResponse, formatToolResult, createHttpMcpClient }
