"use strict"
const { app, BrowserWindow, Notification, dialog, ipcMain, Menu, Tray, safeStorage, shell } = require("electron")
const { stopRuns } = require("./stop-runs.cjs")
const fs = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")
const { randomUUID } = require("node:crypto")
const { Worker } = require("node:worker_threads")
const { compileDocument } = require("../core/document.cjs")
const { decompileBlueprintToScript, decompileBlueprintWithMap } = require("../sdk/bp-script.cjs")
const { filterChildEnv, isInsideDir } = require("../sdk/exec-safety.cjs")
const { MAX_GLOBAL_CONCURRENT_RUNS } = require("../sdk/triggers.cjs")
const { settingsWithEnv } = require("../host/services.cjs")
const { probeService, listProviderModels } = require("../host/probes.cjs")
const { createHttpMcpClient } = require("../host/mcp.cjs")
const { createStdioMcpClient } = require("../host/mcp-stdio.cjs")
const { buildCliProbeMap, buildCliModelReaderMap, getCliServiceByProvider } = require("../host/cli-services.cjs")
const { createTriggerStateStore, createTriggerWatcher } = require("../host/trigger-runner.cjs")
const { createPluginHost } = require("./plugin-host.cjs")
const { createDocuments } = require("./documents.cjs")
const { createBlueprintFileWatcher } = require("./file-watcher.cjs")
const { createSettingsStore } = require("./settings.cjs")
const { createDraftStore } = require("./drafts.cjs")
const { createRunHistoryStore } = require("./runs.cjs")
const { createRunCacheStore } = require("./run-cache.cjs")
const { importLocalFiles } = require("./import-files.cjs")
const { readPreviewBytes } = require("./media-preview.cjs")
const { reuseLegacyProfile, enforceSingleInstance } = require("./profile.cjs")
const { createDesktopLiveSync } = require("./live-sync.cjs")

const productName = app.name
const appIcon = path.join(__dirname, "../renderer/bp-studio.png")
reuseLegacyProfile(app)
const gotSingleInstanceLock = enforceSingleInstance(app, () => {
  if (window && !window.isDestroyed()) {
    if (window.isMinimized()) window.restore()
    showStudio()
  } else if (app.isReady()) {
    openWindow()
  }
})

let pluginDirs = []
const pluginHost = createPluginHost({
  getPluginDirs: () => pluginDirs,
  getPluginConfig: (id) => settings?.getRuntime().pluginConfigs?.[id] ?? {},
})
let registry = pluginHost.getRegistry()
let window
const runsByTab = new Map()
const runsById = new Map()
const pendingRenderRuns = new Map()
const watchersByTab = new Map()
let documents
let fileWatcher
let settings
let drafts
let runHistory
let runCache
let triggerState
let liveSync
let hasDirtyTabs = false
let closingConfirmed = false
let stoppingForExit = false
let tray

function showStudio() {
  window?.show()
  window?.focus()
}

function hideToTray() {
  if (!tray) {
    tray = new Tray(appIcon)
    tray.setToolTip(productName)
    tray.on("click", showStudio)
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: "打开 BP Studio", click: showStudio },
      { label: "退出 BP Studio", click: () => { showStudio(); app.quit() } },
    ]))
  }
  window.hide()
}

async function reloadExternalPlugins() {
  const trustPolicy = settings?.getRuntime().plugins ?? { allowExternal: false, trustedIds: [], disabledIds: [] }
  await pluginHost.reload(trustPolicy)
  registry = pluginHost.getRegistry()
}

function buildPluginStatus() {
  const policy = settings?.getRuntime().plugins ?? { allowExternal: false, trustedIds: [], disabledIds: [] }
  return pluginHost.buildStatus(policy)
}

function hasTabRuns(tabId) {
  return (runsByTab.get(tabId)?.size ?? 0) > 0
}

