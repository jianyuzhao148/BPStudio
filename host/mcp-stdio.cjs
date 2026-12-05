"use strict"
const { spawn } = require("node:child_process")
const { asRecord } = require("../sdk/node.cjs")
const { filterChildEnv } = require("../sdk/exec-safety.cjs")
const { formatToolResult } = require("./mcp.cjs")

function createStdioMcpClient(server, options = {}) {
  let child = null
  let buffer = ""
  let nextId = 1
  const pending = new Map()

  function failAll(error) {
    for (const entry of pending.values()) entry.reject(error)
    pending.clear()
  }

  function handleLine(line) {
    const trimmed = line.trim()
    if (!trimmed) return
    let message
    try { message = JSON.parse(trimmed) } catch { return }
    if (message.id !== undefined && pending.has(message.id)) {
      const entry = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) entry.reject(new Error("MCP 错误 (" + server.name + ")：" + (message.error.message || JSON.stringify(message.error))))
      else entry.resolve(message.result)
    }
  }

  function ensureProcess() {
    if (child) return
    if (!server.command) throw new Error("Stdio MCP 服务「" + server.name + "」缺少启动命令")
    const { env } = filterChildEnv(process.env, options.allowedEnvVars ?? [], server.env ?? {})
    let stderrTail = ""
    child = spawn(server.command, server.args ?? [], {
      cwd: options.cwd || undefined,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    })
    child.stdin.on("error", (error) => {
      failAll(new Error("写入 MCP 服务「" + server.name + "」标准输入失败：" + error.message))
    })
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk) => {
      buffer += chunk
      let newline = buffer.indexOf("\n")
      while (newline >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        handleLine(line)
        newline = buffer.indexOf("\n")
      }
    })
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk) => {
      stderrTail += String(chunk)
      if (stderrTail.length > 8192) stderrTail = stderrTail.slice(-8192)
    })
    child.on("error", (error) => failAll(new Error("无法启动 MCP 服务「" + server.name + "」：" + error.message)))
    child.on("exit", (code) => {
      child = null
      const tail = stderrTail.trim()
      failAll(new Error("MCP 服务「" + server.name + "」已退出 (code " + code + ")" + (tail ? "：" + tail.slice(-300) : "")))
    })
  }

  function rpc(method, params, signal, isNotification = false) {
    ensureProcess()
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("运行已停止"))
    if (isNotification) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }) + "\n")
      return Promise.resolve(null)
    }
    const id = nextId++
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        pending.delete(id)
        reject(signal.reason ?? new Error("运行已停止"))
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      pending.set(id, {
        resolve(value) { signal?.removeEventListener("abort", onAbort); resolve(value) },
        reject(error) { signal?.removeEventListener("abort", onAbort); reject(error) },
      })
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) }) + "\n")
    })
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
      await rpc("notifications/initialized", {}, signal, true)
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
      const proc = child
      child = null
      failAll(new Error("MCP 会话已关闭"))
      if (proc && !proc.killed) {
        try { proc.kill() } catch {}
      }
    },
  }
}

module.exports = { createStdioMcpClient }
