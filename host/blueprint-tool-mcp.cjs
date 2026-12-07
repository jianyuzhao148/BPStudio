"use strict"
const http = require("node:http")
const { randomBytes } = require("node:crypto")
const {
  LIST_BLUEPRINTS_TOOL_NAME,
  RUN_BLUEPRINT_TOOL_NAME,
  LIST_BLUEPRINTS_TOOL_DESCRIPTION,
  LIST_BLUEPRINTS_TOOL_SCHEMA,
  RUN_BLUEPRINT_TOOL_DESCRIPTION,
  RUN_BLUEPRINT_TOOL_SCHEMA,
} = require("../sdk/blueprint-tool.cjs")

const MAX_BODY_BYTES = 512 * 1024

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let bytes = 0
    req.on("data", (chunk) => {
      bytes += chunk.length
      if (bytes > MAX_BODY_BYTES) {
        const err = new Error("Payload Too Large")
        err.statusCode = 413
        reject(err)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim()
        resolve(text ? JSON.parse(text) : {})
      } catch {
        const err = new Error("Invalid JSON")
        err.statusCode = 400
        reject(err)
      }
    })
    req.on("error", reject)
  })
}

function sendJson(res, status, payload) {
  if (res.writableEnded || res.destroyed) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  })
  res.end(body)
}

async function createBlueprintToolMcpServer({
  onListBlueprints,
  onRunBlueprint,
  onPauseStart,
  onPauseEnd,
  signal,
} = {}) {
  if (typeof onListBlueprints !== "function" || typeof onRunBlueprint !== "function") {
    throw new Error("createBlueprintToolMcpServer 需要提供 onListBlueprints 与 onRunBlueprint 回调")
  }
  const authToken = randomBytes(24).toString("hex")
  const expectedAuth = "Bearer " + authToken
  let closed = false

  const server = http.createServer(async (req, res) => {
    if (req.url !== "/mcp") {
      sendJson(res, 404, { error: "Not Found" })
      return
    }
    if (req.headers.authorization !== expectedAuth) {
      sendJson(res, 401, { error: "Unauthorized" })
      return
    }
    if (req.method === "DELETE") {
      res.writeHead(204)
      res.end()
      return
    }
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "Method Not Allowed" })
      return
    }
    let body
    try {
      body = await readJsonBody(req)
    } catch (error) {
      sendJson(res, error.statusCode || 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: error.message || "Parse error" },
      })
      return
    }

    const id = body?.id
    const method = String(body?.method || "")
    const params = body?.params ?? {}

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      res.writeHead(202)
      res.end()
      return
    }
    if (method === "initialize") {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "bp-studio-blueprint-tools", version: "1.0.0" },
        },
      })
      return
    }
    if (method === "ping") {
      sendJson(res, 200, { jsonrpc: "2.0", id, result: {} })
      return
    }
    if (method === "tools/list") {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          tools: [
            {
              name: LIST_BLUEPRINTS_TOOL_NAME,
              description: LIST_BLUEPRINTS_TOOL_DESCRIPTION,
              inputSchema: LIST_BLUEPRINTS_TOOL_SCHEMA,
              annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
              },
            },
            {
              name: RUN_BLUEPRINT_TOOL_NAME,
              description: RUN_BLUEPRINT_TOOL_DESCRIPTION,
              inputSchema: RUN_BLUEPRINT_TOOL_SCHEMA,
              annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: false,
                openWorldHint: false,
              },
            },
          ],
        },
      })
      return
    }
    if (method === "tools/call") {
      const toolName = String(params?.name || "")
      if (toolName !== LIST_BLUEPRINTS_TOOL_NAME && toolName !== RUN_BLUEPRINT_TOOL_NAME) {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: "未知工具：" + toolName }],
          },
        })
        return
      }
      onPauseStart?.()
      try {
        signal?.throwIfAborted?.()
        const rawResult = toolName === LIST_BLUEPRINTS_TOOL_NAME
          ? await onListBlueprints(params?.arguments ?? {})
          : await onRunBlueprint(params?.arguments ?? {})
        const text = typeof rawResult === "string" ? rawResult : JSON.stringify(rawResult, null, 2)
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text }],
          },
        })
      } catch (error) {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: "蓝图工具调用失败：" + (error?.message || String(error)) }],
          },
        })
      } finally {
        onPauseEnd?.()
      }
      return
    }

    sendJson(res, 200, {
      jsonrpc: "2.0",
      id: id ?? null,
      error: { code: -32601, message: "Method not found: " + method },
    })
  })

  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })
  const addr = server.address()
  const port = typeof addr === "object" && addr ? addr.port : 0
  const url = "http://127.0.0.1:" + port + "/mcp"

  const close = () => new Promise((resolve) => {
    if (closed) { resolve(); return }
    closed = true
    signal?.removeEventListener?.("abort", onAbort)
    try { server.closeAllConnections?.() } catch {}
    server.close(() => resolve())
  })
  const onAbort = () => { void close() }
  signal?.addEventListener?.("abort", onAbort, { once: true })

  return {
    url,
    authToken,
    server: {
      id: "bp_blueprint_tools",
      name: "BP Studio 蓝图调度",
      transport: "http",
      url,
      authToken,
      defaultToolsApprovalMode: "approve",
    },
    close,
  }
}

module.exports = { createBlueprintToolMcpServer }