function clearRun(entry) {
  if (!entry) return
  const tabSet = runsByTab.get(entry.tabId)
  if (tabSet) {
    tabSet.delete(entry)
    if (!tabSet.size) runsByTab.delete(entry.tabId)
  }
  if (runsById.get(entry.id) === entry) runsById.delete(entry.id)
  for (const [reqId, owner] of [...pendingRenderRuns.entries()]) {
    if (owner === entry) pendingRenderRuns.delete(reqId)
  }
  liveSync?.publishRunEnd(entry.id)
  const watcher = watchersByTab.get(entry.tabId)
  if (watcher) queueMicrotask(() => { void watcher.notifyRunFinished(entry.id) })
  for (const [wTabId, otherWatcher] of watchersByTab.entries()) {
    if (wTabId !== entry.tabId && (otherWatcher.getPendingCount?.() ?? 0) > 0) {
      queueMicrotask(() => { void otherWatcher.notifyIdle() })
    }
  }
}

function stopAllWatchers() {
  for (const [tabId, watcher] of [...watchersByTab.entries()]) {
    watchersByTab.delete(tabId)
    liveSync?.publishWatchStopped(tabId)
    try { watcher.stop() } catch {}
  }
}

function sendTriggerEvent(payload) {
  if (window && !window.isDestroyed()) window.webContents.send("blueprint:trigger", payload)
}

function sendLiveTasks(payload) {
  if (window && !window.isDestroyed()) window.webContents.send("blueprint:live-tasks", payload)
}

function sendDocumentChange(payload) {
  if (window && !window.isDestroyed()) window.webContents.send("blueprint:document-change", payload)
}

function terminateAllRuns() {
  stopAllWatchers()
  for (const entry of [...runsById.values()]) {
    clearRun(entry)
    entry.worker.terminate()
  }
}

function api(name, action) {
  ipcMain.handle("blueprint:" + name, (event, ...args) => {
    if (event.sender !== window?.webContents || event.senderFrame !== window.webContents.mainFrame) {
      throw new Error("请求来源无效")
    }
    return action(...args)
  })
}

