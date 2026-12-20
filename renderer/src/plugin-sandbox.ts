// This document runs with an opaque origin. Its only API is the private port.
interface PendingRead {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
}

window.addEventListener("message", async (e: MessageEvent) => {
  if (e.source !== parent || !e.ports[0]) return
  const port = e.ports[0]
  const pending = new Map<number, PendingRead>()
  let next = 0
  let handle: { root?: HTMLElement; dispose?: () => void } | undefined
  const send = (data: Record<string, unknown>) => port.postMessage(data)
  const context = {
    bridge: {
      readBinaryPreview: (_: unknown, path: string) => new Promise((resolve, reject) => {
        const id = ++next
        pending.set(id, { resolve, reject })
        send({ type: "read", id, path })
      }),
    },
    onExpand: e.data.expand ? () => send({ type: "expand" }) : null,
  }
  port.onmessage = async ({ data }: MessageEvent) => {
    const { type, id, value, error } = data as { type: string; id: number; value?: unknown; error?: string }
    if (type === "read") {
      const request = pending.get(id)
      pending.delete(id)
      if (error) request?.reject(new Error(error))
      else request?.resolve(value)
    } else if (type === "run") {
      try { send({ type: "result", id, value: await window.pluginModule?.(value) }) }
      catch (err) { send({ type: "result", id, error: String(err?.message || err) }) }
    }
  }
  try {
    const url = URL.createObjectURL(new Blob([e.data.source], { type: "text/javascript" }))
    try {
      await new Promise<void>((resolve, reject) => {
        const script = document.createElement("script")
        script.onload = () => resolve()
        script.onerror = () => reject(new Error("插件模块加载失败"))
        script.src = url
        document.head.append(script)
      })
    } finally { URL.revokeObjectURL(url) }
    if (typeof window.pluginModule !== "function") throw new Error("插件缺少入口函数")
    if (e.data.preview) {
      handle = (await window.pluginModule(e.data.preview, context)) as { root?: HTMLElement; dispose?: () => void } | undefined
      if (handle?.root) document.body.append(handle.root)
      window.addEventListener("pagehide", () => handle?.dispose?.(), { once: true })
    }
    send({ type: "ready" })
  } catch (err) { send({ type: "ready", error: String(err?.message || err) }) }
})
export {}
