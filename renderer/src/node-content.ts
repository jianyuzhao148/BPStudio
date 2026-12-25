import { escapeHtml } from "./icons"
import { nodeFields, readControl } from "./node-fields"
import { supportsPreview, getPreviewHandler, createOutputPreviewHandle, type PreviewHandle, type PreviewSpec } from "./preview-host"
import type { FieldSpec, NodeInstance, StudioStore, StudioTab } from "./types"

const inlineEditors = new Set(["text", "textarea", "select", "file"])

function imageMarkup(path: unknown, label: unknown, isInput = false): string {
  return '<div class="node-image-preview" data-image-path="' + escapeHtml(path) + '"' + (isInput ? " data-image-input" : "") + '>'
    + '<img hidden decoding="async" draggable="false" alt="' + escapeHtml(label) + '">'
    + '<span>' + (path ? "正在读取图片…" : "选择图片后显示预览") + '</span></div>'
}

export interface NodeContentCallbacks {
  render: () => void
  onConfigChange?: (node: NodeInstance, fieldId: string) => void
  onOpenOutputTrace?: (node: NodeInstance) => void
}

export interface NodeContentApi {
  markup: (node: NodeInstance) => { controls: string; showsSummary: boolean }
  previewMarkup: (node: NodeInstance) => string
  mountPreviews: (root: ParentNode) => void
  hydrateImages: (root: ParentNode) => void
  refreshOutput: (node: NodeInstance) => void
  clearMediaCache: () => void
}

