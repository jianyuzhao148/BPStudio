"use strict"
const fs = require("node:fs/promises")
const path = require("node:path")
const { createHash, randomUUID } = require("node:crypto")
const { compileDocument } = require("../core/document.cjs")

const isTabId = (id) => typeof id === "string" && /^[a-f0-9-]{36}$/.test(id)
const digest = (text) => createHash("sha256").update(text).digest("hex")
const pathKey = (file) => process.platform === "win32" ? file.toLowerCase() : file
const filters = [{ name: "蓝图", extensions: ["json"] }]

async function atomicWrite(file, text) {
  const temporary = path.join(path.dirname(file), ".blueprint-" + randomUUID() + ".tmp")
  try {
    await fs.writeFile(temporary, text, { encoding: "utf8", flag: "wx" })
    await fs.rename(temporary, file)
  } finally {
    await fs.rm(temporary, { force: true })
  }
}

function createDocuments({ file, registry, openDialog, saveDialog }) {
  const locations = new Map()
  let writes = Promise.resolve()

  async function restore() {
    try {
      const saved = JSON.parse(await fs.readFile(file, "utf8"))
      if (!Array.isArray(saved)) return
      for (const [id, entry] of saved) {
        if (isTabId(id) && entry && typeof entry === "object"
            && (!entry.file || path.isAbsolute(entry.file))
            && (!entry.workspace || path.isAbsolute(entry.workspace))) locations.set(id, entry)
      }
    } catch (error) {
      if (error.code !== "ENOENT") console.warn("无法恢复蓝图文件位置：", error.message)
    }
  }

  function location(id) {
    if (!isTabId(id)) throw new Error("标签 ID 无效")
    return locations.get(id) ?? {}
  }

  function persist() {
    const text = JSON.stringify([...locations])
    writes = writes.then(() => atomicWrite(file, text)).catch((error) => {
      console.warn("无法保存蓝图文件位置：", error.message)
    })
    return writes
  }

  function tabFor(file, except) {
    for (const [id, entry] of locations) {
      if (id !== except && entry.file && pathKey(entry.file) === pathKey(file)) return id
    }
    return null
  }

  async function open(id) {
    location(id)
    const result = await openDialog({ title: "打开蓝图", properties: ["openFile"], filters })
    if (result.canceled) return null
    return openPath(id, result.filePaths[0])
  }

  async function openPath(id, filename, data, payload) {
    location(id)
    const full = await fs.realpath(filename)
    data ??= await fs.readFile(full, "utf8")
    const { doc } = compileDocument(payload ?? JSON.parse(data.replace(/^\uFEFF/, "")), registry)
    const previousId = tabFor(full, id)
    if (previousId) return { tabId: previousId, doc, ...location(previousId), alreadyOpen: true }
    const entry = { file: full, workspace: path.dirname(full), digest: digest(data) }
    locations.set(id, entry)
    await persist()
    return { tabId: id, doc, ...entry }
  }

  async function registerFile(id, filename) {
    location(id)
    const full = await fs.realpath(filename)
    if (!(await fs.stat(full)).isFile()) throw new Error("请选择一个文件")
    const entry = location(id)
    if (!entry.importedFiles?.includes(full)) {
      locations.set(id, { ...entry, importedFiles: [...(entry.importedFiles ?? []), full] })
      await persist()
    }
    return full
  }

  async function save(id, graph, saveAs = false) {
    const entry = location(id)
    const { doc } = compileDocument(graph, registry)
    let target = entry.file
    if (saveAs || !target) {
      const filename = String(doc.name ?? "蓝图").replace(/[<>:"/\\|?*]/g, "_") + ".blueprint.json"
      const result = await saveDialog({ title: saveAs ? "另存为" : "保存蓝图", defaultPath: target ?? filename, filters })
      if (result.canceled) return null
      target = path.join(await fs.realpath(path.dirname(result.filePath)), path.basename(result.filePath))
      const existing = await fs.realpath(target).catch((error) => {
        if (error.code === "ENOENT") return target
        throw error
      })
      target = existing
      if (tabFor(target, id)) throw new Error("该文件已在另一个标签打开")
    } else if (entry.digest) {
      const current = await fs.readFile(target, "utf8").catch((error) => {
        if (error.code === "ENOENT") return null
        throw error
      })
      if (current === null || digest(current) !== entry.digest) throw new Error("文件已在外部改动，请另存为或重新打开")
    }
    const data = JSON.stringify(doc, null, 2)
    await atomicWrite(target, data)
    const next = { ...location(id), file: target, workspace: entry.workspace ?? path.dirname(target), digest: digest(data) }
    locations.set(id, next)
    await persist()
    return { ...next, doc }
  }

  async function chooseWorkspace(id) {
    const entry = location(id)
    const result = await openDialog({ title: "选择工作目录", properties: ["openDirectory"], defaultPath: entry.workspace })
    if (result.canceled) return null
    const workspace = await fs.realpath(result.filePaths[0])
    locations.set(id, { ...entry, workspace })
    await persist()
    return workspace
  }

  async function forget(id) {
    location(id)
    if (locations.delete(id)) await persist()
  }

  return { restore, location, open, openPath, registerFile, save, chooseWorkspace, forget, list: () => [...locations] }
}

module.exports = { createDocuments }
