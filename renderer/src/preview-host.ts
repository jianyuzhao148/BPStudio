import { escapeHtml } from "./icons"
import { pluginFrame, type PluginFrameHandle } from "./plugin-frame"
import type { BlueprintBridge, NodeInstance, StudioStore, StudioTab } from "./types"

export interface PreviewHandle {
  root: HTMLElement
  remount?: () => Promise<void> | void
  dispose: () => void
}

export interface PreviewContext {
  pluginId?: string
  bridge?: BlueprintBridge
  tabId?: string
  onExpand?: (() => void) | null
  expanded?: boolean
}

export interface PreviewSpec {
  kind?: string
  field?: string
  template?: string
  height?: number
  title?: string
  emptyText?: string
  fields?: Array<string | { id: string; label?: string }>
  columns?: string[]
  rows?: unknown[][]
  html?: string
  items?: Array<{ label: string; value: unknown }>
  [key: string]: unknown
}

export interface PreviewMountArgs {
  node: NodeInstance
  config: Record<string, unknown>
  spec: PreviewSpec
  store: StudioStore
  tab: StudioTab | null
  callbacks: { onOpenOutputTrace?: (node: NodeInstance) => void }
  invalidate: () => void
}

export interface PreviewRenderer {
  key: (config: Record<string, unknown>, spec: PreviewSpec) => string
  mount: (args: PreviewMountArgs) => PreviewHandle | null
}

const renderers = new Map<string, PreviewRenderer>()

function buildSandboxDocument(innerHtml: unknown): string {
  return "<!doctype html><html><head><meta charset=\"utf-8\">"
    + "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; script-src 'unsafe-inline';\">"
    + "<style>:root{color-scheme:dark}*{box-sizing:border-box}html,body{margin:0;padding:6px;background:#101218;color:#e7eaf2;font:12px/1.4 system-ui,-apple-system,sans-serif;overflow:auto}svg{max-width:100%;height:auto;display:block}</style>"
    + "</head><body>" + String(innerHtml ?? "") + "</body></html>"
}

function createSandboxIframe(html: unknown, height = 150, title = "插件预览"): PreviewHandle {
  const wrap = document.createElement("div")
  wrap.className = "node-preview-frame"
  if (title) {
    const cap = document.createElement("div")
    cap.className = "node-preview-title"
    cap.textContent = title
    wrap.append(cap)
  }
  const iframe = document.createElement("iframe")
  iframe.className = "node-sandbox-iframe"
  iframe.setAttribute("sandbox", "allow-scripts")
  iframe.setAttribute("referrerpolicy", "no-referrer")
  iframe.setAttribute("title", title || "插件预览")
  iframe.style.height = Math.min(520, Math.max(60, Number(height) || 150)) + "px"
  iframe.srcdoc = buildSandboxDocument(html)
  wrap.append(iframe)
  return {
    root: wrap,
    dispose() {
      iframe.srcdoc = ""
      wrap.remove()
    },
  }
}

function renderTemplate(template: unknown, config: Record<string, unknown> | undefined): string {
  return String(template ?? "").replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_m, key: string) => escapeHtml(config?.[key] ?? ""))
}

export function registerPreviewRenderer(kind: string, handler: PreviewRenderer): void {
  if (typeof kind === "string" && handler) renderers.set(kind, handler)
}

registerPreviewRenderer("sandbox-html", {
  key(config, spec) {
    const html = spec.field ? String(config[spec.field] ?? "") : renderTemplate(spec.template, config)
    return JSON.stringify([html, spec.height ?? 150, spec.title ?? ""])
  },
  mount({ config, spec }) {
    const html = spec.field ? String(config[spec.field] ?? "") : renderTemplate(spec.template, config)
    if (!html.trim()) {
      const empty = document.createElement("div")
      empty.className = "node-preview-empty"
      empty.textContent = spec.emptyText || "等待预览内容"
      return { root: empty, dispose() { empty.remove() } }
    }
    return createSandboxIframe(html, spec.height ?? 150, spec.title || "")
  },
})

