"use strict"
const { contextBridge, ipcRenderer, webUtils } = require("electron")

const invoke = (name, ...args) => ipcRenderer.invoke("blueprint:" + name, ...args)
contextBridge.exposeInMainWorld("blueprint", {
  platform: "desktop",
  catalog: () => invoke("catalog"),
  validate: (doc) => invoke("validate", doc),
  diagnose: (doc) => invoke("diagnose", doc),
  inspectNode: (typeId, config) => invoke("inspect-node", typeId, config),
  probeService: (kind, id, tabId) => invoke("probe-service", kind, id, tabId),
  loginCodex: (options) => invoke("login-codex", options),
  listModels: (providerId, authMode) => invoke("list-models", providerId, authMode),
  readMediaPreview: (tabId, filePath) => invoke("read-media-preview", tabId, filePath),
  locations: () => invoke("locations"),
  open: (tabId) => invoke("open", tabId),
  save: (tabId, doc, saveAs) => invoke("save", tabId, doc, saveAs),
  workspace: (tabId) => invoke("workspace", tabId),
  file: (tabId) => invoke("file", tabId),
  pickJson: (tabId, title) => invoke("pick-json", tabId, title),
  dropFiles: (tabId, files) => invoke("import-files", tabId, files.map((file) => ({
    filename: webUtils.getPathForFile(file), name: file.name,
  }))),
  pickImportFiles: (tabId) => invoke("pick-import-files", tabId),
  forget: (tabId) => invoke("forget", tabId),
  settings: () => invoke("settings"),
  saveSettings: (patch) => invoke("save-settings", patch),
  loadDrafts: () => invoke("load-drafts"),
  saveDrafts: (payload) => invoke("save-drafts", payload),
  runHistory: () => invoke("run-history"),
  recordRun: (entry) => invoke("record-run", entry),
  setDirtyState: (dirty) => invoke("set-dirty", dirty),
  allowClose: () => invoke("allow-close"),
  onBeforeClose: (handler) => { ipcRenderer.on("blueprint:before-close", () => handler()) },
  run: (tabId, doc, id) => invoke("run", tabId, doc, id),
  stop: (id) => invoke("stop", id),
  resume: (id, decision) => invoke("resume", id, decision),
  onEvent: (handler) => { ipcRenderer.on("blueprint:event", (_event, payload) => handler(payload)) },
})
