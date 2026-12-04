"use strict"
const { app, BrowserWindow, dialog, ipcMain, Menu, Tray, safeStorage, shell } = require("electron")
const { stopRuns } = require("./stop-runs.cjs")
const fs = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")
const { Worker } = require("node:worker_threads")
const { createRegistry } = require("../host/bootstrap.cjs")
const { loadExternalPlugins } = require("../host/plugin-loader.cjs")
const { compileDocument } = require("../core/document.cjs")
const { diagnoseDocument } = require("../core/diagnostics.cjs")
const { settingsWithEnv } = require("../host/services.cjs")
const { probeService, listProviderModels } = require("../host/probes.cjs")
const { createHttpMcpClient } = require("../host/mcp.cjs")
const { createStdioMcpClient } = require("../host/mcp-stdio.cjs")
const { checkCodexCliStatus, loginCodexCli, readCodexCachedModels } = require("../host/codex-cli.cjs")
const { checkAntigravityCliStatus, loginAntigravityCli, readAntigravitySettingsModels } = require("../host/antigravity-cli.cjs")
const { createDocuments } = require("./documents.cjs")
const { createSettingsStore } = require("./settings.cjs")
const { createDraftStore } = require("./drafts.cjs")
const { createRunHistoryStore } = require("./runs.cjs")
const { createRunCacheStore } = require("./run-cache.cjs")
const { importLocalFiles } = require("./import-files.cjs")
const { readPreviewBytes } = require("./media-preview.cjs")
const { reuseLegacyProfile } = require("./profile.cjs")

const productName = app.name
const appIcon = path.join(__dirname, "../renderer/bp-studio.png")
reuseLegacyProfile(app)

let registry = createRegistry()
let pluginDirs = []
let externalReport = { plugins: [], errors: [], entries: [] }
let window
const runsByTab = new Map()
const runsById = new Map()
let documents
let settings
let drafts
let runHistory
let runCache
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

function reloadExternalPlugins(reload = false) {
  const trustPolicy = settings?.getRuntime().plugins ?? { allowExternal: false, trustedIds: [], disabledIds: [] }
  externalReport = loadExternalPlugins(pluginDirs, { target: "desktop", trustPolicy, reload })
  registry = createRegistry(externalReport.plugins, {
    isolateExternal: true,
    pluginErrors: externalReport.errors,
  })
}

function buildPluginStatus() {
  const catalog = registry.catalog()
  const policy = settings?.getRuntime().plugins ?? { allowExternal: false, trustedIds: [], disabledIds: [] }
  return {
    platform: "desktop",
    sdkVersion: catalog.sdkVersion,
    pluginDirs: [...pluginDirs],
    policy,
    builtin: catalog.plugins.filter((p) => p.source === "builtin"),
    external: externalReport.entries.map(({ entryFile: _entryFile, ...rest }) => rest),
    errors: catalog.pluginErrors,
  }
}

function clearRun(entry) {
  if (!entry) return
  if (runsByTab.get(entry.tabId) === entry) runsByTab.delete(entry.tabId)
  if (runsById.get(entry.id) === entry) runsById.delete(entry.id)
}

