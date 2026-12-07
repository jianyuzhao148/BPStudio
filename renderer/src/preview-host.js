"use strict"
import { escapeHtml } from "./icons.js"
import { createModel3dViewer } from "./model3d-viewer.js"
import { createSpriteAnimViewer } from "./sprite-anim-viewer.js"
import { createSkeleton2dViewer } from "./skeleton2d-viewer.js"

const renderers = new Map()

function buildSandboxDocument(innerHtml) {
  return "<!doctype html><html><head><meta charset=\"utf-8\">"
    + "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; script-src 'unsafe-inline';\">"
    + "<style>:root{color-scheme:dark}*{box-sizing:border-box}html,body{margin:0;padding:6px;background:#101218;color:#e7eaf2;font:12px/1.4 system-ui,-apple-system,sans-serif;overflow:auto}svg{max-width:100%;height:auto;display:block}</style>"
    + "</head><body>" + String(innerHtml ?? "") + "</body></html>"
}

function createSandboxIframe(html, height = 150, title = "插件预览") {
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

function renderTemplate(template, config) {
  return String(template ?? "").replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_m, key) => escapeHtml(config?.[key] ?? ""))
}

export function registerPreviewRenderer(kind, handler) {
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
    return JSON.stringify([spec.title ?? "", (spec.fields ?? []).map((f) => [f.id ?? f, config[f.id ?? f]])])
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

function extractStaticTable(config, spec) {
  if (Array.isArray(spec.columns) && Array.isArray(spec.rows)) {
    return { columns: spec.columns, rows: spec.rows }
  }
  const source = spec.field ? config[spec.field] : null
  let parsed = source
  if (typeof source === "string" && source.trim()) {
    try { parsed = JSON.parse(source) } catch { parsed = null }
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray(parsed.columns) && Array.isArray(parsed.rows)) {
    return { columns: parsed.columns, rows: parsed.rows }
  }
  if (Array.isArray(parsed) && parsed.length) {
    const first = parsed[0]
    if (first && typeof first === "object" && !Array.isArray(first)) {
      const columns = Array.isArray(spec.columns) && spec.columns.length ? spec.columns : Object.keys(first)
      const rows = parsed.slice(0, 40).map((row) => columns.map((c) => row?.[c] ?? ""))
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

registerPreviewRenderer("model-3d", {
  key(config, spec) {
    const modelPath = spec.field ? String(config[spec.field] ?? "") : String(spec.modelPath ?? "")
    const animsField = spec.animationsField ? config[spec.animationsField] : null
    return JSON.stringify([modelPath, animsField ?? "", spec.height ?? 260, spec.title ?? ""])
  },
  mount({ node, config, spec, store, tab, callbacks }) {
    const modelPath = spec.field ? String(config[spec.field] ?? "").trim() : String(spec.modelPath ?? "").trim()
    if (!modelPath) {
      const empty = document.createElement("div")
      empty.className = "node-preview-empty"
      empty.textContent = spec.emptyText || "运行后或选择 3D 模型后显示交互预览"
      return { root: empty, dispose() { empty.remove() } }
    }
    return createModel3dViewer({
      kind: "model-3d",
      title: spec.title || "3D 模型预览",
      modelPath,
      animations: [],
      height: spec.height ?? 260,
    }, {
      bridge: store?.bridge,
      tabId: tab?.id ?? "",
      onExpand: callbacks?.onOpenOutputTrace ? () => callbacks.onOpenOutputTrace(node) : null,
    })
  },
})

export function supportsPreview(previewSpec) {
  return Boolean(previewSpec?.kind && renderers.has(previewSpec.kind))
}

export function getPreviewHandler(kind) {
  return renderers.get(kind) ?? null
}

export function createOutputPreviewHandle(preview, context = {}) {
  if (!preview || typeof preview !== "object") return null
  if (preview.kind === "model-3d" && preview.modelPath) {
    return createModel3dViewer(preview, context)
  }
  if (preview.kind === "sprite-anim" && preview.atlasPath) {
    return createSpriteAnimViewer(preview, context)
  }
  if (preview.kind === "skeleton-2d" && preview.skeletonPath && preview.atlasTextPath) {
    return createSkeleton2dViewer(preview, context)
  }
  if (preview.kind === "sandbox-html" && preview.html) {
    return createSandboxIframe(preview.html, preview.height ?? 150, preview.title || "")
  }
  if (preview.kind === "kv" && Array.isArray(preview.items)) {
    const wrap = document.createElement("div")
    wrap.className = "node-preview-kv"
    wrap.innerHTML = (preview.title ? '<div class="node-preview-title">' + escapeHtml(preview.title) + '</div>' : "")
      + preview.items.map((item) => {
        const value = escapeHtml(item.value)
        return '<div class="node-preview-kv-row"><span>' + escapeHtml(item.label) + '</span><code title="' + value + '">' + value + '</code></div>'
      }).join("")
    return { root: wrap, dispose() { wrap.remove() } }
  }
  if (preview.kind === "table" && Array.isArray(preview.columns)) {
    const wrap = document.createElement("div")
    wrap.className = "node-preview-table-wrap"
    wrap.innerHTML = (preview.title ? '<div class="node-preview-title">' + escapeHtml(preview.title) + '</div>' : "")
      + '<table class="node-preview-table"><thead><tr>'
      + preview.columns.map((c) => '<th>' + escapeHtml(c) + '</th>').join("")
      + '</tr></thead><tbody>'
      + (preview.rows ?? []).map((row) => '<tr>' + row.map((cell) => '<td>' + escapeHtml(cell) + '</td>').join("") + '</tr>').join("")
      + '</tbody></table>'
    return { root: wrap, dispose() { wrap.remove() } }
  }
  return null
}

export function createOutputPreviewElement(preview, context = {}) {
  return createOutputPreviewHandle(preview, context)?.root ?? null
}