export function createNodeContent(
  store: StudioStore,
  container: HTMLElement,
  callbacks: NodeContentCallbacks,
): NodeContentApi {
  const expanded = new WeakMap<StudioTab, Set<string>>()
  const editing = new WeakSet<EventTarget>()
  const media = new Map<string, Promise<string | null>>()
  const viewers = new Map<string, { key: string; tab: StudioTab | null; viewer: PreviewHandle }>()
  const outputViewers = new Map<string, PreviewHandle>()
  let mediaTab: StudioTab | null = null

  function disposeOutputViewer(nodeId: string): void {
    const handle = outputViewers.get(nodeId)
    if (!handle) return
    outputViewers.delete(nodeId)
    handle.dispose()
  }

  function clearMediaCache(): void {
    media.clear()
    for (const { viewer } of viewers.values()) viewer.dispose()
    viewers.clear()
    for (const handle of outputViewers.values()) handle.dispose()
    outputViewers.clear()
  }

  function previewMarkup(node: NodeInstance): string {
    const spec = store.specOf(node).preview
    return supportsPreview(spec) ? '<div data-resource-preview></div>' : ""
  }

  function mountPreviews(root: ParentNode): void {
    const tab = store.activeTab
    const mounted = new Set<string>()
    for (const slot of root.querySelectorAll<HTMLElement>("[data-resource-preview]")) {
      const card = slot.closest<HTMLElement>("[data-card]")
      const node = store.getNode(card?.dataset.card)
      if (!node) continue
      const def = store.specOf(node)
      const spec = def.preview as PreviewSpec | undefined
      if (!spec) continue
      const handler = getPreviewHandler(spec.kind)
      const config = { ...(def.defaults ?? {}), ...node.config }
      const key = String(spec.kind ?? "") + ":" + handler.key(config, spec)
      const previous = viewers.get(node.id)
      if (previous?.key === key && previous.tab === tab) {
        if (previous.viewer.root.parentElement !== slot) {
          slot.append(previous.viewer.root)
          previous.viewer.remount?.()
        }
      } else {
        previous?.viewer.dispose()
        const viewer = handler.mount({
          node,
          config,
          spec,
          store,
          tab,
          callbacks,
          invalidate() {
            viewers.get(node.id)?.viewer.dispose()
            viewers.delete(node.id)
          },
        })
        if (!viewer) continue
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

  function hydrateImages(root: ParentNode): void {
    const tab = store.activeTab
    if (mediaTab !== tab) {
      clearMediaCache()
      mediaTab = tab
    }
    if (!tab) return
    for (const preview of root.querySelectorAll<HTMLElement>("[data-image-path]")) {
      const path = preview.dataset.imagePath
      if (!path || preview.dataset.requested) continue
      preview.dataset.requested = "true"
      let request = media.get(path)
      if (!request) {
        request = Promise.resolve().then(() => store.bridge.readMediaPreview(tab.id, path)).catch(() => null)
        media.set(path, request)
        if (media.size > 12) {
          const oldest = media.keys().next().value
          if (oldest !== undefined) media.delete(oldest)
        }
        void request.then((url) => {
          if (!url && media.get(path) === request) media.delete(path)
        })
      }
      const image = preview.querySelector("img")
      const status = preview.querySelector("span")
      if (!image || !status) continue
      const unavailable = () => {
        status.textContent = preview.hasAttribute("data-image-input") ? "图片不可预览，请重新选择" : "图片不可预览"
      }
      image.onload = () => {
        image.hidden = false
        status.hidden = true
      }
      image.onerror = unavailable
      void request.then((url) => {
        if (!preview.isConnected || store.activeTab !== tab) return
        if (url) image.src = url
        else unavailable()
      })
    }
  }

  function fieldMarkup(node: NodeInstance, field: FieldSpec, value: unknown): string {
    const { id, label = id, type = "Text", editor, options } = field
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
        + (options ?? []).map((entry) => {
          const [option, text] = Array.isArray(entry) ? entry : [entry, entry]
          return '<option value="' + escapeHtml(option) + '"'
            + (String(option) === String(value) ? " selected" : "") + '>' + escapeHtml(text) + '</option>'
        }).join("")
        + '</select></div>'
    }
    const input = '<input' + control + identity + ' value="' + escapeHtml(value) + '">'
    if (editor !== "file") return '<div class="node-field">' + title + input + '</div>'
    return '<div class="node-field">' + title + '<div class="node-file-control">' + input
      + '<button type="button" class="button secondary small" id="pick-' + escapeHtml(controlId) + '" data-node-file="' + escapeHtml(id)
      + '" aria-label="选择' + escapeHtml(label) + '">选择</button></div></div>'
  }

  function markup(node: NodeInstance): { controls: string; showsSummary: boolean } {
    const def = store.specOf(node)
    if (def.missing) {
      const plugin = def.missingPlugin
      const metaLine = plugin
        ? escapeHtml(plugin.name || plugin.id) + (plugin.version ? " v" + escapeHtml(plugin.version) : "")
        : escapeHtml(node.typeId)
      return {
        controls: '<div class="node-missing-banner"><strong>缺少节点扩展</strong><span>' + metaLine + '</span></div>',
        showsSummary: true,
      }
    }
    const fields = nodeFields(store, node).filter((field) => field.canvas !== false
      && Boolean(field.editor && inlineEditors.has(field.editor)) && (field.editor !== "select" || Array.isArray(field.options))
      && !store.edgesAt({ nodeId: node.id, pinId: field.id, side: "in" }).length)
    if (!fields.length) return { controls: "", showsSummary: false }
    const config = { ...(def.defaults ?? {}), ...node.config }
    const summaryField = typeof def.summary === "object" ? def.summary?.field : undefined
    const pinned = fields.filter((field) => field.canvas || summaryField === field.id)
    const visible = pinned.length ? pinned : fields.slice(0, 1)
    const extra = fields.filter((field) => !visible.includes(field))
    const render = (field: FieldSpec) => fieldMarkup(node, field, config[field.id])
    const isExpanded = Boolean(store.activeTab && expanded.get(store.activeTab)?.has(node.id))
    const controls = '<div class="node-inline">' + visible.map(render).join("")
      + (extra.length ? '<details class="node-more"' + (isExpanded ? " open" : "")
        + '><summary>更多参数</summary>' + extra.map(render).join("") + '</details>' : "")
      + '</div>'
    return { controls, showsSummary: visible.some(({ id }) => summaryField === id) }
  }

  function refreshOutput(node: NodeInstance): void {
    const output = document.getElementById("node-" + node.id)?.querySelector<HTMLElement>(".node-run-output")
    if (!output) { disposeOutputViewer(node.id); return }
    const def = store.specOf(node)
    const latest = store.nodeRun(node.id)?.latest
    if (latest?.phase === "failed" && latest.error) {
      disposeOutputViewer(node.id)
      output.innerHTML = '<div class="node-result-error" title="' + escapeHtml(latest.error) + '">'
        + escapeHtml(latest.error) + '</div>'
      output.hidden = false
      return
    }
    if ((!latest?.outputs && !latest?.outputPreview) || (def.fields ?? []).some((field) => field.canvas === "image")) {
      disposeOutputViewer(node.id)
      output.hidden = true
      output.replaceChildren()
      return
    }
    if (output.dataset.activation === latest.activationId && !output.hidden) return
    disposeOutputViewer(node.id)
    output.dataset.activation = latest.activationId
    const images = latest.outputImages ?? []
    const allOutPorts = [...(def.outputs ?? []), ...(node.customOutputs ?? [])]
    // Keep the main response visible even when an Agent has many optional outputs.
    const entries = Object.entries(latest.outputs ?? {})
    const primary = def.script?.defaultOutput
    if (primary) entries.sort(([a], [b]) => Number(b === primary) - Number(a === primary))
    const lines = entries.flatMap(([id, value]) => {
      const port = allOutPorts.find((item) => item.id === id)
      if (images.length && port?.type && ["Image", "Image[]"].includes(port.type)) return []
      return ['<div class="node-result" title="' + escapeHtml(value) + '"><span>' + escapeHtml(port?.label ?? id)
        + '</span><span>' + escapeHtml(value) + '</span></div>']
    }).slice(0, 4).join("")
    output.innerHTML = (images.length ? '<div class="node-result-images">' + images.map((path) =>
      imageMarkup(path, path.split(/[\\/]/).pop())).join("") + '</div>' : "") + lines
    if (latest.outputPreview) {
      const handle = createOutputPreviewHandle(latest.outputPreview, {
        pluginId: def.pluginId,
        bridge: store.bridge,
        tabId: store.activeTab?.id ?? "",
        onExpand: callbacks.onOpenOutputTrace ? () => callbacks.onOpenOutputTrace!(node) : null,
      })
      if (handle) {
        outputViewers.set(node.id, handle)
        output.append(handle.root)
      }
    }
    output.hidden = false
    hydrateImages(output)
  }

  container.addEventListener("toggle", (event) => {
    const target = event.target as HTMLDetailsElement | null
    if (!target || !target.matches(".node-more") || !store.activeTab) return
    const nodeId = target.closest<HTMLElement>("[data-card]")?.dataset.card
    if (!nodeId) return
    if (!expanded.has(store.activeTab)) expanded.set(store.activeTab, new Set())
    const ids = expanded.get(store.activeTab)!
    if (target.open) ids.add(nodeId)
    else ids.delete(nodeId)
  }, true)

  function updateField(event: Event): void {
    const input = event.target as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null
    if (!input) return
    const id = input.dataset.nodeConfig
    if (!id || (event.type === "change") !== (input.tagName === "SELECT")) return
    const node = store.getNode(input.closest<HTMLElement>("[data-card]")?.dataset.card)
    if (!node || !store.canEditNodeConfig(node)) return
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
  container.addEventListener("focusout", (event) => { if (event.target) editing.delete(event.target) })
  container.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-node-file]")
    if (!button) return
    const node = store.getNode(button.closest<HTMLElement>("[data-card]")?.dataset.card)
    if (!node || !store.canEditNodeConfig(node)) return
    const tab = store.activeTab
    if (!tab) return
    store.safe(async () => {
      const path = await store.bridge.file(tab.id)
      const fieldKey = button.dataset.nodeFile
      if (!path || !fieldKey || !store.canEditNodeConfig(node) || tab !== store.activeTab || store.getNode(node.id) !== node) return
      if (node.config[fieldKey] !== path) {
        store.checkpoint()
        node.config[fieldKey] = path
        store.saveGraph()
      }
      media.delete(path)
      callbacks.render()
      document.getElementById(button.id)?.focus()
    })()
  })

  return { markup, previewMarkup, mountPreviews, hydrateImages, refreshOutput, clearMediaCache }
}