function terminateAllRuns() {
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
api("validate", (graph) => compileDocument(graph, registry, { allowMissingPlugins: true }).doc)
api("diagnose", (graph) => diagnoseDocument(graph, registry))
api("inspect-node", (typeId, config, context) => registry.inspectNode(typeId, config, context))
api("plugins", () => buildPluginStatus())
api("update-plugin-policy", async (patch) => {
  await settings.update({ plugins: patch })
  reloadExternalPlugins(true)
  return { status: buildPluginStatus(), catalog: registry.catalog() }
})
api("reload-plugins", () => {
  reloadExternalPlugins(true)
  return { status: buildPluginStatus(), catalog: registry.catalog() }
})
api("open-plugin-dir", async () => {
  const target = pluginDirs[0]
  if (!target) return false
  await fs.mkdir(target, { recursive: true })
  await shell.openPath(target)
  return true
})
api("probe-service", (kind, id, tabId) => {
  const workspace = tabId ? documents.location(tabId).workspace : undefined
  return probeService({
    kind,
    id,
    settings: settingsWithEnv(settings.getRuntime()),
    codexCliProbe: checkCodexCliStatus,
    antigravityCliProbe: checkAntigravityCliStatus,
    mcpClientFactory: (server) => server.transport === "stdio"
      ? createStdioMcpClient(server, { cwd: workspace })
      : createHttpMcpClient(server),
  })
})
api("login-codex", (options) => {
  const cliPath = options?.cliPath || settings.getRuntime().providers?.codex?.cliPath || "codex"
  return loginCodexCli({ cliPath, deviceAuth: Boolean(options?.deviceAuth) })
})
api("login-antigravity", (options) => {
  const cliPath = options?.cliPath || settings.getRuntime().providers?.gemini?.cliPath || "agy"
  return loginAntigravityCli({ cliPath })
})
api("list-models", (providerId, authMode) => listProviderModels({
  providerId,
  authMode,
  settings: settingsWithEnv(settings.getRuntime()),
  codexCliModels: readCodexCachedModels,
  antigravityCliModels: readAntigravitySettingsModels,
}))
const previewBytes = (tabId, filePath, maxMb, allowRegisteredNames) =>
  readPreviewBytes(filePath, documents.location(tabId), path.join(os.tmpdir(), "bpstudio-artifacts"), maxMb, allowRegisteredNames)

api("read-preview-file", async (tabId, filePath) => {
  return (await previewBytes(tabId, filePath, 24, true))?.bytes ?? null
})

api("read-media-preview", async (tabId, filePath) => {
  const result = await previewBytes(tabId, filePath, 10)
  if (!result) return null
  const { target, bytes } = result
  const ext = path.extname(target).replace(/^\./, "").toLowerCase()
  const mimes = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", bmp: "image/bmp", svg: "image/svg+xml" }
  const mime = mimes[ext]
  if (!mime) return null
  return "data:" + mime + ";base64," + bytes.toString("base64")
})
api("locations", () => documents.list())
api("open", (tabId) => documents.open(tabId))
api("recent-files", () => documents.recentFiles())
api("open-recent", (tabId, id) => documents.openRecent(tabId, id))
api("save", (tabId, graph, saveAs) => documents.save(tabId, graph, saveAs === true))
api("workspace", (tabId) => documents.chooseWorkspace(tabId))
api("reveal-tab-file", (tabId) => documents.revealInFileManager(tabId, shell))
api("forget", (tabId) => {
  if (runsByTab.has(tabId)) throw new Error("请先停止此蓝图的运行")
  return documents.forget(tabId)
})
api("file", async (tabId) => {
  const { workspace } = documents.location(tabId)
  const result = await dialog.showOpenDialog(window, { title: "选择输入文件", properties: ["openFile"], defaultPath: workspace })
  return result.canceled ? null : documents.registerFile(tabId, result.filePaths[0])
})
api("pick-file-group", async (tabId, extensions) => {
  const allowed = Array.isArray(extensions) ? extensions.filter((ext) => /^[a-z0-9]+$/.test(ext)) : []
  const { workspace } = documents.location(tabId)
  const result = await dialog.showOpenDialog(window, {
    title: "选择资源文件", properties: ["openFile", "multiSelections"], defaultPath: workspace,
    filters: allowed.length ? [{ name: "资源文件", extensions: allowed }] : undefined,
  })
  if (result.canceled) return []
  const files = []
  for (const file of result.filePaths) {
    files.push({ name: path.basename(file), path: await documents.registerFile(tabId, file) })
  }
  return files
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
api("import-files", (tabId, files) => importLocalFiles(tabId, files, registry, documents))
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
    await stopRuns([...runsById.values()].map((entry) => entry.worker))
    closingConfirmed = true
    app.quit()
  } finally {
    stoppingForExit = false
  }
})
api("run", (tabId, graph, id, singleNode, pinnedOutputs = null) => {
  if (stoppingForExit || closingConfirmed) throw new Error("Studio 正在退出")
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)) throw new Error("运行 ID 无效")
  if (runsByTab.has(tabId)) throw new Error("此标签已有蓝图正在运行")
  const { workspace, importedFiles } = documents.location(tabId)
  const { doc } = compileDocument(graph, registry)
  const runtimeSettings = settings.getRuntime()
  const worker = new Worker(path.join(__dirname, "worker.cjs"), {
    workerData: {
      singleNode,
      pinnedOutputs,
      doc,
      id,
      workspace,
      importedFiles,
      settings: runtimeSettings,
      pluginDirs,
      trustPolicy: runtimeSettings.plugins,
    },
  })
  const entry = { id, worker, tabId }
  runsByTab.set(tabId, entry)
  runsById.set(id, entry)
  const send = (message) => {
    if (window && !window.isDestroyed()) window.webContents.send("blueprint:event", message)
  }
  worker.on("message", (message) => {
    if (message.type === "finished") clearRun(entry)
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
})
api("stop", async (id) => {
  const entry = runsById.get(id)
  if (!entry) {
    if (window && !window.isDestroyed()) {
      window.webContents.send("blueprint:event", { runId: id, type: "finished", phase: "stopped", message: "运行已停止" })
    }
    return
  }
  entry.stopping = true
  await stopRuns([entry.worker])
})
api("resume", (id, decision) => {
  const entry = runsById.get(id)
  if (entry && decision && typeof decision === "object") {
    entry.worker.postMessage({ type: "resume", ...decision })
  }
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
  window.webContents.on("will-navigate", (event) => event.preventDefault())
  window.webContents.on("did-start-navigation", () => {
    terminateAllRuns()
    hasDirtyTabs = false
  })
  window.webContents.on("render-process-gone", () => {
    terminateAllRuns()
    hasDirtyTabs = false
  })
  window.once("ready-to-show", () => window?.show())
  window.on("close", (event) => {
    if (closingConfirmed || window.webContents.isCrashed() || (!hasDirtyTabs && !runsById.size && !stoppingForExit)) return
    event.preventDefault()
    if (!stoppingForExit) {
      if (!window.isVisible()) showStudio()
      window.webContents.send("blueprint:before-close", runsById.size)
    }
  })
  window.on("closed", () => {
    window = null
    tray?.destroy()
    tray = null
    hasDirtyTabs = false
    closingConfirmed = false
    terminateAllRuns()
  })
  window.loadFile(path.join(__dirname, "../renderer/index.html"))
}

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
  await settings.restore()
  reloadExternalPlugins(false)
  documents = createDocuments({
    file: path.join(userData, "blueprint-locations.json"),
    getRegistry: () => registry,
    openDialog: (options) => dialog.showOpenDialog(window, options),
    saveDialog: (options) => dialog.showSaveDialog(window, options),
  })
  await Promise.all([documents.restore(), runHistory.restore()])
  if (process.platform !== "darwin") Menu.setApplicationMenu(null)
  openWindow()
  app.on("activate", () => { if (window) showStudio(); else openWindow() })
})
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit() })