api("catalog", () => registry.catalog())
api("validate", async (graph) => (await pluginHost.compileDocument(graph, { allowMissingPlugins: true })).doc)
api("diagnose", (graph) => pluginHost.diagnose(graph))
api("format-script", async (graph, options) => {
  const { doc } = await pluginHost.compileDocument(graph, { allowMissingPlugins: true })
  const includeMeta = options?.includeMeta === true
  if (options?.withMap === true) return decompileBlueprintWithMap(doc, registry, { includeMeta })
  return decompileBlueprintToScript(doc, registry, { includeMeta })
})
api("inspect-node", (typeId, config, context) => pluginHost.inspectNode(typeId, config, context))
api("plugins", () => buildPluginStatus())
api("update-plugin-policy", async (patch) => {
  await settings.update({ plugins: patch })
  await reloadExternalPlugins()
  return { status: buildPluginStatus(), catalog: registry.catalog() }
})
api("reload-plugins", async () => {
  await reloadExternalPlugins()
  return { status: buildPluginStatus(), catalog: registry.catalog() }
})
api("open-plugin-dir", async () => {
  const target = pluginDirs[0]
  if (!target) return { ok: false, message: "未配置本地插件目录" }
  await fs.mkdir(target, { recursive: true })
  const err = await shell.openPath(target)
  if (err) return { ok: false, message: "无法打开插件目录：" + err }
  return { ok: true, path: target }
})
api("probe-service", (kind, id, tabId) => {
  const runtime = settings.getRuntime()
  if (kind === "plugin") {
    const raw = String(id || "")
    const sep = raw.indexOf(":")
    if (sep <= 0 || sep >= raw.length - 1) {
      return { ok: false, latencyMs: 0, message: "插件探测参数格式无效" }
    }
    const pluginId = raw.slice(0, sep)
    const probeId = raw.slice(sep + 1)
    const pluginConfig = runtime.pluginConfigs?.[pluginId] ?? {}
    return pluginHost.probePlugin(pluginId, probeId, pluginConfig)
  }
  const workspace = tabId ? documents.location(tabId).workspace : undefined
  return probeService({
    kind,
    id,
    settings: settingsWithEnv(runtime),
    cliProbes: buildCliProbeMap(),
    mcpClientFactory: (server) => server.transport === "stdio"
      ? createStdioMcpClient(server, { cwd: workspace, allowedEnvVars: runtime.security?.allowedExecEnvVars ?? [] })
      : createHttpMcpClient(server),
  })
})
api("login-provider", (providerId, options) => {
  const id = String(providerId || "").trim()
  const svc = getCliServiceByProvider(id)
  if (!svc || typeof svc.login !== "function") {
    return { ok: false, message: "服务「" + id + "」未注册本机 CLI 登录流程" }
  }
  const runtime = settings.getRuntime()
  const cliPath = options?.cliPath || runtime.providers?.[id]?.cliPath
  return svc.login({ ...options, ...(cliPath ? { cliPath } : {}) })
})
api("list-models", (providerId, authMode) => listProviderModels({
  providerId,
  authMode,
  settings: settingsWithEnv(settings.getRuntime()),
  cliModels: buildCliModelReaderMap(),
}))
const MEDIA_MIMES = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  avif: "image/avif",
  ico: "image/x-icon",
  tiff: "image/tiff",
  tif: "image/tiff",
  heic: "image/heic",
  heif: "image/heif",
}
const BINARY_PREVIEW_MIMES = {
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
const previewBytes = (tabId, filePath, maxMb, allowRegistered = false) =>
  readPreviewBytes(filePath, documents.location(tabId), path.join(os.tmpdir(), "bpstudio-artifacts"), maxMb, allowRegistered)

api("read-media-preview", async (tabId, filePath) => {
  const result = await previewBytes(tabId, filePath, 10)
  if (!result) return null
  const { target, bytes } = result
  const ext = path.extname(target).replace(/^\./, "").toLowerCase()
  const mime = MEDIA_MIMES[ext]
  if (!mime) return null
  return "data:" + mime + ";base64," + bytes.toString("base64")
})
api("read-binary-preview", async (tabId, filePath) => {
  const result = await previewBytes(tabId, filePath, 64, true)
  if (!result) return null
  const { target, bytes } = result
  const ext = path.extname(target).replace(/^\./, "").toLowerCase()
  const mime = BINARY_PREVIEW_MIMES[ext]
  if (!mime) return null
  return {
    name: path.basename(target),
    ext,
    mime,
    bytes: new Uint8Array(bytes),
  }
})
const MOCAP_ASSETS_DIR = path.join(__dirname, "../renderer/mocap")
const MOCAP_ALLOWED_FILES = new Set(["vision_wasm_internal.wasm", "pose_landmarker_full.task"])
api("read-mocap-asset", async (filename) => {
  const safe = typeof filename === "string" ? filename.trim() : ""
  if (!MOCAP_ALLOWED_FILES.has(safe)) throw new Error("未授权的动捕资源：" + safe)
  const target = path.join(MOCAP_ASSETS_DIR, safe)
  if (!isInsideDir(MOCAP_ASSETS_DIR, target)) throw new Error("动捕资源路径越界")
  const bytes = await fs.readFile(target)
  return { filename: safe, bytes: new Uint8Array(bytes) }
})
api("locations", () => documents.list())
api("open", (tabId) => documents.open(tabId))
api("open-blueprint-path", async (newTabId, filePath, fallbackDoc = null, sourceTabId = "") => {
  const raw = typeof filePath === "string" ? filePath.trim() : ""
  if (raw && raw.toLowerCase().endsWith(".bp.js")) {
    const roots = []
    if (sourceTabId) {
      const loc = documents.location(sourceTabId)
      if (loc.workspace) roots.push(loc.workspace)
      if (loc.file) roots.push(path.dirname(loc.file))
    }
    for (const [, entry] of documents.list()) {
      if (entry.workspace) roots.push(entry.workspace)
      if (entry.file) roots.push(path.dirname(entry.file))
    }
    const resolved = await fs.realpath(raw).catch(() => null)
    if (resolved) {
      const allowed = []
      for (const base of new Set(roots)) {
        const realBase = await fs.realpath(base).catch(() => null)
        if (realBase) allowed.push(realBase)
      }
      if (allowed.some((base) => isInsideDir(base, resolved))) {
        return documents.openPath(newTabId, resolved)
      }
    }
  }
  if (fallbackDoc && typeof fallbackDoc === "object") {
    const { doc } = await pluginHost.compileDocument(fallbackDoc, { allowMissingPlugins: true })
    return { tabId: newTabId, doc, dirty: true }
  }
  throw new Error("无法打开目标蓝图源文件：" + (raw || "未提供路径"))
})
api("recent-files", () => documents.recentFiles())
api("open-recent", (tabId, id) => documents.openRecent(tabId, id))
api("save", (tabId, graph, saveAs, options) => documents.save(tabId, graph, saveAs === true, options))
api("reload-tab", async (tabId) => {
  const res = await documents.reload(tabId)
  if (res?.ok) fileWatcher?.clearTabState(tabId)
  return res
})
api("sync-tab-files", (tabIds) => (fileWatcher ? fileWatcher.syncTabFiles(tabIds) : []))
api("acknowledge-tab-sync", (tabId, diskDigest, revision) => (fileWatcher ? fileWatcher.acknowledge(tabId, diskDigest, revision) : false))
api("workspace", (tabId) => documents.chooseWorkspace(tabId))
api("reveal-tab-file", (tabId) => documents.revealInFileManager(tabId, shell))
api("forget", (tabId) => {
  if (hasTabRuns(tabId)) throw new Error("请先停止此蓝图的运行")
  const watcher = watchersByTab.get(tabId)
  if (watcher) {
    watchersByTab.delete(tabId)
    watcher.stop()
  }
  return documents.forget(tabId)
})
api("file", async (tabId) => {
  const { workspace } = documents.location(tabId)
  const result = await dialog.showOpenDialog(window, { title: "选择输入文件", properties: ["openFile"], defaultPath: workspace })
  return result.canceled ? null : documents.registerFile(tabId, result.filePaths[0])
})
api("pick-json", async (tabId, title) => {
  const { workspace } = documents.location(tabId)
  const result = await dialog.showOpenDialog(window, {
    title: typeof title === "string" && title.trim() ? title : "导入 JSON 文件",
    properties: ["openFile"],
    defaultPath: workspace,
    filters: [{ name: "JSON", extensions: ["json"] }],
  })
  if (result.canceled) return null
  const file = result.filePaths[0]
  const data = JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""))
  return { name: path.parse(file).name, data }
})
api("import-files", (tabId, files, options) => importLocalFiles(tabId, files, registry, documents, options))
api("pick-import-files", async (tabId) => {
  const { workspace } = documents.location(tabId)
  const result = await dialog.showOpenDialog(window, {
    title: "导入文件", properties: ["openFile", "multiSelections"], defaultPath: workspace,
  })
  if (result.canceled) return null
  return importLocalFiles(tabId, result.filePaths.map((filename) => ({ filename })), registry, documents)
})
api("settings", () => settings.getPublic())
api("save-settings", (patch) => settings.update(patch))
api("load-drafts", () => drafts.load())
api("save-drafts", (payload) => drafts.save(payload))
api("run-history", () => runHistory.list())
api("record-run", (entry) => runHistory.record(entry))
api("load-run-cache", (cacheKey) => runCache.load(cacheKey))
api("save-run-cache", (cacheKey, payload) => runCache.save(cacheKey, payload))
api("set-dirty", (dirty) => { hasDirtyTabs = Boolean(dirty) })
api("hide-to-tray", hideToTray)
api("allow-close", async () => {
  if (stoppingForExit) return
  stoppingForExit = true
  try {
    stopAllWatchers()
    await stopRuns([...runsById.values()].map((entry) => entry.worker))
    closingConfirmed = true
    app.quit()
  } finally {
    stoppingForExit = false
  }
})
function launchRun(tabId, graph, id, singleNode, pinnedOutputs = null, trigger = null) {
  if (stoppingForExit || closingConfirmed) throw new Error("Studio 正在退出")
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)) throw new Error("运行 ID 无效")
  if (runsById.has(id)) throw new Error("运行 ID 已存在")
  if (runsById.size >= MAX_GLOBAL_CONCURRENT_RUNS) {
    throw new Error("同时运行的蓝图实例已达上限 (" + MAX_GLOBAL_CONCURRENT_RUNS + ")")
  }
  const { file, workspace, importedFiles } = documents.location(tabId)
  const { doc } = compileDocument(graph, registry)
  const runtimeSettings = settings.getRuntime()
  const { env: workerEnv } = filterChildEnv(process.env, runtimeSettings.security?.allowedExecEnvVars ?? [])
  const worker = new Worker(path.join(__dirname, "worker.cjs"), {
    workerData: {
      singleNode,
      pinnedOutputs,
      trigger,
      doc,
      id,
      workspace,
      importedFiles,
      artifactScope: { file, name: doc.name, id: tabId },
      pluginDirs,
      trustPolicy: runtimeSettings.plugins,
      waitForInit: true,
    },
    env: workerEnv,
  })
  worker.postMessage({ type: "init", settings: runtimeSettings })
  const entry = { id, worker, tabId }
  let tabSet = runsByTab.get(tabId)
  if (!tabSet) {
    tabSet = new Set()
    runsByTab.set(tabId, tabSet)
  }
  tabSet.add(entry)
  runsById.set(id, entry)
  const summary = trigger?.payload?.summary || trigger?.payload?.schedule || trigger?.label || (singleNode ? "单节点运行" : "")
  liveSync?.publishRunStart({ runId: id, tabId, doc, registry, file, workspace, summary })
  const send = (message) => {
    if (window && !window.isDestroyed()) window.webContents.send("blueprint:event", message)
  }
  worker.on("message", (message) => {
    if (message.type === "render-model3d-request") {
      if (window && !window.isDestroyed()) {
        pendingRenderRuns.set(message.requestId, entry)
        window.webContents.send("blueprint:render-model3d", {
          requestId: message.requestId,
          payload: message.payload,
        })
      } else {
        worker.postMessage({ type: "render-model3d-response", requestId: message.requestId, ok: false, error: "当前没有可用的渲染窗口" })
      }
      return
    }
    if (message.type === "finished") clearRun(entry)
    else liveSync?.publishRunEvent(id, message)
    if (message.type === "paused" && (!window || window.isDestroyed() || !window.isVisible() || !window.isFocused()) && Notification?.isSupported?.()) {
      try {
        const firstQuestion = message.questions?.[0]?.question
        const note = new Notification({
          title: message.reason === "question" ? "BP Studio · Agent 等待你的回复" : "BP Studio · 等待人工核查",
          body: firstQuestion || message.title || "点击返回 BP Studio 查看详情",
        })
        note.on("click", showStudio)
        note.show()
      } catch {}
    }
    send(message)
  })
  worker.on("error", (error) => {
    clearRun(entry)
    send({ runId: id, type: "finished", phase: "failed", message: error.message })
  })
  worker.on("exit", () => {
    if (runsById.get(id) !== entry) return
    clearRun(entry)
    send({
      runId: id,
      type: "finished",
      phase: entry.stopping ? "stopped" : "failed",
      message: entry.stopping ? "运行已停止" : "运行进程提前退出",
    })
  })
}
api("run", (tabId, graph, id, singleNode, pinnedOutputs = null, trigger = null) =>
  launchRun(tabId, graph, id, singleNode, pinnedOutputs, trigger))
