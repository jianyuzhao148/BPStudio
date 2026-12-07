"use strict"
const http = require("node:http")
const { randomBytes } = require("node:crypto")
const {
  ASK_USER_TOOL_NAME,
  ASK_USER_TOOL_DESCRIPTION,
  ASK_USER_TOOL_SCHEMA,
} = require("../sdk/agent-question.cjs")

const MAX_BODY_BYTES = 256 * 1024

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

async function createAskUserMcpServer({ onAskUser, onPauseStart, onPauseEnd, signal } = {}) {
  if (typeof onAskUser !== "function") {
    throw new Error("createAskUserMcpServer 需要提供 onAskUser 回调")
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
          serverInfo: { name: "bp-studio-ask-user", version: "1.0.0" },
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
              name: ASK_USER_TOOL_NAME,
              description: ASK_USER_TOOL_DESCRIPTION,
              inputSchema: ASK_USER_TOOL_SCHEMA,
              annotations: {
                readOnlyHint: true,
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
      if (toolName !== ASK_USER_TOOL_NAME) {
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
        const reply = await onAskUser(params?.arguments ?? {})
        const text = String(reply?.answer ?? "").trim() || "用户已确认继续。"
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
            content: [{ type: "text", text: "向用户提问已中断：" + (error?.message || String(error)) }],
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
      id: "ask_user",
      name: "BP Studio 用户交互",
      transport: "http",
      url,
      authToken,
      defaultToolsApprovalMode: "approve",
    },
    close,
  }
}

module.exports = { createAskUserMcpServer }
