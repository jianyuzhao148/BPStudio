"use strict"
const { compileDocument } = require("../core/document.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { importFiles } = require("../host/file-import.cjs")
const { normalizeSettings, mergeSettingsPatch, sanitizeSettingsForUI } = require("../host/providers.cjs")
const { pickFiles, safeName, download } = require("./files.js")
const { loadDrafts, saveDrafts } = require("./drafts.js")

const registry = createRegistry()
const validate = (graph) => compileDocument(graph, registry).doc
const tabFiles = new Map()
const tabWorkspaces = new Map()
const locationKey = "blueprint-browser.files.v1"
const settingsKey = "blueprint-browser.settings.v1"
let locations = new Map()
try { locations = new Map(JSON.parse(localStorage.getItem(locationKey)) ?? []) } catch {}
let settingsState = normalizeSettings()
try { settingsState = normalizeSettings(JSON.parse(localStorage.getItem(settingsKey))) } catch {}
const listeners = new Set()
let active
let dirtyGuard = false

window.addEventListener("beforeunload", (event) => {
  if (!dirtyGuard) return
  event.preventDefault()
  event.returnValue = ""
})

function remember(id, entry) {
  if (entry) locations.set(id, entry)
  else locations.delete(id)
  try { localStorage.setItem(locationKey, JSON.stringify([...locations])) } catch {}
}

function openBlueprintFile(id, file, payload) {
  const doc = validate(payload)
  const fingerprint = JSON.stringify([file.name, file.size, file.lastModified])
  const match = [...locations].find(([, entry]) => entry.fingerprint === fingerprint)
  if (match) return { tabId: match[0], doc, ...match[1], alreadyOpen: true }
  const entry = { ...locations.get(id), file: file.name, fingerprint }
  remember(id, entry)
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

function importBrowserFiles(id, files) {
  return importFiles(files, registry, {
    openBlueprint: (file, _text, payload) => openBlueprintFile(crypto.randomUUID(), file, payload),
    registerFile: (file) => registerFile(id, file),
  })
}

function finish(event) {
  active?.worker.terminate()
  active = null
  for (const listener of listeners) listener(event)
}

window.blueprint = {
  platform: "web",
  catalog: () => registry.catalog(),
  validate,
  inspectNode: (typeId, config) => registry.inspectNode(typeId, config),
  locations: () => [...locations].map(([id, { workspace: _workspace, ...entry }]) => [id, entry]),
  async open(id) {
    const [file] = await pickFiles({ accept: ".json" })
    if (!file) return null
    return openBlueprintFile(id, file, JSON.parse((await file.text()).replace(/^\uFEFF/, "")))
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
  save(id, graph, saveAs) {
    const doc = validate(graph)
    const previous = locations.get(id) ?? {}
    let file = previous.file ?? safeName(doc.name || "蓝图") + ".blueprint.json"
    if (saveAs) {
      const value = window.prompt("另存为文件名", file)?.trim()
      if (!value) return null
      file = safeName(value)
      if (!file.toLowerCase().endsWith(".json")) file += ".blueprint.json"
    }
    download(file, JSON.stringify(doc, null, 2), "application/json")
    const next = { ...previous, file }
    if (saveAs) delete next.fingerprint
    remember(id, next)
    return { ...next, doc }
  },
  async workspace(id) {
    const files = await pickFiles({ directory: true })
    if (!files.length) return null
    const name = files[0].webkitRelativePath.split("/")[0] || "浏览器文件夹"
    tabWorkspaces.set(id, new Map(files.map((file) => [file.webkitRelativePath.split("/").slice(1).join("/") || file.name, file])))
    remember(id, { ...locations.get(id), workspace: name })
    return name
  },
  async file(id) {
    const [file] = await pickFiles()
    if (!file) return null
    return registerFile(id, file)
  },
  forget(id) {
    if (active?.tabId === id) throw new Error("请先停止此蓝图的运行")
    tabFiles.delete(id)
    tabWorkspaces.delete(id)
    remember(id, null)
  },
  settings: () => sanitizeSettingsForUI(settingsState),
  saveSettings(patch) {
    settingsState = mergeSettingsPatch(settingsState, patch)
    try { localStorage.setItem(settingsKey, JSON.stringify(settingsState)) } catch {}
    return sanitizeSettingsForUI(settingsState)
  },
  loadDrafts,
  saveDrafts,
  setDirtyState(dirty) { dirtyGuard = Boolean(dirty) },
  allowClose() {},
  onBeforeClose() {},
  run(tabId, graph, id) {
    if (active) throw new Error("已有蓝图正在运行")
    const doc = validate(graph)
    const worker = new Worker(new URL("browser-worker.js", document.baseURI))
    active = { id, worker, tabId }
    worker.onmessage = ({ data: event }) => {
      if (active?.worker !== worker) return
      if (event.type === "artifact") download(event.name, event.data, event.mime)
      else if (event.type === "finished") finish(event)
      else for (const listener of listeners) listener(event)
    }
    worker.onerror = (error) => {
      if (active?.worker === worker) finish({ runId: id, type: "finished", phase: "failed", message: error.message || "运行进程提前退出" })
    }
    const files = new Map([...(tabWorkspaces.get(tabId) ?? []), ...(tabFiles.get(tabId) ?? [])])
    worker.postMessage({ id, doc, files: [...files], settings: settingsState })
  },
  stop(id) { if (active?.id === id) active.worker.postMessage("cancel") },
  resume(id, decision) {
    if (active?.id === id && decision && typeof decision === "object") {
      active.worker.postMessage({ type: "resume", ...decision })
    }
  },
  onEvent(handler) { listeners.add(handler) },
}