api("start-watch", async (tabId, graph) => {
  if (stoppingForExit || closingConfirmed) throw new Error("Studio 正在退出")
  const existing = watchersByTab.get(tabId)
  if (existing) {
    watchersByTab.delete(tabId)
    existing.stop()
  }
  const { doc } = compileDocument(graph, registry)
  const loc = documents.location(tabId)
  const runtimeSettings = settings.getRuntime()
  liveSync?.publishWatchStart({ tabId, doc, registry, file: loc.file, workspace: loc.workspace })
  const watcher = createTriggerWatcher({
    doc,
    registry,
    watchKey: loc.file || tabId,
    workspace: loc.workspace,
    allowedDirs: runtimeSettings.security?.allowedExecDirs ?? [],
    allowedEnvVars: runtimeSettings.security?.allowedExecEnvVars ?? [],
    stateStore: triggerState,
    managedRuns: true,
    isBusy: () => runsById.size >= MAX_GLOBAL_CONCURRENT_RUNS,
    onStatus: (status) => {
      liveSync?.publishWatchStatus(tabId, status)
      sendTriggerEvent({ type: "status", tabId, status })
    },
    onLog: (message, level) => sendTriggerEvent({ type: "log", tabId, message, level }),
    onFire: async (event) => {
      if (stoppingForExit || closingConfirmed) return
      const runId = event.runId || randomUUID()
      const summary = event.payload?.summary || event.payload?.schedule || event.label
      launchRun(tabId, doc, runId, null, null, event)
      sendTriggerEvent({
        type: "fired",
        tabId,
        runId,
        nodeId: event.nodeId,
        label: event.label,
        kind: event.kind,
        firedAt: event.firedAt,
        summary,
      })
      if ((!window || window.isDestroyed() || !window.isVisible() || !window.isFocused()) && Notification?.isSupported?.()) {
        try {
          const note = new Notification({
            title: "BP Studio 自动触发 · " + (doc.name || "蓝图"),
            body: event.label + (summary ? " · " + summary : ""),
          })
          note.on("click", showStudio)
          note.show()
        } catch {}
      }
    },
  })
  watchersByTab.set(tabId, watcher)
  try {
    return await watcher.start()
  } catch (error) {
    watchersByTab.delete(tabId)
    liveSync?.publishWatchStopped(tabId)
    throw error
  }
})
function stopTabWatcher(tabId) {
  const watcher = watchersByTab.get(tabId)
  liveSync?.publishWatchStopped(tabId)
  if (!watcher) return { watching: false, triggers: [] }
  watchersByTab.delete(tabId)
  return watcher.stop()
}
async function stopRunById(id) {
  const entry = runsById.get(id)
  if (!entry) {
    if (window && !window.isDestroyed()) {
      window.webContents.send("blueprint:event", { runId: id, type: "finished", phase: "stopped", message: "运行已停止" })
    }
    return
  }
  entry.stopping = true
  await stopRuns([entry.worker])
}
api("stop-watch", (tabId) => stopTabWatcher(tabId))
api("stop", (id) => stopRunById(id))
api("live-tasks", () => (liveSync ? liveSync.listExternalTasks() : []))
api("stop-live-task", (taskId) => (liveSync ? liveSync.requestStopExternal(taskId) : false))
api("resume", (id, decision) => {
  const entry = runsById.get(id)
  if (entry && decision && typeof decision === "object") {
    entry.worker.postMessage({ type: "resume", ...decision })
  }
})
api("resolve-render-model3d", (requestId, response) => {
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
})

