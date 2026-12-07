"use strict"
const fs = require("node:fs/promises")
const path = require("node:path")
const { createHash } = require("node:crypto")
const { compileDocument } = require("../core/document.cjs")
const { compileBlueprintScript, decompileBlueprintToScript } = require("../sdk/bp-script.cjs")
const { summarizeBlueprintPreview } = require("../sdk/preview.cjs")
const { isInsideDir } = require("../sdk/exec-safety.cjs")
const { atomicWriteFile } = require("../host/atomic-write.cjs")

const isTabId = (id) => typeof id === "string" && /^[a-f0-9-]{36}$/.test(id)
const digest = (text) => createHash("sha256").update(text).digest("hex")
const pathKey = (file) => process.platform === "win32" ? file.toLowerCase() : file
const filters = [{ name: "BP Studio 蓝图 (.bp.js)", extensions: ["js"] }]
const recentLimit = 10

function ensureBlueprintExt(basename) {
  const clean = String(basename || "蓝图.bp.js")
  if (clean.toLowerCase().endsWith(".bp.js")) return clean
  return clean.replace(/\.js$/i, "") + ".bp.js"
}

async function resolveRecentPath(filename) {
  try {
    const full = await fs.realpath(filename)
    if (pathKey(full) === pathKey(filename) && (await fs.stat(full)).isFile()) return full
  } catch (error) {
    if (!["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"].includes(error.code)) throw error
  }
  return null
}

