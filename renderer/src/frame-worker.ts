import { pluginFrame, type PluginFrameHandle } from "./plugin-frame"
import type { BlueprintBridge } from "./types"

interface WorkerPayload {
  op?: string
  id?: string
  source?: string
  data?: unknown
}

async function start(bridge: BlueprintBridge | undefined): Promise<void> {
  if (!bridge?.onTask || !bridge?.finishTask) return
  const finishTask = bridge.finishTask
  const decodeBinary = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(decodeBinary)
    if (v && typeof v === "object") {
      const rec = v as Record<string, unknown>
      const keys = Object.keys(rec)
      if (keys.length === 1 && typeof rec.__bpBytes === "string") {
        const bin = atob(rec.__bpBytes)
        const out = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
        return out
      }
      const out: Record<string, unknown> = {}
      for (const k of keys) out[k] = decodeBinary(rec[k])
      return out
    }
    return v
  }
  const encodeBinary = (v: unknown): unknown => {
    if (v instanceof ArrayBuffer) v = new Uint8Array(v)
    if (ArrayBuffer.isView(v) && !(v instanceof DataView)) {
      const u8 = new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
      let bin = ""
      for (let i = 0; i < u8.length; i += 0x8000) {
        bin += String.fromCharCode.apply(null, Array.from(u8.subarray(i, i + 0x8000)))
      }
      return { __bpBytes: btoa(bin) }
    }
    if (Array.isArray(v)) return v.map(encodeBinary)
    if (v && typeof v === "object" && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)) {
      const out: Record<string, unknown> = {}
      for (const [k, val] of Object.entries(v)) out[k] = encodeBinary(val)
      return out
    }
    return v
  }
  const workers = new Map<string, PluginFrameHandle>()
  let queue: Promise<void> = Promise.resolve()
  async function execute({ op, id = "", source = "", data }: WorkerPayload): Promise<unknown> {
    if (op === "reset") {
      for (const worker of workers.values()) worker.dispose()
      workers.clear()
      return true
    }
    if (op === "install") {
      workers.get(id)?.dispose()
      const frame = pluginFrame(source)
      workers.set(id, frame)
      document.body.append(frame.root)
      await frame.ready
      return true
    }
    const worker = workers.get(id)
    if (!worker) throw new Error("插件计算模块不可用")
    return encodeBinary(await worker.run(decodeBinary(data)))
  }
  await bridge.onTask(({ requestId, payload }) => {
    const task = payload as WorkerPayload
    if (task?.op === "reset") {
      void execute(task)
        .then((result) => finishTask(requestId, { ok: true, result }))
        .catch((error) => finishTask(requestId, { ok: false, error: error?.message || String(error) }))
      return
    }
    queue = queue.then(async () => {
      try {
        const result = await execute(task)
        await finishTask(requestId, { ok: true, result })
      } catch (error) {
        await finishTask(requestId, { ok: false, error: error?.message || String(error) })
      }
    }).catch(console.error)
  })
}
start(window.blueprint).catch(console.error)
