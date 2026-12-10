"use strict"
const { compileDocument } = require("../core/document.cjs")
const { diagnoseDocument } = require("../core/diagnostics.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { importFiles } = require("../host/file-import.cjs")
const { PROVIDER_PRESETS, normalizeSettings, mergeSettingsPatch, sanitizeSettingsForUI } = require("../host/providers.cjs")
const { probeService, listProviderModels } = require("../host/probes.cjs")
const { createScheduleTriggerDriver } = require("../host/schedule-watcher.cjs")
const {
  extractTriggerNodes,
  resolveTriggerConcurrency,
  createTriggerDispatcher,
  MAX_GLOBAL_CONCURRENT_RUNS,
} = require("../sdk/triggers.cjs")
const { IMAGE_EXTS } = require("../sdk/node.cjs")
const { compileBlueprintScript, decompileBlueprintToScript, decompileBlueprintWithMap } = require("../sdk/bp-script.cjs")
const { summarizeBlueprintPreview } = require("../sdk/preview.cjs")
const { pickFiles, safeName, download } = require("./files.js")
const { loadDrafts, saveDrafts, loadRecentFiles, recordRecentFile, loadRunCache, saveRunCache } = require("./drafts.js")
const { createWebLiveSync } = require("./live-sync.js")

const registry = createRegistry()
const validate = (graph) => compileDocument(graph, registry, { allowMissingPlugins: true }).doc
const buildWebPluginStatus = () => {
  const catalog = registry.catalog()
  return {
    platform: "web",
    sdkVersion: catalog.sdkVersion,
    pluginDirs: [],
    policy: settingsState.plugins,
    builtin: catalog.plugins.filter((p) => p.source === "builtin"),
    external: [],
    errors: catalog.pluginErrors,
  }
}
const tabFiles = new Map()
const tabWorkspaces = new Map()
const generatedFiles = new Map()
const tabMediaUrls = new Map()
const locationKey = "blueprint-browser.files.v1"
const settingsKey = "blueprint-browser.settings.v1"
const historyKey = "blueprint-browser.runs.v1"
let locations = new Map()
try { locations = new Map(JSON.parse(localStorage.getItem(locationKey)) ?? []) } catch {}
let settingsState = normalizeSettings()
try { settingsState = normalizeSettings(JSON.parse(localStorage.getItem(settingsKey))) } catch {}
let historyList = []
try { historyList = JSON.parse(localStorage.getItem(historyKey)) ?? [] } catch {}
const listeners = new Set()
const renderModel3dListeners = new Set()
const triggerListeners = new Set()
const liveTaskListeners = new Set()
const runsByTab = new Map()
const runsById = new Map()
const pendingRenderRuns = new Map()
const watchersByTab = new Map()
let dirtyGuard = false

function stopWebRunById(id) {
  const entry = runsById.get(id)
  if (!entry) return
  entry.worker.postMessage("cancel")
  if (!entry.stopTimer) {
    entry.stopTimer = setTimeout(() => {
      if (runsById.get(id) === entry) {
        finish(entry, { runId: id, type: "finished", phase: "stopped", message: "运行已强制停止" })
      }
    }, 1500)
  }
}

function stopWebWatchByTab(tabId) {
  const watcher = watchersByTab.get(tabId)
  liveSync.publishWatchStopped(tabId)
  if (!watcher) return { watching: false, triggers: [] }
  watchersByTab.delete(tabId)
  return watcher.stop()
}

const liveSync = createWebLiveSync({
  onExternalTasks: (tasks) => {
    for (const listener of liveTaskListeners) listener(tasks)
  },
  onRemoteStopRun: (runId) => stopWebRunById(runId),
  onRemoteStopWatch: (tabId) => {
    const status = stopWebWatchByTab(tabId)
    emitTrigger({ type: "status", tabId, status })
  },
})

window.addEventListener("beforeunload", (event) => {
  if (!dirtyGuard && !runsById.size && !watchersByTab.size) return
  event.preventDefault()
  event.returnValue = ""
})

function remember(id, entry) {
  if (entry) locations.set(id, entry)
  else locations.delete(id)
  try { localStorage.setItem(locationKey, JSON.stringify([...locations])) } catch {}
}

function openBlueprintFile(id, file, payload) {
  const fingerprint = JSON.stringify([file.name, file.size, file.lastModified])
  return openKnownBlueprint(id, { id: fingerprint, file: file.name, fingerprint, doc: validate(payload) })
}

async function openKnownBlueprint(id, recent, keepCached = false) {
  const { id: recentId, file, fingerprint, doc } = recent
  const match = [...locations].find(([, entry]) => entry.recentId === recentId
    || (fingerprint && entry.fingerprint === fingerprint))
  if (match) {
    const [tabId, entry] = match
    if (!entry.recentId) remember(tabId, { ...entry, recentId })
    await recordRecentFile(recent, { keepCached: true })
    return { tabId, doc, ...entry, alreadyOpen: true }
  }
  const entry = { ...locations.get(id), file, fingerprint, recentId }
  remember(id, entry)
  await recordRecentFile(recent, { keepCached })
  return { tabId: id, doc, ...entry }
}

function registerFile(id, file) {
  if (!tabFiles.has(id)) tabFiles.set(id, new Map())
  const picked = tabFiles.get(id)
  const workspace = tabWorkspaces.get(id)
  const extension = file.name.lastIndexOf(".")
  const stem = extension > 0 ? file.name.slice(0, extension) : file.name
  const ending = extension > 0 ? file.name.slice(extension) : ""
  let key = file.name
  for (let index = 2; picked.has(key) || workspace?.has(key); index++) {
    if ((picked.get(key) ?? workspace?.get(key)) === file) return key
    key = stem + " (" + index + ")" + ending
  }
  picked.set(key, file)
  return key
}

function importBrowserFiles(id, files, options = {}) {
  return importFiles(files, registry, {
    openBlueprint: (file, _text, payload) => openBlueprintFile(crypto.randomUUID(), file, payload),
    registerFile: (file) => registerFile(id, file),
    target: options?.target ?? null,
  })
}

function emitTrigger(payload) {
  for (const listener of triggerListeners) listener(payload)
}

function hasTabRuns(tabId) {
  return (runsByTab.get(tabId)?.size ?? 0) > 0
}

function finish(entry, event) {
  if (entry.stopTimer) {
    clearTimeout(entry.stopTimer)
    entry.stopTimer = null
  }
  const tabSet = runsByTab.get(entry.tabId)
  if (tabSet) {
    tabSet.delete(entry)
    if (!tabSet.size) runsByTab.delete(entry.tabId)
  }
  if (runsById.get(entry.id) === entry) runsById.delete(entry.id)
  for (const [reqId, owner] of [...pendingRenderRuns.entries()]) {
    if (owner === entry) pendingRenderRuns.delete(reqId)
  }
  entry.worker.terminate()
  liveSync.publishRunEnd(entry.id)
  for (const listener of listeners) listener(event)
  watchersByTab.get(entry.tabId)?.notifyRunFinished?.(entry.id)
  for (const [wTabId, otherWatcher] of watchersByTab.entries()) {
    if (wTabId !== entry.tabId && (otherWatcher.getPendingCount?.() ?? 0) > 0) {
      queueMicrotask(() => { void otherWatcher.notifyIdle?.() })
    }
  }
}

function startWebRun(tabId, graph, id, singleNode, pinnedOutputs = null, trigger = null) {
  if (runsById.has(id)) throw new Error("运行 ID 已存在")
  if (runsById.size >= MAX_GLOBAL_CONCURRENT_RUNS) {
    throw new Error("同时运行的蓝图实例已达上限 (" + MAX_GLOBAL_CONCURRENT_RUNS + ")")
  }
  const doc = compileDocument(graph, registry).doc
  const worker = new Worker(new URL("browser-worker.js", document.baseURI))
  const entry = { id, worker, tabId, stopTimer: null }
  let tabSet = runsByTab.get(tabId)
  if (!tabSet) {
    tabSet = new Set()
    runsByTab.set(tabId, tabSet)
  }
  tabSet.add(entry)
  runsById.set(id, entry)
  const loc = locations.get(tabId) ?? {}
  const summary = trigger?.payload?.summary || trigger?.payload?.schedule || trigger?.label || (singleNode ? "单节点运行" : "")
  liveSync.publishRunStart({ runId: id, tabId, doc, registry, file: loc.file || "", workspace: loc.workspace || "", summary })
  worker.onmessage = ({ data: event }) => {
    if (runsById.get(id) !== entry) return
    if (event.type === "render-model3d-request") {
      if (renderModel3dListeners.size > 0) {
        pendingRenderRuns.set(event.requestId, entry)
        for (const handler of renderModel3dListeners) handler({ requestId: event.requestId, payload: event.payload })
      } else {
        worker.postMessage({ type: "render-model3d-response", requestId: event.requestId, ok: false, error: "当前浏览器界面未注册 3D 离屏渲染处理器" })
      }
      return
    }
    if (event.type === "artifact") download(event.name, event.data, event.mime)
    else if (event.type === "generated-file") {
      const file = new Blob([event.bytes], { type: event.mime })
      if (!generatedFiles.has(tabId)) generatedFiles.set(tabId, new Map())
      generatedFiles.get(tabId).set(event.path, file)
      if (event.image) {
        if (!tabMediaUrls.has(tabId)) tabMediaUrls.set(tabId, new Map())
        const urls = tabMediaUrls.get(tabId)
        const previous = urls.get(event.path)
        if (previous) URL.revokeObjectURL(previous)
        urls.set(event.path, URL.createObjectURL(file))
      }
    } else if (event.type === "finished") finish(entry, event)
    else {
      liveSync.publishRunEvent(id, event)
      for (const listener of listeners) listener(event)
    }
  }
  worker.onerror = (error) => {
    if (runsById.get(id) === entry) finish(entry, { runId: id, type: "finished", phase: "failed", message: error.message || "运行进程提前退出" })
  }
  const files = new Map([...(tabWorkspaces.get(tabId) ?? []), ...(tabFiles.get(tabId) ?? [])])
  const hasPinned = Boolean(pinnedOutputs && typeof pinnedOutputs === "object" && Object.keys(pinnedOutputs).length > 0)
  if (singleNode || hasPinned) {
    for (const [key, file] of generatedFiles.get(tabId) ?? []) files.set(key, file)
  }
  worker.postMessage({ id, tabId, doc, singleNode, pinnedOutputs, trigger, files: [...files], settings: settingsState })
}

const webScheduleDriver = createScheduleTriggerDriver()

function createWebWatcher(tabId, doc) {
  const specs = extractTriggerNodes(doc, registry)
  if (!specs.length) throw new Error("当前蓝图没有配置触发器节点（如 Git 分支触发或定时触发）")
  const scheduleSpecs = specs.filter((item) => item.kind === "schedule")
  if (!scheduleSpecs.length) {
    const unsupported = [...new Set(specs.map((item) => item.label || item.kind))].join("、")
    throw new Error("当前触发器（" + unsupported + "）仅支持在桌面版或 CLI 环境中后台监听，Web 端仅支持定时触发器（也可点击「运行」或节点内「手动测试此触发器」体验）")
  }
  const timers = new Set()
  const idleDetails = new Map()
  const abort = new AbortController()
  let active = true
  const statuses = new Map(specs.map((item) => {
    const policy = resolveTriggerConcurrency(item)
    return [item.nodeId, {
      nodeId: item.nodeId,
      typeId: item.typeId,
      kind: item.kind,
      label: item.label,
      state: item.kind === "schedule" ? "watching" : "error",
      detail: item.kind === "schedule" ? "已开启定时监听" : "触发器（" + item.kind + "）仅支持桌面版/CLI",
      lastCheckAt: null,
      lastFiredAt: null,
      fireCount: 0,
      activeCount: 0,
      pendingCount: 0,
      maxConcurrency: policy.maxConcurrency,
      concurrencyMode: policy.mode,
      error: item.kind === "schedule" ? null : "Web 版不支持此触发器类型的后台监听",
    }]
  }))
  const getStatus = () => ({ watching: active, triggers: [...statuses.values()].map((item) => ({ ...item })) })
  const loc = locations.get(tabId) ?? {}
  liveSync.publishWatchStart({ tabId, doc, registry, file: loc.file || "", workspace: loc.workspace || "" })
  const pushStatus = () => {
    const st = getStatus()
    liveSync.publishWatchStatus(tabId, st)
    emitTrigger({ type: "status", tabId, status: st })
  }
  const dispatcher = createTriggerDispatcher({
    specs: scheduleSpecs,
    managedRuns: true,
    isBusy: () => runsById.size >= MAX_GLOBAL_CONCURRENT_RUNS,
    isActive: () => active,
    nowFn: () => new Date(),
    onLaunch: (item, firedEvent) => {
      const st = statuses.get(item.nodeId)
      if (st) {
        st.fireCount += 1
        st.lastFiredAt = firedEvent.firedAt
        st.error = null
      }
    },
    onFire: (event) => {
      if (!active) return
      const runId = event.runId || crypto.randomUUID()
      const summary = event.payload?.summary || event.payload?.schedule || event.label
      startWebRun(tabId, doc, runId, null, null, event)
      emitTrigger({ type: "fired", tabId, runId, nodeId: event.nodeId, label: event.label, kind: event.kind, firedAt: event.firedAt, summary })
    },
    onStatus: (nodeId, patch) => {
      const st = statuses.get(nodeId)
      if (!st || !patch) return
      const { _restoredIdle, ...rest } = patch
      if (_restoredIdle && rest.detail === undefined) {
        rest.detail = idleDetails.get(nodeId) || "已开启定时监听"
      }
      Object.assign(st, rest)
      pushStatus()
    },
    onLog: (nodeId, message, level) => {
      const item = scheduleSpecs.find((s) => s.nodeId === nodeId)
      emitTrigger({ type: "log", tabId, message: "[" + (item?.label || nodeId) + "] " + message, level })
    },
  })
  for (const item of scheduleSpecs) {
    webScheduleDriver(item, {
      signal: abort.signal,
      nowFn: () => new Date(),
      addTimer: (timer) => timers.add(timer),
      updateStatus: (patch) => {
        const st = statuses.get(item.nodeId)
        if (!st || !patch) return
        if (typeof patch.detail === "string" && patch.detail && patch.state !== "error") {
          idleDetails.set(item.nodeId, patch.detail)
        }
        Object.assign(st, patch)
        pushStatus()
      },
      fire: (payload) => { void dispatcher.dispatch(item, payload) },
    })
  }
  pushStatus()
  return {
    getStatus,
    notifyIdle: () => dispatcher.drain(),
    notifyRunFinished: (runId) => dispatcher.notifyRunFinished(runId),
    getPendingCount: () => dispatcher.getPendingCount(),
    stop() {
      active = false
      abort.abort()
      for (const timer of timers) clearInterval(timer)
      timers.clear()
      dispatcher.clear()
      idleDetails.clear()
      for (const st of statuses.values()) {
        st.state = "idle"
        st.detail = "已停止监听"
        st.activeCount = 0
        st.pendingCount = 0
      }
      pushStatus()
      return getStatus()
    },
  }
}

window.blueprint = {
  platform: "web",
  catalog: () => registry.catalog(),
  validate,
  diagnose: (graph) => diagnoseDocument(graph, registry),
  formatScript: (graph, options) => {
    const doc = validate(graph)
    const includeMeta = options?.includeMeta === true
    if (options?.withMap === true) return decompileBlueprintWithMap(doc, registry, { includeMeta })
    return decompileBlueprintToScript(doc, registry, { includeMeta })
  },
  inspectNode: (typeId, config, context) => registry.inspectNode(typeId, config, context),
  plugins: () => buildWebPluginStatus(),
  updatePluginPolicy(patch) {
    settingsState = mergeSettingsPatch(settingsState, { plugins: patch })
    try { localStorage.setItem(settingsKey, JSON.stringify(settingsState)) } catch {}
    return { status: buildWebPluginStatus(), catalog: registry.catalog() }
  },
  reloadPlugins: () => ({ status: buildWebPluginStatus(), catalog: registry.catalog() }),
  openPluginDir: async () => ({
    ok: false,
    message: "Web 浏览器受安全沙箱限制无法打开本地插件目录，请使用桌面版管理本地扩展。",
  }),
  probeService: (kind, id) => probeService({ kind, id, settings: settingsState }),
  async loginProvider(providerId) {
    const preset = PROVIDER_PRESETS[providerId]
    return {
      ok: false,
      message: preset?.cliAuth?.webUnsupportedMsg || "CLI 订阅账号登录仅支持在桌面版或 CLI 中使用，Web 版请切换为 API Key 模式。",
    }
  },
  listModels: (providerId, authMode) => listProviderModels({ providerId, authMode, settings: settingsState }),
  async readMediaPreview(tabId, filePath) {
    if (typeof filePath !== "string" || !filePath.trim()) return null
    const key = filePath.replace(/\\/g, "/")
    const cached = tabMediaUrls.get(tabId)?.get(key)
    if (cached) return cached
    const file = tabFiles.get(tabId)?.get(key) ?? tabWorkspaces.get(tabId)?.get(key)
    if (!file || file.size > 10 * 1024 * 1024) return null
    const ext = key.includes(".") ? key.split(".").pop().toLowerCase() : ""
    if (!IMAGE_EXTS.includes(ext) && !(typeof file.type === "string" && file.type.startsWith("image/"))) return null
    const url = URL.createObjectURL(file)
    if (!tabMediaUrls.has(tabId)) tabMediaUrls.set(tabId, new Map())
    tabMediaUrls.get(tabId).set(key, url)
    return url
  },
  async readBinaryPreview(tabId, filePath) {
    if (typeof filePath !== "string" || !filePath.trim()) return null
    const binaryMimes = {
      glb: "model/gltf-binary",
      gltf: "model/gltf+json",
      fbx: "application/octet-stream",
      obj: "text/plain",
      bvh: "text/plain",
      skel: "application/octet-stream",
      atlas: "text/plain",
      txt: "text/plain",
      json: "application/json",
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      webp: "image/webp",
    }
    const rawKey = filePath.replace(/\\/g, "/").trim()
    const cleanKey = rawKey.replace(/^\.\/+/, "")
    const lookup = (map) => map?.get(rawKey) ?? map?.get(cleanKey) ?? null
    let file = lookup(generatedFiles.get(tabId)) ?? lookup(tabFiles.get(tabId)) ?? lookup(tabWorkspaces.get(tabId))
    if (!file && !cleanKey.includes("/")) {
      const matches = [...(tabFiles.get(tabId) ?? []), ...(tabWorkspaces.get(tabId) ?? []), ...(generatedFiles.get(tabId) ?? [])]
        .filter(([k]) => k.split("/").pop() === cleanKey)
      if (matches.length === 1) file = matches[0][1]
    }
    if (!file || file.size > 64 * 1024 * 1024) return null
    const name = cleanKey.split("/").pop() || cleanKey
    const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : ""
    const mime = binaryMimes[ext]
    if (!mime) return null
    const bytes = new Uint8Array(await file.arrayBuffer())
    return { name, ext, mime, bytes }
  },
  async readMocapAsset(filename) {
    const allowed = new Set(["vision_wasm_internal.wasm", "pose_landmarker_full.task"])
    const safe = typeof filename === "string" ? filename.trim() : ""
    if (!allowed.has(safe)) throw new Error("未授权的动捕资源：" + safe)
    const response = await fetch("mocap/" + safe)
    if (!response.ok) throw new Error("无法加载离线动捕资源：" + safe + " (" + response.status + ")")
    return { filename: safe, bytes: new Uint8Array(await response.arrayBuffer()) }
  },
  locations: () => [...locations].map(([id, { workspace: _workspace, ...entry }]) => [id, entry]),
  async open(id) {
    const [file] = await pickFiles({ accept: ".bp.js,.js,text/javascript,application/javascript" })
    if (!file) return null
    const source = (await file.text()).replace(/^\uFEFF/, "")
    return openBlueprintFile(id, file, compileBlueprintScript(source, registry, { allowMissingPlugins: true }))
  },
  async openBlueprintPath(newTabId, filePath, fallbackDoc = null, sourceTabId = "") {
    const key = String(filePath || "").replace(/\\/g, "/").replace(/^\.\/?/, "")
    if (key) {
      const file = (sourceTabId ? (tabWorkspaces.get(sourceTabId)?.get(key) ?? tabFiles.get(sourceTabId)?.get(key)) : null)
        ?? [...tabWorkspaces.values()].map((m) => m.get(key)).find(Boolean)
        ?? [...tabFiles.values()].map((m) => m.get(key)).find(Boolean)
      if (file) {
        const source = (await file.text()).replace(/^\uFEFF/, "")
        return openBlueprintFile(newTabId, file, compileBlueprintScript(source, registry, { allowMissingPlugins: true }))
      }
    }
    if (fallbackDoc && typeof fallbackDoc === "object") {
      const doc = validate(fallbackDoc)
      const label = key ? key.split("/").pop() : ((doc.name || "蓝图") + ".bp.js")
      return { tabId: newTabId, doc, file: label, dirty: true }
    }
    throw new Error("找不到该蓝图源文件：" + (key || "未提供路径"))
  },
  async recentFiles() {
    return (await loadRecentFiles()).map(({ id, file, doc, updatedAt }) => ({
      id,
      name: file,
      detail: "浏览器缓存的蓝图副本",
      updatedAt: updatedAt ?? null,
      preview: summarizeBlueprintPreview(doc, registry),
    }))
  },
  async openRecent(id, recentId) {
    const recent = (await loadRecentFiles()).find((entry) => entry.id === recentId)
    if (!recent) throw new Error("找不到此蓝图的浏览器缓存，请重新打开文件")
    return openKnownBlueprint(id, { ...recent, doc: validate(recent.doc) }, true)
  },
  dropFiles: importBrowserFiles,
  async pickImportFiles(id) {
    const files = await pickFiles({ multiple: true })
    return files.length ? importBrowserFiles(id, files) : null
  },
  async pickJson() {
    const [file] = await pickFiles({ accept: ".json" })
    if (!file) return null
    const data = JSON.parse((await file.text()).replace(/^\uFEFF/, ""))
    return { name: file.name.replace(/\.json$/i, ""), data }
  },
  async save(id, graph, saveAs, _options) {
    const doc = validate(graph)
    const previous = locations.get(id) ?? {}
    const defaultFile = safeName(doc.name || "蓝图") + ".bp.js"
    let file = previous.file && previous.file.toLowerCase().endsWith(".bp.js") ? previous.file : defaultFile
    if (saveAs) {
      const value = window.prompt("另存为文件名", file)?.trim()
      if (!value) return null
      file = safeName(value)
      if (!file.toLowerCase().endsWith(".bp.js")) file = file.replace(/\.js$/i, "") + ".bp.js"
    }
    const scriptText = decompileBlueprintToScript(doc, registry, { includeMeta: true })
    download(file, scriptText, "text/javascript;charset=utf-8")
    const recentId = (!saveAs && (previous.recentId || previous.fingerprint)) || crypto.randomUUID()
    const next = { ...previous, file, recentId }
    if (saveAs) delete next.fingerprint
    remember(id, next)
    await recordRecentFile({ id: recentId, file, fingerprint: next.fingerprint, doc }, { promote: saveAs || !previous.file })
    return { ...next, doc }
  },
  async reloadTab() {
    return {
      ok: false,
      kind: "unsupported",
      message: "Web 浏览器受安全沙箱限制无法直接监听或重载本地磁盘文件，请重新打开该 .bp.js 文件。",
    }
  },
  async syncTabFiles() {
    return []
  },
  async acknowledgeTabSync() {
    return false
  },
  onDocumentChange() {},
  async workspace(id) {
    const files = await pickFiles({ directory: true })
    if (!files.length) return null
    const name = files[0].webkitRelativePath.split("/")[0] || "浏览器文件夹"
    const previews = tabMediaUrls.get(id)
    if (previews) {
      for (const key of tabWorkspaces.get(id)?.keys() ?? []) {
        const url = previews.get(key)
        if (!url || tabFiles.get(id)?.has(key)) continue
        URL.revokeObjectURL(url)
        previews.delete(key)
      }
    }
    tabWorkspaces.set(id, new Map(files.map((file) => [file.webkitRelativePath.split("/").slice(1).join("/") || file.name, file])))
    remember(id, { ...locations.get(id), workspace: name })
    return name
  },
  async revealTabFile() {
    return {
      ok: false,
      message: "Web 浏览器受安全沙箱限制无法直接打开系统文件管理器，请使用桌面版。",
    }
  },
  async file(id) {
    const [file] = await pickFiles()
    if (!file) return null
    return registerFile(id, file)
  },
  forget(id) {
    if (hasTabRuns(id)) throw new Error("请先停止此蓝图的运行")
    const watcher = watchersByTab.get(id)
    if (watcher) {
      watchersByTab.delete(id)
      watcher.stop()
    }
    generatedFiles.delete(id)
    tabFiles.delete(id)
    tabWorkspaces.delete(id)
    for (const url of tabMediaUrls.get(id)?.values() ?? []) URL.revokeObjectURL(url)
    tabMediaUrls.delete(id)
    remember(id, null)
  },
  settings: () => sanitizeSettingsForUI(settingsState, {}, { pluginSettingSchemas: registry.pluginSettingSchemas() }),
  saveSettings(patch) {
    settingsState = mergeSettingsPatch(settingsState, patch)
    try { localStorage.setItem(settingsKey, JSON.stringify(settingsState)) } catch {}
    return sanitizeSettingsForUI(settingsState, {}, { pluginSettingSchemas: registry.pluginSettingSchemas() })
  },
  loadDrafts,
  saveDrafts,
  runHistory: () => historyList.slice(),
  recordRun(entry) {
    historyList = [entry, ...historyList.filter((item) => item.runId !== entry.runId)].slice(0, 30)
    try { localStorage.setItem(historyKey, JSON.stringify(historyList)) } catch {}
    return historyList.slice()
  },
  loadRunCache,
  saveRunCache,
  setDirtyState(dirty) { dirtyGuard = Boolean(dirty) },
  allowClose() {},
  hideToTray() {},
  onBeforeClose() {},
  run(tabId, graph, id, singleNode, pinnedOutputs = null, trigger = null) {
    startWebRun(tabId, graph, id, singleNode, pinnedOutputs, trigger)
  },
  stop(id) {
    stopWebRunById(id)
  },
  resume(id, decision) {
    const entry = runsById.get(id)
    if (entry && decision && typeof decision === "object") {
      entry.worker.postMessage({ type: "resume", ...decision })
    }
  },
  onEvent(handler) { listeners.add(handler) },
  onRenderModel3d(handler) { renderModel3dListeners.add(handler) },
  resolveRenderModel3d(requestId, response) {
    const entry = pendingRenderRuns.get(requestId)
    if (!entry) return
    pendingRenderRuns.delete(requestId)
    if (runsById.get(entry.id) !== entry) return
    entry.worker.postMessage({
      type: "render-model3d-response",
      requestId,
      ok: Boolean(response?.ok),
      result: response?.result ?? null,
      error: response?.error ? String(response.error) : "",
    })
  },
  async startWatch(tabId, graph) {
    const existing = watchersByTab.get(tabId)
    if (existing) {
      watchersByTab.delete(tabId)
      existing.stop()
    }
    const { doc } = compileDocument(graph, registry)
    const watcher = createWebWatcher(tabId, doc)
    watchersByTab.set(tabId, watcher)
    return watcher.getStatus()
  },
  stopWatch(tabId) {
    return stopWebWatchByTab(tabId)
  },
  onTriggerEvent(handler) { triggerListeners.add(handler) },
  liveTasks: () => liveSync.listExternalTasks(),
  onLiveTasks(handler) { liveTaskListeners.add(handler) },
  stopLiveTask: (taskId) => liveSync.requestStopExternal(taskId),
}
