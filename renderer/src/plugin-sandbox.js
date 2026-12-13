// This document runs with an opaque origin. Its only API is the private port.
window.addEventListener("message", async (e) => {
  if (e.source !== parent || !e.ports[0]) return
  const port = e.ports[0]
  const pending = new Map()
  let next = 0
  let handle
  const send = (data) => port.postMessage(data)
  const context = {
    bridge: {
      readBinaryPreview: (_, path) => new Promise((resolve, reject) => {
        const id = ++next
        pending.set(id, { resolve, reject })
        send({ type: "read", id, path })
      }),
    },
    onExpand: e.data.expand ? () => send({ type: "expand" }) : null,
  }
  port.onmessage = async ({ data }) => {
    const { type, id, value, error } = data
    if (type === "read") {
      const request = pending.get(id)
      pending.delete(id)
      if (error) request?.reject(new Error(error))
      else request?.resolve(value)
    } else if (type === "run") {
      try { send({ type: "result", id, value: await window.pluginModule(value) }) }
      catch (err) { send({ type: "result", id, error: String(err.message || err) }) }
    }
  }
  try {
    const url = URL.createObjectURL(new Blob([e.data.source], { type: "text/javascript" }))
    try {
      await new Promise((resolve, reject) => {
        const script = document.createElement("script")
        script.onload = resolve
        script.onerror = () => reject(new Error("插件模块加载失败"))
        script.src = url
        document.head.append(script)
      })
    } finally { URL.revokeObjectURL(url) }
    if (typeof window.pluginModule !== "function") throw new Error("插件缺少入口函数")
    if (e.data.preview) {
      handle = await window.pluginModule(e.data.preview, context)
      if (handle?.root) document.body.append(handle.root)
      window.addEventListener("pagehide", () => handle?.dispose?.(), { once: true })
    }
    send({ type: "ready" })
  } catch (err) { send({ type: "ready", error: String(err.message || err) }) }
})