function createDocuments({ file, registry, getRegistry, openDialog, saveDialog }) {
  const currentRegistry = () => (typeof getRegistry === "function" ? getRegistry() : registry)
  const locations = new Map()
  const previewCache = new Map()
  let recent = []
  let writes = Promise.resolve()

  async function restore() {
    try {
      const saved = JSON.parse(await fs.readFile(file, "utf8"))
      const entries = saved?.locations
      if (!Array.isArray(entries)) return
      for (const pair of entries) {
        if (!Array.isArray(pair)) continue
        const [id, entry] = pair
        if (isTabId(id) && entry && typeof entry === "object"
            && (!entry.file || path.isAbsolute(entry.file))
            && (!entry.workspace || path.isAbsolute(entry.workspace))) locations.set(id, entry)
      }
      const filenames = saved?.recent
      if (Array.isArray(filenames)) {
        const seen = new Set()
        recent = filenames.filter((filename) => {
          if (typeof filename !== "string" || !path.isAbsolute(filename) || seen.has(pathKey(filename))) return false
          seen.add(pathKey(filename))
          return true
        }).slice(0, recentLimit)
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
    const text = JSON.stringify({ locations: [...locations], recent })
    writes = writes.then(() => atomicWriteFile(file, text, { prefix: ".blueprint-" })).catch((error) => {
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

  function rememberRecent(filename) {
    const key = pathKey(filename)
    recent = [filename, ...recent.filter((entry) => pathKey(entry) !== key)].slice(0, recentLimit)
  }

  async function readRecentMeta(filename) {
    try {
      const stat = await fs.stat(filename)
      const key = pathKey(filename)
      const cached = previewCache.get(key)
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return { updatedAt: stat.mtimeMs, preview: cached.preview }
      }
      let preview = null
      if (stat.size <= 4 * 1024 * 1024) {
        try {
          const text = await fs.readFile(filename, "utf8")
          const reg = currentRegistry()
          const parsed = compileBlueprintScript(text.replace(/^\uFEFF/, ""), reg, { allowMissingPlugins: true })
          preview = summarizeBlueprintPreview(parsed, reg)
        } catch {
          preview = null
        }
      }
      previewCache.set(key, { mtimeMs: stat.mtimeMs, size: stat.size, preview })
      return { updatedAt: stat.mtimeMs, preview }
    } catch {
      return { updatedAt: null, preview: null }
    }
  }

  async function recentFiles() {
    const snapshot = recent
    const checked = (await Promise.all(snapshot.map(resolveRecentPath))).filter(Boolean)
    if (snapshot !== recent) return recentFiles()
    if (checked.length !== recent.length) {
      recent = checked
      await persist()
    }
    const metas = await Promise.all(recent.map(readRecentMeta))
    return recent.map((filename, index) => ({
      id: pathKey(filename),
      name: path.basename(filename),
      detail: filename,
      updatedAt: metas[index]?.updatedAt ?? null,
      preview: metas[index]?.preview ?? null,
    }))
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
    return openResolvedPath(id, full, data, payload)
  }

  async function openRecent(id, recentId) {
    location(id)
    const filename = recent.find((entry) => pathKey(entry) === recentId)
    if (!filename) throw new Error("此蓝图不在最近文件列表中")
    const full = await resolveRecentPath(filename)
    try {
      if (full) return await openResolvedPath(id, full)
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "EISDIR"].includes(error.code)) throw error
    }
    recent = recent.filter((entry) => pathKey(entry) !== recentId)
    await persist()
    throw new Error("找不到此蓝图，文件可能已移动或删除")
  }

  async function openResolvedPath(id, full, data, payload) {
    data ??= await fs.readFile(full, "utf8")
    const reg = currentRegistry()
    const parsed = payload ?? compileBlueprintScript(data.replace(/^\uFEFF/, ""), reg, { allowMissingPlugins: true })
    const { doc } = compileDocument(parsed, reg, { allowMissingPlugins: true })
    rememberRecent(full)
    const previousId = tabFor(full, id)
    if (previousId) {
      await persist()
      return { tabId: previousId, doc, ...location(previousId), alreadyOpen: true }
    }
    const entry = { file: full, workspace: path.dirname(full), digest: digest(data) }
    locations.set(id, entry)
    await persist()
    return { tabId: id, doc, ...entry }
  }

  async function collectAtlasCompanions(full) {
    const ext = path.extname(full).toLowerCase()
    if (![".skel", ".json", ".atlas", ".txt"].includes(ext)) return []
    const dir = path.dirname(full)
    const realDir = await fs.realpath(dir).catch(() => null)
    if (!realDir) return []
    const stem = path.basename(full, ext).replace(/\.atlas$/i, "")
    const atlasCandidates = ext === ".atlas" || /\.atlas\.txt$/i.test(full)
      ? [full]
      : [path.join(realDir, stem + ".atlas"), path.join(realDir, stem + ".atlas.txt")]
    const companions = []
    let atlasFile = null
    for (const cand of atlasCandidates) {
      const real = await fs.realpath(cand).catch(() => null)
      if (real && isInsideDir(realDir, real) && (await fs.stat(real).catch(() => null))?.isFile()) {
        atlasFile = real
        if (real !== full) companions.push(real)
        break
      }
    }
    if (!atlasFile) return companions
    const raw = await fs.readFile(atlasFile, "utf8").catch(() => "")
    if (!raw || raw.length > 4 * 1024 * 1024) return companions
    const seen = new Set([full, ...companions])
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim()
      if (!t || t.includes(":") || !/\.(?:png|webp|jpg|jpeg)$/i.test(t)) continue
      const candidate = path.join(realDir, path.basename(t))
      const real = await fs.realpath(candidate).catch(() => null)
      if (real && !seen.has(real) && isInsideDir(realDir, real) && (await fs.stat(real).catch(() => null))?.isFile()) {
        seen.add(real)
        companions.push(real)
      }
    }
    return companions
  }

  async function registerFile(id, filename) {
    location(id)
    const full = await fs.realpath(filename)
    if (!(await fs.stat(full)).isFile()) throw new Error("请选择一个文件")
    const companions = await collectAtlasCompanions(full)
    const entry = location(id)
    const existing = new Set(entry.importedFiles ?? [])
    const added = [full, ...companions].filter((item) => !existing.has(item))
    if (added.length) {
      locations.set(id, { ...entry, importedFiles: [...(entry.importedFiles ?? []), ...added] })
      await persist()
    }
    return full
  }

  async function save(id, graph, saveAs = false) {
    const entry = location(id)
    const { doc } = compileDocument(graph, currentRegistry(), { allowMissingPlugins: true })
    let target = entry.file
    if (saveAs || !target) {
      const filename = String(doc.name ?? "蓝图").replace(/[<>:"/\\|?*]/g, "_") + ".bp.js"
      const result = await saveDialog({ title: saveAs ? "另存为" : "保存蓝图", defaultPath: target ?? filename, filters })
      if (result.canceled) return null
      target = path.join(await fs.realpath(path.dirname(result.filePath)), ensureBlueprintExt(path.basename(result.filePath)))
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
    const data = decompileBlueprintToScript(doc, currentRegistry(), { includeMeta: true })
    await atomicWriteFile(target, data, { prefix: ".blueprint-" })
    const next = { ...location(id), file: target, workspace: entry.workspace ?? path.dirname(target), digest: digest(data) }
    locations.set(id, next)
    if (!entry.file || pathKey(entry.file) !== pathKey(target)) rememberRecent(target)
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

  async function revealInFileManager(id, shellImpl) {
    const entry = location(id)
    if (entry.file) {
      try {
        const st = await fs.stat(entry.file)
        if (st.isFile() && typeof shellImpl?.showItemInFolder === "function") {
          shellImpl.showItemInFolder(entry.file)
          return { ok: true, kind: "file", path: entry.file }
        }
      } catch {}
    }
    const dirCandidates = [entry.workspace, entry.file ? path.dirname(entry.file) : null].filter(Boolean)
    for (const dir of dirCandidates) {
      try {
        const st = await fs.stat(dir)
        if (st.isDirectory() && typeof shellImpl?.openPath === "function") {
          const err = await shellImpl.openPath(dir)
          if (err) return { ok: false, message: "无法打开文件管理器：" + err }
          return { ok: true, kind: "directory", path: dir }
        }
      } catch {}
    }
    return {
      ok: false,
      message: entry.file
        ? "找不到对应的本地文件或目录，文件可能已被移动或删除"
        : "该蓝图尚未保存为本地文件，请先保存后再在文件管理器中打开",
    }
  }

  async function forget(id) {
    location(id)
    if (locations.delete(id)) await persist()
  }

  return { restore, location, open, openPath, openRecent, recentFiles, registerFile, save, chooseWorkspace, revealInFileManager, forget, list: () => [...locations] }
}

module.exports = { createDocuments }
