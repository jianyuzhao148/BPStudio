export interface PluginFrameOptions {
  preview?: { preview?: { title?: string }; [key: string]: unknown }
  read?: (path: string) => Promise<unknown>
  expand?: () => void
}

export interface PluginFrameHandle {
  root: HTMLIFrameElement
  ready: Promise<void>
  run: (value: unknown) => Promise<unknown>
  dispose: () => void
}

export function pluginFrame(source: string, options: PluginFrameOptions = {}): PluginFrameHandle {
  const root = document.createElement("iframe")
  root.className = "plugin-view"
  root.setAttribute("sandbox", "allow-scripts")
  root.setAttribute("referrerpolicy", "no-referrer")
  root.title = options.preview?.preview?.title || "扩展模块"
  const channel = new MessageChannel()
  const port = channel.port1
  const calls = new Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void }>()
  let seq = 0
  let disposed = false
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("插件模块未响应")), 8000)
    calls.set(0, {
      resolve: () => { clearTimeout(timer); resolve() },
      reject: (err) => { clearTimeout(timer); reject(err) },
    })
    root.addEventListener("load", () => {
      if (!disposed) {
        root.contentWindow?.postMessage(
          { source, preview: options.preview, expand: !!options.expand },
          "*",
          [channel.port2],
        )
      }
    }, { once: true })
  })
  root.src = "plugin-sandbox.html"
  port.onmessage = async ({ data }: MessageEvent) => {
    if (disposed) return
    if (data.type === "read" && options.read) {
      try {
        const value = await options.read(data.path)
        port.postMessage({ type: "read", id: data.id, value })
      } catch (err) { port.postMessage({ type: "read", id: data.id, error: String(err) }) }
    } else if (data.type === "expand") {
      options.expand?.()
    } else if (data.type === "ready" || data.type === "result") {
      const id = data.type === "ready" ? 0 : data.id
      const call = calls.get(id)
      calls.delete(id)
      if (data.error) call?.reject(new Error(data.error))
      else call?.resolve(data.value)
    }
  }
  return {
    root,
    ready,
    run(value: unknown) {
      if (disposed) return Promise.reject(new Error("插件已卸载"))
      return new Promise((resolve, reject) => {
        const id = ++seq
        calls.set(id, { resolve, reject })
        port.postMessage({ type: "run", id, value })
      })
    },
    dispose() {
      disposed = true
      port.close()
      for (const call of calls.values()) call.reject(new Error("插件已卸载"))
      calls.clear()
      root.remove()
    },
  }
}