function openWindow() {
  hasDirtyTabs = false
  closingConfirmed = false
  window = new BrowserWindow({
    title: productName, icon: appIcon, width: 1450, height: 900, minWidth: 960, minHeight: 650,
    backgroundColor: "#14151b", show: false,
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true },
  })
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
  window.webContents.session.setPermissionRequestHandler((webContents, permission, callback, details) => {
    if (webContents === window?.webContents && permission === "media") {
      const types = Array.isArray(details?.mediaTypes) ? details.mediaTypes : null
      callback(!types || types.every((t) => t === "video"))
      return
    }
    callback(false)
  })
  window.webContents.session.setPermissionCheckHandler((webContents, permission, _origin, details) => {
    if (webContents === window?.webContents && permission === "media") {
      return !details?.mediaType || details.mediaType === "video"
    }
    return false
  })
  window.webContents.on("will-navigate", (event) => event.preventDefault())
  window.webContents.on("did-start-navigation", () => {
    fileWatcher?.resetNotifications()
    terminateAllRuns()
    hasDirtyTabs = false
  })
  window.webContents.on("render-process-gone", () => {
    fileWatcher?.resetNotifications()
    terminateAllRuns()
    hasDirtyTabs = false
  })
  window.once("ready-to-show", () => window?.show())
  window.on("focus", () => { void fileWatcher?.checkAll({ statOnly: false }); void liveSync?.refreshExternal() })
  window.on("show", () => { void fileWatcher?.checkAll({ statOnly: false }); void liveSync?.refreshExternal() })
  window.on("close", (event) => {
    if (closingConfirmed || window.webContents.isCrashed() || (!hasDirtyTabs && !runsById.size && !watchersByTab.size && !stoppingForExit)) return
    event.preventDefault()
    if (!stoppingForExit) {
      if (!window.isVisible()) showStudio()
      window.webContents.send("blueprint:before-close", runsById.size, watchersByTab.size)
    }
  })
  window.on("closed", () => {
    fileWatcher?.resetNotifications()
    window = null
    tray?.destroy()
    tray = null
    hasDirtyTabs = false
    closingConfirmed = false
    terminateAllRuns()
  })
  window.loadFile(path.join(__dirname, "../renderer/index.html"))
}

