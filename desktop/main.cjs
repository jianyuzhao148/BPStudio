"use strict"
const { app, BrowserWindow, dialog, ipcMain, Menu, safeStorage } = require("electron")
const fs = require("node:fs/promises")
const path = require("node:path")
const { Worker } = require("node:worker_threads")
const { createRegistry } = require("../host/bootstrap.cjs")
const { compileDocument } = require("../core/document.cjs")
const { createDocuments } = require("./documents.cjs")
const { createSettingsStore } = require("./settings.cjs")
const { createDraftStore } = require("./drafts.cjs")
const { importLocalFiles } = require("./import-files.cjs")

const registry = createRegistry()
let window
let currentRun
let documents
let settings
let drafts
let hasDirtyTabs = false
let closingConfirmed = false

function terminateRun() {
  const run = currentRun
  currentRun = null
  run?.worker.terminate()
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
api("inspect-node", (typeId, config) => registry.inspectNode(typeId, config))
api("locations", () => documents.list())
api("open", (tabId) => documents.open(tabId))
api("save", (tabId, graph, saveAs) => documents.save(tabId, graph, saveAs === true))
api("workspace", (tabId) => documents.chooseWorkspace(tabId))
api("forget", (tabId) => {
  if (currentRun?.tabId === tabId) throw new Error("请先停止此蓝图的运行")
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
api("set-dirty", (dirty) => { hasDirtyTabs = Boolean(dirty) })
api("allow-close", () => {
  closingConfirmed = true
  window?.close()
})
api("run", (tabId, graph, id) => {
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)) throw new Error("运行 ID 无效")
  if (currentRun) throw new Error("已有蓝图正在运行")
  const { workspace, importedFiles } = documents.location(tabId)
  const { doc } = compileDocument(graph, registry)
  const worker = new Worker(path.join(__dirname, "worker.cjs"), {
    workerData: { doc, id, workspace, importedFiles, settings: settings.getRuntime() },
  })
  currentRun = { id, worker, tabId }
  const send = (message) => {
    if (window && !window.isDestroyed()) window.webContents.send("blueprint:event", message)
  }
  worker.on("message", (message) => {
    if (message.type === "finished" && currentRun?.worker === worker) currentRun = null
    send(message)
  })
  worker.on("error", (error) => {
    if (currentRun?.worker === worker) currentRun = null
    send({ runId: id, type: "finished", phase: "failed", message: error.message })
  })
  worker.on("exit", () => {
    if (currentRun?.worker !== worker) return
    currentRun = null
    send({ runId: id, type: "finished", phase: "failed", message: "运行进程提前退出" })
  })
})
api("stop", (id) => { if (currentRun?.id === id) currentRun.worker.postMessage("cancel") })
api("resume", (id, decision) => {
  if (currentRun?.id === id && decision && typeof decision === "object") {
    currentRun.worker.postMessage({ type: "resume", ...decision })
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
    terminateRun()
    hasDirtyTabs = false
  })
  window.webContents.on("render-process-gone", () => {
    terminateRun()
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
    terminateRun()
  })
  window.loadFile(path.join(__dirname, "../renderer/index.html"))
}

app.whenReady().then(async () => {
  const userData = app.getPath("userData")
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
  await Promise.all([documents.restore(), settings.restore()])
  if (process.platform !== "darwin") Menu.setApplicationMenu(null)
  openWindow()
  app.on("activate", () => { if (!window) openWindow() })
})
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit() })