registerPreviewRenderer("kv", {
  key(config, spec) {
    return JSON.stringify([spec.title ?? "", (spec.fields ?? []).map((f) => {
      const id = typeof f === "string" ? f : f.id
      return [id, config[id]]
    })])
  },
  mount({ config, spec }) {
    const wrap = document.createElement("div")
    wrap.className = "node-preview-kv"
    const title = spec.title ? '<div class="node-preview-title">' + escapeHtml(spec.title) + '</div>' : ""
    const items = (spec.fields ?? []).map((entry) => {
      const id = typeof entry === "string" ? entry : entry.id
      const label = typeof entry === "string" ? entry : (entry.label ?? id)
      const value = escapeHtml(config[id] ?? "")
      return '<div class="node-preview-kv-row"><span>' + escapeHtml(label) + '</span><code title="' + value + '">' + value + '</code></div>'
    }).join("")
    wrap.innerHTML = title + (items || '<div class="node-preview-empty">' + escapeHtml(spec.emptyText || "暂无摘要") + '</div>')
    return { root: wrap, dispose() { wrap.remove() } }
  },
})

function extractStaticTable(config: Record<string, unknown>, spec: PreviewSpec): { columns: string[]; rows: unknown[][] } {
  if (Array.isArray(spec.columns) && Array.isArray(spec.rows)) {
    return { columns: spec.columns, rows: spec.rows }
  }
  const source = spec.field ? config[spec.field] : null
  let parsed: unknown = source
  if (typeof source === "string" && source.trim()) {
    try { parsed = JSON.parse(source) } catch { parsed = null }
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const rec = parsed as { columns?: unknown; rows?: unknown }
    if (Array.isArray(rec.columns) && Array.isArray(rec.rows)) {
      return { columns: rec.columns.map(String), rows: rec.rows as unknown[][] }
    }
  }
  if (Array.isArray(parsed) && parsed.length) {
    const first = parsed[0]
    if (first && typeof first === "object" && !Array.isArray(first)) {
      const columns = Array.isArray(spec.columns) && spec.columns.length ? spec.columns : Object.keys(first as Record<string, unknown>)
      const rows = parsed.slice(0, 40).map((row) => columns.map((c) => (row as Record<string, unknown>)?.[c] ?? ""))
      return { columns, rows }
    }
  }
  return { columns: Array.isArray(spec.columns) ? spec.columns : [], rows: [] }
}

registerPreviewRenderer("table", {
  key(config, spec) {
    const data = extractStaticTable(config, spec)
    return JSON.stringify([spec.title ?? "", data.columns, data.rows.slice(0, 40)])
  },
  mount({ config, spec }) {
    const data = extractStaticTable(config, spec)
    if (!data.columns.length || !data.rows.length) {
      const empty = document.createElement("div")
      empty.className = "node-preview-empty"
      empty.textContent = spec.emptyText || "暂无表格数据"
      return { root: empty, dispose() { empty.remove() } }
    }
    const handle = createOutputPreviewHandle({ kind: "table", title: spec.title || "", columns: data.columns, rows: data.rows })
    return handle ?? { root: document.createElement("div"), dispose() {} }
  },
})

