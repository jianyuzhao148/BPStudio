"use strict"
import { escapeHtml } from "./icons.js"
import { nodeFields, readControl } from "./node-fields.js"
import { createSpineViewer } from "./spine-viewer.js"

const inlineEditors = new Set(["text", "textarea", "select", "file"])

function imageMarkup(path, label, isInput = false) {
  return '<div class="node-image-preview" data-image-path="' + escapeHtml(path) + '"' + (isInput ? ' data-image-input' : '') + '>'
    + '<img hidden decoding="async" draggable="false" alt="' + escapeHtml(label) + '">'
    + '<span>' + (path ? "正在读取图片…" : "选择图片后显示预览") + '</span></div>'
}

export function createNodeContent(store, container, callbacks) {
  const expanded = new WeakMap()
  const editing = new WeakSet()
  const media = new Map()
  const viewers = new Map()
  let mediaTab

  function clearMediaCache() {
    media.clear()
    for (const { viewer } of viewers.values()) viewer.dispose()
    viewers.clear()
  }

  function previewMarkup(node) {
    const spec = store.registry[node.typeId].preview
    return spec?.kind === "spine-4.1" ? '<div data-resource-preview></div>' : ""
  }

  function mountPreviews(root) {
    const tab = store.activeTab
    const mounted = new Set()
    for (const slot of root.querySelectorAll("[data-resource-preview]")) {
      const node = store.getNode(slot.closest("[data-card]").dataset.card)
      const spec = store.registry[node.typeId].preview
      const config = { ...store.registry[node.typeId].defaults, ...node.config }
      const key = JSON.stringify([config.skeleton, config.atlas, config.textures])
      const previous = viewers.get(node.id)
      if (previous?.key === key && previous.tab === tab) {
        slot.append(previous.viewer.root)
      } else {
        previous?.viewer.dispose()
        const viewer = createSpineViewer(config, spec, async (path) => {
          const bytes = await store.bridge.readPreviewFile(tab.id, path)
          if (!bytes) throw new Error("无法读取 " + String(path).split(/[\\/]/).pop() + "，请重新选择资源或设置工作目录")
          return new Uint8Array(bytes)
        }, store.safe(async () => {
          const files = await store.bridge.pickFileGroup(tab.id, spec.extensions)
          const current = store.getNode(node.id)
          if (!files.length || tab !== store.activeTab || current !== node) return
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
          viewers.get(node.id)?.viewer.dispose()
          viewers.delete(node.id)
          callbacks.render()
        }))
        viewers.set(node.id, { key, tab, viewer })
        slot.append(viewer.root)
      }
      mounted.add(node.id)
    }
    for (const [id, entry] of viewers) {
      if (mounted.has(id)) continue
      entry.viewer.dispose()
      viewers.delete(id)
    }
  }

  function hydrateImages(root) {
    const tab = store.activeTab
    if (mediaTab !== tab) {
      clearMediaCache()
      mediaTab = tab
    }
    for (const preview of root.querySelectorAll("[data-image-path]")) {
      const path = preview.dataset.imagePath
      if (!path || preview.dataset.requested) continue
      preview.dataset.requested = "true"
      let request = media.get(path)
      if (!request) {
        request = Promise.resolve().then(() => store.bridge.readMediaPreview(tab.id, path)).catch(() => null)
        media.set(path, request)
        if (media.size > 12) media.delete(media.keys().next().value)
        request.then((url) => {
          if (!url && media.get(path) === request) media.delete(path)
        })
      }
      const image = preview.querySelector("img")
      const status = preview.querySelector("span")
      const unavailable = () => {
        status.textContent = preview.hasAttribute("data-image-input") ? "图片不可预览，请重新选择" : "图片不可预览"
      }
      image.onload = () => {
        image.hidden = false
        status.hidden = true
      }
      image.onerror = unavailable
      request.then((url) => {
        if (!preview.isConnected || store.activeTab !== tab) return
        if (url) image.src = url
        else unavailable()
      })
    }
  }

  function fieldMarkup(node, field, value) {
    const { id, label, type, editor, options } = field
    const control = ' data-node-config="' + escapeHtml(id) + '" data-field-type="' + escapeHtml(type) + '"'
    const controlId = "inline-" + node.id + "-" + id
    const identity = ' id="' + escapeHtml(controlId) + '"'
    const title = '<label for="' + escapeHtml(controlId) + '">' + escapeHtml(label) + '</label>'
    if (field.canvas === "image") {
      const name = String(value ?? "").split(/[\\/]/).pop()
      return '<div class="node-field">' + imageMarkup(value ?? "", name || label, true)
        + '<button type="button" class="button secondary small node-image-pick"' + identity
        + ' data-node-file="' + escapeHtml(id) + '" aria-label="' + (value ? "更换图片" : "选择图片")
        + '" title="' + escapeHtml(value || label) + '">' + escapeHtml(name || "选择图片") + '</button></div>'
    }
    if (editor === "textarea") {
      return '<div class="node-field">' + title + '<textarea rows="2"' + control + identity + '>\n'
        + escapeHtml(value) + '</textarea></div>'
    }
    if (editor === "select") {
      return '<div class="node-field">' + title + '<select' + control + identity + '>'
        + (value == null ? '<option value="" disabled selected>请选择</option>' : "")
        + options.map(([option, text]) => '<option value="' + escapeHtml(option) + '"'
          + (String(option) === String(value) ? " selected" : "") + '>' + escapeHtml(text) + '</option>').join("")
        + '</select></div>'
    }
    const input = '<input' + control + identity + ' value="' + escapeHtml(value) + '">'
    if (editor !== "file") return '<div class="node-field">' + title + input + '</div>'
    return '<div class="node-field">' + title + '<div class="node-file-control">' + input
      + '<button type="button" class="button secondary small" id="pick-' + escapeHtml(controlId) + '" data-node-file="' + escapeHtml(id)
      + '" aria-label="选择' + escapeHtml(label) + '">选择</button></div></div>'
  }

  function markup(node, bindings) {
    const def = store.registry[node.typeId]
    const fields = nodeFields(store, node, bindings).filter((field) => field.canvas !== false
      && inlineEditors.has(field.editor) && (field.editor !== "select" || Array.isArray(field.options))
      && !store.edgesAt({ nodeId: node.id, pinId: field.id, side: "in" }).length)
    if (!fields.length) return { controls: "", showsSummary: false }
    const config = { ...def.defaults, ...node.config }
    const pinned = fields.filter((field) => field.canvas || def.summary?.field === field.id)
    const visible = pinned.length ? pinned : fields.slice(0, 1)
    const extra = fields.filter((field) => !visible.includes(field))
    const render = (field) => fieldMarkup(node, field, config[field.id])
    const controls = '<div class="node-inline">' + visible.map(render).join("")
      + (extra.length ? '<details class="node-more"' + (expanded.get(store.activeTab)?.has(node.id) ? " open" : "")
        + '><summary>更多参数</summary>' + extra.map(render).join("") + '</details>' : "")
      + '</div>'
    return { controls, showsSummary: visible.some(({ id }) => def.summary?.field === id) }
  }

  function refreshOutput(node) {
    const output = document.getElementById("node-" + node.id)?.querySelector(".node-run-output")
    if (!output) return
    const def = store.registry[node.typeId]
    const latest = store.nodeRuns.get(node.id)?.latest
    if (latest?.phase === "failed" && latest.error) {
      output.innerHTML = '<div class="node-result-error" title="' + escapeHtml(latest.error) + '">'
        + escapeHtml(latest.error) + '</div>'
      output.hidden = false
      return
    }
    if (!latest?.outputs || def.fields.some((field) => field.canvas === "image")) {
      output.hidden = true
      output.replaceChildren()
      return
    }
    if (output.dataset.activation === latest.activationId && !output.hidden) return
    output.dataset.activation = latest.activationId
    const images = latest.outputImages ?? []
    const lines = Object.entries(latest.outputs).slice(0, 4).flatMap(([id, value]) => {
      const port = def.outputs.find((item) => item.id === id)
      if (images.length && ["Image", "Image[]"].includes(port?.type)) return []
      return ['<div class="node-result" title="' + escapeHtml(value) + '"><span>' + escapeHtml(port?.label ?? id)
        + '</span><span>' + escapeHtml(value) + '</span></div>']
    }).join("")
    output.innerHTML = (images.length ? '<div class="node-result-images">' + images.map((path) =>
      imageMarkup(path, path.split(/[\\/]/).pop())).join("") + '</div>' : "") + lines
    output.hidden = false
    hydrateImages(output)
  }

  container.addEventListener("toggle", (event) => {
    if (!event.target.matches(".node-more")) return
    const nodeId = event.target.closest("[data-card]").dataset.card
    if (!expanded.has(store.activeTab)) expanded.set(store.activeTab, new Set())
    const ids = expanded.get(store.activeTab)
    if (event.target.open) ids.add(nodeId)
    else ids.delete(nodeId)
  }, true)

  function updateField(event) {
    const input = event.target
    const id = input.dataset.nodeConfig
    if (!id || (event.type === "change") !== (input.tagName === "SELECT")) return
    const node = store.getNode(input.closest("[data-card]").dataset.card)
    if (!node) return
    const value = readControl(input)
    if (value === node.config[id]) return
    if (!editing.has(input)) {
      store.checkpoint()
      editing.add(input)
    }
    node.config[id] = value
    store.saveGraph()
    callbacks.onConfigChange?.(node, id)
    if (input.tagName === "SELECT") {
      callbacks.render()
      document.getElementById(input.id)?.focus()
    }
  }

  container.addEventListener("input", updateField)
  container.addEventListener("change", updateField)
  container.addEventListener("focusout", (event) => editing.delete(event.target))
  container.addEventListener("click", (event) => {
    const button = event.target.closest("[data-node-file]")
    if (!button) return
    const node = store.getNode(button.closest("[data-card]").dataset.card)
    const tab = store.activeTab
    store.safe(async () => {
      const path = await store.bridge.file(tab.id)
      if (!path || tab !== store.activeTab || !node || store.getNode(node.id) !== node) return
      if (node.config[button.dataset.nodeFile] !== path) {
        store.checkpoint()
        node.config[button.dataset.nodeFile] = path
        store.saveGraph()
      }
      media.delete(path)
      callbacks.render()
      document.getElementById(button.id)?.focus()
    })()
  })

  return { markup, previewMarkup, mountPreviews, hydrateImages, refreshOutput, clearMediaCache }
}