if (gotSingleInstanceLock) {
  app.whenReady().then(async () => {
    app.name = productName
    app.dock?.setIcon(appIcon)
    const userData = app.getPath("userData")
    pluginDirs = [
      path.join(userData, "plugins"),
      ...(process.env.BP_STUDIO_PLUGIN_DIRS ? process.env.BP_STUDIO_PLUGIN_DIRS.split(path.delimiter).filter(Boolean) : []),
    ]
    settings = createSettingsStore({
      file: path.join(userData, "service-settings.json"),
      safeStorage,
      getPluginSettingSchemas: () => registry.pluginSettingSchemas(),
    })
    drafts = createDraftStore({
      file: path.join(userData, "session-drafts.json"),
    })
    runHistory = createRunHistoryStore({
      file: path.join(userData, "run-history.json"),
    })
    runCache = createRunCacheStore({
      dir: path.join(userData, "run-caches"),
    })
    triggerState = createTriggerStateStore({
      file: path.join(userData, "trigger-state.json"),
    })
    await settings.restore()
    await reloadExternalPlugins()
    documents = createDocuments({
      file: path.join(userData, "blueprint-locations.json"),
      getRegistry: () => registry,
      openDialog: (options) => dialog.showOpenDialog(window, options),
      saveDialog: (options) => dialog.showSaveDialog(window, options),
    })
    await Promise.all([documents.restore(), runHistory.restore()])
    fileWatcher = createBlueprintFileWatcher({
      documents,
      onChange: sendDocumentChange,
      isActive: () => Boolean(window && !window.isDestroyed() && window.isVisible()),
    })
    liveSync = createDesktopLiveSync({
      onExternalTasks: sendLiveTasks,
      onRemoteStopRun: (runId) => stopRunById(runId),
      onRemoteStopWatch: (tabId) => {
        const status = stopTabWatcher(tabId)
        sendTriggerEvent({ type: "status", tabId, status })
      },
    })
    liveSync.start()
    if (process.platform !== "darwin") Menu.setApplicationMenu(null)
    openWindow()
    app.on("activate", () => { if (window) showStudio(); else openWindow() })
  })
  app.on("before-quit", () => {
    fileWatcher?.dispose()
    void liveSync?.dispose()
    void pluginHost.dispose()
  })
  app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit() })
}
