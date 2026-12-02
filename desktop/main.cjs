"use strict"
const { app, BrowserWindow, dialog, ipcMain, Menu, safeStorage } = require("electron")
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
const { createDocuments } = require("./documents.cjs")
const { createSettingsStore } = require("./settings.cjs")
const { createDraftStore } = require("./drafts.cjs")
const { createRunHistoryStore } = require("./runs.cjs")
const { importLocalFiles } = require("./import-files.cjs")

let registry = createRegistry()
let window
const runsByTab = new Map()
const runsById = new Map()
let documents
let settings
let drafts
let runHistory
let hasDirtyTabs = false
let closingConfirmed = false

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
api("validate", (graph) => compileDocument(graph, registry).doc)
api("diagnose", (graph) => diagnoseDocument(graph, registry))
api("inspect-node", (typeId, config) => registry.inspectNode(typeId, config))
api("probe-service", (kind, id, tabId) => {
  const workspace = tabId ? documents.location(tabId).workspace : undefined
  return probeService({
    kind,
    id,
    settings: settingsWithEnv(settings.getRuntime()),
    codexCliProbe: checkCodexCliStatus,
    mcpClientFactory: (server) => server.transport === "stdio"
      ? createStdioMcpClient(server, { cwd: workspace })
      : createHttpMcpClient(server),
  })
})
api("login-codex", (options) => {
  const cliPath = options?.cliPath || settings.getRuntime().providers?.codex?.cliPath || "codex"
  return loginCodexCli({ cliPath, deviceAuth: Boolean(options?.deviceAuth) })
})
api("list-models", (providerId, authMode) => listProviderModels({
  providerId,
  authMode,
  settings: settingsWithEnv(settings.getRuntime()),
  codexCliModels: readCodexCachedModels,
}))
api("read-media-preview", async (tabId, filePath) => {
  if (typeof filePath !== "string" || !filePath.trim()) return null
  const { workspace, importedFiles = [] } = documents.location(tabId)
  const allowRoots = [path.join(os.tmpdir(), "bpstudio-artifacts")]
  if (workspace) allowRoots.push(await fs.realpath(workspace).catch(() => workspace))
  let target
  if (path.isAbsolute(filePath)) {
    const resolved = await fs.realpath(filePath).catch(() => null)
    if (!resolved) return null
    const inSelected = importedFiles.includes(resolved)
    const inAllowedRoot = allowRoots.some((root) => {
      const rel = path.relative(root, resolved)
      return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)
    })
    if (!inSelected && !inAllowedRoot) return null
    target = resolved
  } else if (workspace) {
    const base = await fs.realpath(workspace).catch(() => null)
    if (!base) return null
    const resolved = await fs.realpath(path.resolve(base, filePath)).catch(() => null)
    if (!resolved) return null
    const rel = path.relative(base, resolved)
    if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) return null
    target = resolved
  } else {
    return null
  }
  const stat = await fs.stat(target).catch(() => null)
  if (!stat?.isFile() || stat.size > 10 * 1024 * 1024) return null
  const ext = path.extname(target).replace(/^\./, "").toLowerCase()
  const mimes = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", bmp: "image/bmp", svg: "image/svg+xml" }
  const mime = mimes[ext]
  if (!mime) return null
  const data = await fs.readFile(target)
  return "data:" + mime + ";base64," + data.toString("base64")
})
api("locations", () => documents.list())
api("open", (tabId) => documents.open(tabId))
api("save", (tabId, graph, saveAs) => documents.save(tabId, graph, saveAs === true))
api("workspace", (tabId) => documents.chooseWorkspace(tabId))
api("forget", (tabId) => {
  if (runsByTab.has(tabId)) throw new Error("请先停止此蓝图的运行")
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
api("set-dirty", (dirty) => { hasDirtyTabs = Boolean(dirty) })
api("allow-close", () => {
  closingConfirmed = true
  window?.close()
})
api("run", (tabId, graph, id) => {
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)) throw new Error("运行 ID 无效")
  if (runsByTab.has(tabId)) throw new Error("此标签已有蓝图正在运行")
  const { workspace, importedFiles } = documents.location(tabId)
  const { doc } = compileDocument(graph, registry)
  const pluginDirs = [path.join(app.getPath("userData"), "plugins")]
  const worker = new Worker(path.join(__dirname, "worker.cjs"), {
    workerData: { doc, id, workspace, importedFiles, settings: settings.getRuntime(), pluginDirs },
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
    send({ runId: id, type: "finished", phase: "failed", message: "运行进程提前退出" })
  })
})
api("stop", (id) => { runsById.get(id)?.worker.postMessage("cancel") })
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
    title: "蓝图工坊", width: 1450, height: 900, minWidth: 960, minHeight: 650,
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
    if (!hasDirtyTabs || closingConfirmed || window.webContents.isCrashed()) return
    event.preventDefault()
    window.webContents.send("blueprint:before-close")
  })
  window.on("closed", () => {
    window = null
    hasDirtyTabs = false
    closingConfirmed = false
    terminateAllRuns()
  })
  window.loadFile(path.join(__dirname, "../renderer/index.html"))
}

app.whenReady().then(async () => {
  const userData = app.getPath("userData")
  const external = loadExternalPlugins([path.join(userData, "plugins")])
  if (external.plugins.length) registry = createRegistry(external.plugins)
  documents = createDocuments({
    file: path.join(userData, "blueprint-locations.json"),
    registry,
    openDialog: (options) => dialog.showOpenDialog(window, options),
    saveDialog: (options) => dialog.showSaveDialog(window, options),
  })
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
  await Promise.all([documents.restore(), settings.restore(), runHistory.restore()])
  if (process.platform !== "darwin") Menu.setApplicationMenu(null)
  openWindow()
  app.on("activate", () => { if (!window) openWindow() })
})
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit() })
