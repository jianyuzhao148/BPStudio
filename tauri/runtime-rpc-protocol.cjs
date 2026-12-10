"use strict"
const readline = require("node:readline")
const { randomUUID } = require("node:crypto")

function createStdioRpc({
  input = process.stdin,
  output = process.stdout,
  onRequest,
  onClose,
} = {}) {
  const pendingHostCalls = new Map()
  let closed = false

  function writeFrame(frame) {
    if (closed) return
    try {
      output.write(JSON.stringify(frame) + "\n")
    } catch {}
  }

  function emitEvent(event, payload) {
    writeFrame({ kind: "evt", event, payload })
  }

  function callHost(method, params = {}, timeoutMs = 120000) {
    if (closed) return Promise.reject(new Error("宿主 RPC 通道已关闭"))
    const id = randomUUID()
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
          if (pendingHostCalls.delete(id)) reject(new Error("宿主调用超时：" + method))
        }, timeoutMs)
        : null
      timer?.unref?.()
      pendingHostCalls.set(id, {
        resolve(val) { if (timer) clearTimeout(timer); resolve(val) },
        reject(err) { if (timer) clearTimeout(timer); reject(err) },
      })
      writeFrame({ kind: "host-req", id, method, params })
    })
  }

  async function handleLine(line) {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg
    try {
      msg = JSON.parse(trimmed)
    } catch {
      return
    }
    if (!msg || typeof msg !== "object") return

    if (msg.kind === "host-res" && msg.id && pendingHostCalls.has(msg.id)) {
      const entry = pendingHostCalls.get(msg.id)
      pendingHostCalls.delete(msg.id)
      if (msg.ok) entry.resolve(msg.result)
      else entry.reject(new Error(msg.error || "宿主调用失败"))
      return
    }

    if (msg.kind === "req" && msg.id && typeof msg.method === "string") {
      try {
        const result = await onRequest(msg.method, msg.params ?? {})
        writeFrame({ kind: "res", id: msg.id, ok: true, result: result === undefined ? null : result })
      } catch (error) {
        writeFrame({
          kind: "res",
          id: msg.id,
          ok: false,
          error: error?.message ? String(error.message) : String(error),
        })
      }
    }
  }

  const rl = readline.createInterface({ input, crlfDelay: Infinity })
  rl.on("line", (line) => { void handleLine(line) })
  rl.on("close", () => {
    if (closed) return
    closed = true
    for (const entry of pendingHostCalls.values()) {
      entry.reject(new Error("宿主连接已断开"))
    }
    pendingHostCalls.clear()
    void onClose?.()
  })

  function close() {
    if (closed) return
    closed = true
    rl.close()
  }

  return { emitEvent, callHost, close }
}

module.exports = { createStdioRpc }