function mountPlugin(preview: PreviewSpec, context: PreviewContext, config?: Record<string, unknown>): PreviewHandle | null {
  const { pluginId, bridge, tabId, onExpand, expanded } = context
  if (!pluginId || !bridge?.pluginPreview) return null
  const root = document.createElement("div")
  const height = Math.max(expanded ? 460 : 100, Math.min(900, Number(preview.height) || 260))
  const input = { preview: { ...preview, height }, config }
  const paths = new Set<string>()
  function collect(value: unknown): void {
    if (typeof value === "string") paths.add(value)
    else if (value && typeof value === "object") Object.values(value).forEach(collect)
  }
  collect(input)
  let frame: PluginFrameHandle | undefined
  let disposed = false
  let generation = 0
  async function mount(): Promise<void> {
    const ticket = ++generation
    try {
      const source = await bridge!.pluginPreview(pluginId!)
      if (disposed || ticket !== generation) return
      frame?.dispose()
      frame = pluginFrame(source, {
        preview: input,
        expand: onExpand ?? undefined,
        read(path) {
          if (!paths.has(path)) throw new Error("该文件未在预览中声明")
          return bridge!.readBinaryPreview(tabId, path, pluginId!)
        },
      })
      frame.root.style.height = (height + 114) + "px"
      root.replaceChildren(frame.root)
      await frame.ready
    } catch (err) {
      if (!disposed && ticket === generation) root.textContent = String(err?.message || err)
    }
  }
  void mount()
  return { root, remount: mount, dispose() { disposed = true; frame?.dispose(); root.remove() } }
}

const pluginHandler: PreviewRenderer = {
  key(config, spec) { return JSON.stringify([spec, spec.field ? config[spec.field] : undefined]) },
  mount({ node, config, spec, store, tab, callbacks }) {
    return mountPlugin(spec, {
      bridge: store.bridge, pluginId: store.specOf(node).pluginId, tabId: tab?.id,
      onExpand: callbacks.onOpenOutputTrace ? () => callbacks.onOpenOutputTrace!(node) : null,
    }, spec.field ? { [spec.field]: config[spec.field] } : undefined)
  },
}

export function supportsPreview(previewSpec: PreviewSpec | Record<string, unknown> | null | undefined): boolean {
  return Boolean(previewSpec?.kind)
}

export function getPreviewHandler(kind: string | undefined): PreviewRenderer {
  return (kind ? renderers.get(kind) : undefined) ?? pluginHandler
}

export function createOutputPreviewHandle(preview: PreviewSpec | Record<string, unknown> | null | undefined, context: PreviewContext = {}): PreviewHandle | null {
  if (!preview || typeof preview !== "object") return null
  const spec = preview as PreviewSpec
  if (spec.kind === "sandbox-html" && spec.html) {
    return createSandboxIframe(spec.html, spec.height ?? 150, spec.title || "")
  }
  if (spec.kind === "kv" && Array.isArray(spec.items)) {
    const wrap = document.createElement("div")
    wrap.className = "node-preview-kv"
    wrap.innerHTML = (spec.title ? '<div class="node-preview-title">' + escapeHtml(spec.title) + '</div>' : "")
      + spec.items.map((item) => {
        const value = escapeHtml(item.value)
        return '<div class="node-preview-kv-row"><span>' + escapeHtml(item.label) + '</span><code title="' + value + '">' + value + '</code></div>'
      }).join("")
    return { root: wrap, dispose() { wrap.remove() } }
  }
  if (spec.kind === "table" && Array.isArray(spec.columns)) {
    const wrap = document.createElement("div")
    wrap.className = "node-preview-table-wrap"
    wrap.innerHTML = (spec.title ? '<div class="node-preview-title">' + escapeHtml(spec.title) + '</div>' : "")
      + '<table class="node-preview-table"><thead><tr>'
      + spec.columns.map((c) => '<th>' + escapeHtml(c) + '</th>').join("")
      + '</tr></thead><tbody>'
      + (spec.rows ?? []).map((row) => '<tr>' + row.map((cell) => '<td>' + escapeHtml(cell) + '</td>').join("") + '</tr>').join("")
      + '</tbody></table>'
    return { root: wrap, dispose() { wrap.remove() } }
  }
  return mountPlugin(spec, context)
}

export function createOutputPreviewElement(preview: PreviewSpec | Record<string, unknown> | null | undefined, context: PreviewContext = {}): HTMLElement | null {
  return createOutputPreviewHandle(preview, context)?.root ?? null
}
