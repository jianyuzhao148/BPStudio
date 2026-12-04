"use strict"
import { escapeHtml } from "./icons.js"
import { createSpineViewer } from "./spine-viewer.js"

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

registerPreviewRenderer("spine-4.1", {
  key(config) {
    return JSON.stringify([config.skeleton, config.atlas, config.textures])
  },
  mount({ node, config, spec, store, tab, callbacks, invalidate }) {
    return createSpineViewer(config, spec, async (path) => {
      const bytes = await store.bridge.readPreviewFile(tab.id, path)
      if (!bytes) throw new Error("无法读取 " + String(path).split(/[\\/]/).pop() + "，请重新选择资源或设置工作目录")
      return new Uint8Array(bytes)
    }, store.safe(async () => {
      if (store.locked) return
      const files = await store.bridge.pickFileGroup(tab.id, spec.extensions)
      const current = store.getNode(node.id)
      if (!files.length || store.locked || tab !== store.activeTab || current !== node) return
      const skeletons = files.filter(({ name }) => /\.skel$/i.test(name))
      const skeleton = skeletons.length ? skeletons : files.filter(({ name }) => /\.json$/i.test(name))
      const atlases = files.filter(({ name }) => /\.atlas$/i.test(name))
      if (skeleton.length > 1 || atlases.length > 1) throw new Error("同一个查看器只能使用一份骨骼和一份 .atlas")
      const textures = Object.fromEntries(files.filter(({ name }) => /\.(png|webp|jpe?g)$/i.test(name))
        .map(({ name, path }) => [name, path]))
      if (!skeleton.length && !atlases.length && !Object.keys(textures).length) return
      const previousStem = String(config.skeleton).split(/[\\/]/).pop().replace(/\.[^.]+$/, "")
      const nextStem = skeleton[0]?.name.replace(/\.[^.]+$/, "")
      const replacingSkeleton = Boolean(previousStem && nextStem && previousStem !== nextStem)
      store.checkpoint()
      Object.assign(node.config, {
        skeleton: skeleton[0]?.path ?? config.skeleton,
        atlas: atlases[0]?.path ?? (replacingSkeleton ? "" : config.atlas),
        textures: { ...(replacingSkeleton ? {} : config.textures), ...textures },
      })
      store.saveGraph()
      invalidate()
      callbacks.render()
    }))
  },
})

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
    return JSON.stringify((spec.fields ?? []).map((f) => [f.id ?? f, config[f.id ?? f]]))
  },
  mount({ config, spec }) {
    const wrap = document.createElement("div")
    wrap.className = "node-preview-kv"
    const items = (spec.fields ?? []).map((entry) => {
      const id = typeof entry === "string" ? entry : entry.id
      const label = typeof entry === "string" ? entry : (entry.label ?? id)
      const value = escapeHtml(config[id] ?? "")
      return '<div class="node-preview-kv-row"><span>' + escapeHtml(label) + '</span><code title="' + value + '">' + value + '</code></div>'
    }).join("")
    wrap.innerHTML = items || '<div class="node-preview-empty">暂无摘要</div>'
    return { root: wrap, dispose() { wrap.remove() } }
  },
})

export function supportsPreview(previewSpec) {
  return Boolean(previewSpec?.kind && renderers.has(previewSpec.kind))
}

export function getPreviewHandler(kind) {
  return renderers.get(kind) ?? null
}

export function createOutputPreviewElement(preview) {
  if (!preview || typeof preview !== "object") return null
  if (preview.kind === "sandbox-html" && preview.html) {
    return createSandboxIframe(preview.html, preview.height ?? 150, preview.title || "").root
  }
  if (preview.kind === "kv" && Array.isArray(preview.items)) {
    const wrap = document.createElement("div")
    wrap.className = "node-preview-kv"
    wrap.innerHTML = (preview.title ? '<div class="node-preview-title">' + escapeHtml(preview.title) + '</div>' : "")
      + preview.items.map((item) => {
        const value = escapeHtml(item.value)
        return '<div class="node-preview-kv-row"><span>' + escapeHtml(item.label) + '</span><code title="' + value + '">' + value + '</code></div>'
      }).join("")
    return wrap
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
    return wrap
  }
  return null
}
