"use strict"
import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow"

const isTauriHost = typeof window !== "undefined" && Boolean(window.__TAURI_INTERNALS__)
const nativeFilePaths = new WeakMap()

// Shared SSE event bus when running in a standard browser against `bp serve`.
let debugEventSource = null
const debugListeners = new Map()

function ensureDebugEventSource() {
  if (debugEventSource || typeof EventSource === "undefined") return
  const es = new EventSource("/api/events")
  es.onmessage = (msg) => {
    try {
      const frame = JSON.parse(msg.data)
      const list = debugListeners.get(frame?.event)
      if (!list) return
      for (const fn of list) {
        try {
          fn(frame.payload)
        } catch {}
      }
    } catch {}
  }
  debugEventSource = es
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options)
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${url}`)
  }
  const data = await res.json()
  if (data && data.ok === false) {
    throw new Error(data.error || `请求失败：${url}`)
  }
  return data ? data.result : null
}

function decodeFramedBinary(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 4) return null
  const view = new DataView(buffer)
  const headerLen = view.getUint32(0, true)
  if (headerLen === 0 || 4 + headerLen > buffer.byteLength) return null
  const headerText = new TextDecoder("utf-8").decode(new Uint8Array(buffer, 4, headerLen))
  const meta = JSON.parse(headerText)
  return {
    name: meta.name,
    ext: meta.ext,
    mime: meta.mime,
    bytes: new Uint8Array(buffer, 4 + headerLen),
  }
}

function subscribe(eventName, handler) {
  if (typeof handler !== "function") return
  if (isTauriHost) {
    void listen(eventName, (event) => {
      handler(event.payload)
    })
    return
  }
  ensureDebugEventSource()
  let set = debugListeners.get(eventName)
  if (!set) {
    set = new Set()
    debugListeners.set(eventName, set)
  }
  set.add(handler)
}

function setupNativeDragDrop() {
  if (!isTauriHost) return
  try {
    const win = getCurrentWebviewWindow()
    if (!win || typeof win.onDragDropEvent !== "function") return
    let lastHoverTarget = null
    void win.onDragDropEvent((event) => {
      const payload = event?.payload
      if (!payload) return
      const dpr = window.devicePixelRatio || 1
      const cx = payload.position ? payload.position.x / dpr : 0
      const cy = payload.position ? payload.position.y / dpr : 0
      const el = document.elementFromPoint(cx, cy) || document.body

      if (payload.type === "enter" || payload.type === "over") {
        lastHoverTarget = el
        const synthetic = new Event("dragover", { bubbles: true, cancelable: true })
        Object.defineProperty(synthetic, "clientX", { value: cx })
        Object.defineProperty(synthetic, "clientY", { value: cy })
        Object.defineProperty(synthetic, "dataTransfer", {
          value: { types: ["Files"], items: [], dropEffect: "copy" },
        })
        el.dispatchEvent(synthetic)
        return
      }

      if (payload.type === "leave") {
        const synthetic = new Event("dragleave", { bubbles: true, cancelable: true })
        Object.defineProperty(synthetic, "relatedTarget", { value: null })
        ;(lastHoverTarget || document).dispatchEvent(synthetic)
        lastHoverTarget = null
        return
      }

      if (payload.type === "drop") {
        lastHoverTarget = null
        const paths = Array.isArray(payload.paths) ? payload.paths : []
        if (!paths.length) return
        const files = paths.map((fullPath) => {
          const name = String(fullPath).split(/[\\/]/).pop() || "file"
          const fileObj = new File([], name)
          nativeFilePaths.set(fileObj, String(fullPath))
          return fileObj
        })
        const synthetic = new Event("drop", { bubbles: true, cancelable: true })
        Object.defineProperty(synthetic, "clientX", { value: cx })
        Object.defineProperty(synthetic, "clientY", { value: cy })
        Object.defineProperty(synthetic, "dataTransfer", {
          value: { types: ["Files"], files },
        })
        el.dispatchEvent(synthetic)
      }
    })
  } catch {}
}

setupNativeDragDrop()

const rpc = (method, params = {}) => {
  if (isTauriHost) return invoke("bp_rpc", { method, params })
  return fetchJson("/api/bp-rpc", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ method, params }),
  })
}

window.blueprint = {
  platform: "desktop",
  transport: isTauriHost ? "tauri" : "http-debug-bridge",
  catalog: () => rpc("catalog"),
  graphPorts: (doc, subgraphId) => rpc("graph-ports", { doc, subgraphId }),
  planConnections: (doc, subgraphId, changes) => rpc("plan-connections", { doc, subgraphId, changes }),
  compatiblePins: (doc, subgraphId, origin) => rpc("compatible-pins", { doc, subgraphId, origin, side: origin.side }),
  layoutGraph: (doc, subgraphId, selectedIds, sizes) => rpc("layout-graph", { doc, subgraphId, selectedIds, sizes }),
  validate: (doc) => rpc("validate", { doc }),
  diagnose: (doc) => rpc("diagnose", { doc }),
  formatScript: (doc, options) => rpc("format-script", { doc, options }),
  inspectNode: (typeId, config, context) => rpc("inspect-node", { typeId, config, context }),
  plugins: () => rpc("plugins"),
  updatePluginPolicy: (patch) => rpc("update-plugin-policy", { patch }),
  reloadPlugins: () => rpc("reload-plugins"),
  openPluginDir: () => rpc("open-plugin-dir"),
  probeService: (kind, id, tabId) => rpc("probe-service", { kind, id, tabId }),
  loginProvider: (providerId, options) => rpc("login-provider", { providerId, options }),
  listModels: (providerId, authMode) => rpc("list-models", { providerId, authMode }),
  readMediaPreview: (tabId, filePath) => {
    if (isTauriHost) return invoke("bp_read_media_preview", { tabId, filePath })
    return fetchJson("/api/media-url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tabId, filePath }),
    })
  },
  readBinaryPreview: async (tabId, filePath) => {
    if (isTauriHost) {
      const buf = await invoke("bp_read_binary_preview", { tabId, filePath })
      return decodeFramedBinary(buf)
    }
    const qs = new URLSearchParams({ tabId: String(tabId || ""), p: String(filePath || "") })
    const res = await fetch("/api/binary-preview?" + qs.toString())
    if (!res.ok) return null
    return decodeFramedBinary(await res.arrayBuffer())
  },
  readMocapAsset: async (filename) => {
    let buf
    if (isTauriHost) {
      buf = await invoke("bp_read_mocap_asset", { filename })
    } else {
      const qs = new URLSearchParams({ filename: String(filename || "") })
      const res = await fetch("/api/mocap-asset?" + qs.toString())
      if (!res.ok) throw new Error("无法读取动捕资源：" + filename)
      buf = await res.arrayBuffer()
    }
    if (!(buf instanceof ArrayBuffer) || buf.byteLength === 0) {
      throw new Error("无法读取动捕资源：" + filename)
    }
    return { filename, bytes: new Uint8Array(buf) }
  },
  locations: () => rpc("locations"),
  open: (tabId) => rpc("open", { tabId }),
  openBlueprintPath: (tabId, filePath, fallbackDoc, sourceTabId) =>
    rpc("open-blueprint-path", { tabId, filePath, fallbackDoc, sourceTabId }),
  recentFiles: () => rpc("recent-files"),
  openRecent: (tabId, id) => rpc("open-recent", { tabId, id }),
  save: (tabId, doc, saveAs, options) => rpc("save", { tabId, doc, saveAs, options }),
  reloadTab: (tabId) => rpc("reload-tab", { tabId }),
  syncTabFiles: (tabIds) => rpc("sync-tab-files", { tabIds }),
  acknowledgeTabSync: (tabId, diskDigest, revision) =>
    rpc("acknowledge-tab-sync", { tabId, diskDigest, revision }),
  onDocumentChange: (handler) => subscribe("blueprint:document-change", handler),
  workspace: (tabId) => rpc("workspace", { tabId }),
  revealTabFile: (tabId) => rpc("reveal-tab-file", { tabId }),
  file: (tabId) => rpc("file", { tabId }),
  pickJson: (tabId, title) => rpc("pick-json", { tabId, title }),
  dropFiles: (tabId, files, options) => rpc("import-files", {
    tabId,
    files: (files ?? []).map((file) => ({
      filename: nativeFilePaths.get(file) || file?.path || "",
      name: file?.name || "",
    })),
    options,
  }),
  pickImportFiles: (tabId) => rpc("pick-import-files", { tabId }),
  forget: (tabId) => rpc("forget", { tabId }),
  settings: () => rpc("settings"),
  saveSettings: (patch) => rpc("save-settings", { patch }),
  loadDrafts: () => (isTauriHost ? invoke("bp_load_drafts") : fetchJson("/api/store/drafts")),
  saveDrafts: (payload) =>
    isTauriHost
      ? invoke("bp_save_drafts", { payload })
      : fetchJson("/api/store/drafts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload ?? null),
        }),
  runHistory: () => (isTauriHost ? invoke("bp_run_history") : fetchJson("/api/store/run-history")),
  recordRun: (entry) =>
    isTauriHost
      ? invoke("bp_record_run", { entry })
      : fetchJson("/api/store/run-history", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(entry ?? null),
        }),
  loadRunCache: (cacheKey) =>
    isTauriHost
      ? invoke("bp_load_run_cache", { cacheKey })
      : fetchJson("/api/store/run-cache?key=" + encodeURIComponent(String(cacheKey || ""))),
  saveRunCache: (cacheKey, payload) =>
    isTauriHost
      ? invoke("bp_save_run_cache", { cacheKey, payload })
      : fetchJson("/api/store/run-cache", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cacheKey, payload }),
        }),
  setDirtyState: (dirty) =>
    isTauriHost
      ? invoke("bp_set_dirty", { dirty: Boolean(dirty) })
      : fetchJson("/api/window/dirty", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ dirty: Boolean(dirty) }),
        }),
  allowClose: () =>
    isTauriHost
      ? invoke("bp_allow_close")
      : fetchJson("/api/window/allow-close", { method: "POST" }),
  hideToTray: () =>
    isTauriHost
      ? invoke("bp_hide_to_tray")
      : fetchJson("/api/window/hide-to-tray", { method: "POST" }),
  onBeforeClose: (handler) => {
    if (typeof handler !== "function") return
    subscribe("blueprint:before-close", (payload) => {
      const p = payload || {}
      handler(Number(p.runs || 0), Number(p.watchers || 0))
    })
  },
  run: (tabId, doc, id, singleNode, pinnedOutputs, trigger) =>
    rpc("run", { tabId, doc, id, singleNode, pinnedOutputs, trigger }),
  stop: (id) => rpc("stop", { id }),
  resume: (id, decision) => rpc("resume", { id, decision }),
  onEvent: (handler) => subscribe("blueprint:event", handler),
  onRenderModel3d: (handler) => subscribe("blueprint:render-model3d", handler),
  resolveRenderModel3d: (requestId, response) =>
    rpc("resolve-render-model3d", { requestId, response }),
  startWatch: (tabId, doc) => rpc("start-watch", { tabId, doc }),
  stopWatch: (tabId) => rpc("stop-watch", { tabId }),
  onTriggerEvent: (handler) => subscribe("blueprint:trigger", handler),
  liveTasks: () => rpc("live-tasks"),
  onLiveTasks: (handler) => subscribe("blueprint:live-tasks", handler),
  stopLiveTask: (taskId) => rpc("stop-live-task", { taskId }),
}
