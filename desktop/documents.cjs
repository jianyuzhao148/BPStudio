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
  const subscribers = new Set()
  const pendingWrites = new Map()
  let recent = []
  let writes = Promise.resolve()

  function notify(change) {
    for (const listener of [...subscribers]) {
      try { listener(change) } catch {}
    }
  }

  function subscribe(listener) {
    if (typeof listener !== "function") return () => {}
    subscribers.add(listener)
    return () => { subscribers.delete(listener) }
  }

  function markPendingWrite(target, nextDigest) {
    const key = pathKey(target)
    const token = { digest: nextDigest }
    let bucket = pendingWrites.get(key)
    if (!bucket) {
      bucket = new Set()
      pendingWrites.set(key, bucket)
    }
    bucket.add(token)
    return token
  }

  function clearPendingWrite(target, token) {
    const key = pathKey(target)
    const bucket = pendingWrites.get(key)
    if (!bucket) return
    bucket.delete(token)
    if (!bucket.size) pendingWrites.delete(key)
  }

  function isPendingWrite(target, diskDigest) {
    if (!target || !diskDigest) return false
    const bucket = pendingWrites.get(pathKey(target))
    if (!bucket) return false
    for (const token of bucket) {
      if (token.digest === diskDigest) return true
    }
    return false
  }

  function compileFileText(text, payload) {
    const reg = currentRegistry()
    const parsed = payload ?? compileBlueprintScript(text.replace(/^\uFEFF/, ""), reg, { allowMissingPlugins: true })
    return compileDocument(parsed, reg, { allowMissingPlugins: true }).doc
  }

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
      notify({ kind: "restore", tabId: null, previous: null, current: null })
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
    const doc = compileFileText(data, payload)
    const diskDigest = digest(data)
    rememberRecent(full)
    const previousId = tabFor(full, id)
    if (previousId) {
      await persist()
      const prev = location(previousId)
      return {
        tabId: previousId,
        doc,
        ...prev,
        diskDigest,
        externallyModified: Boolean(!prev.digest || prev.digest !== diskDigest),
        alreadyOpen: true,
      }
    }
    const entry = { file: full, workspace: path.dirname(full), digest: diskDigest }
    locations.set(id, entry)
    await persist()
    notify({ kind: "open", tabId: id, previous: null, current: entry })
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

  async function save(id, graph, saveAs = false, options = {}) {
    const force = options?.force === true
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
    } else if (entry.digest && !force) {
      const current = await fs.readFile(target, "utf8").catch((error) => {
        if (error.code === "ENOENT") return null
        throw error
      })
      if (current === null || digest(current) !== entry.digest) throw new Error("文件已在外部改动，请另存为或重新打开")
    }
    const data = decompileBlueprintToScript(doc, currentRegistry(), { includeMeta: true })
    const nextDigest = digest(data)
    const writeToken = markPendingWrite(target, nextDigest)
    try {
      await atomicWriteFile(target, data, { prefix: ".blueprint-" })
      const next = { ...location(id), file: target, workspace: entry.workspace ?? path.dirname(target), digest: nextDigest }
      locations.set(id, next)
      if (!entry.file || pathKey(entry.file) !== pathKey(target)) rememberRecent(target)
      await persist()
      notify({ kind: "save", tabId: id, previous: entry, current: next })
      return { ...next, doc }
    } finally {
      clearPendingWrite(target, writeToken)
    }
  }

  async function readTabFile(id) {
    const entry = location(id)
    if (!entry.file) return { kind: "no-file" }
    let stat
    let text
    try {
      stat = await fs.stat(entry.file)
      if (!stat.isFile()) return { kind: "deleted", file: entry.file, hadBaseline: Boolean(entry.digest) }
      text = await fs.readFile(entry.file, "utf8")
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes(error?.code)) {
        return { kind: "deleted", file: entry.file, hadBaseline: Boolean(entry.digest) }
      }
      throw error
    }
    const diskDigest = digest(text)
    if (isPendingWrite(entry.file, diskDigest) || (entry.digest && diskDigest === entry.digest)) {
      return {
        kind: "unchanged",
        file: entry.file,
        workspace: entry.workspace ?? path.dirname(entry.file),
        digest: diskDigest,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      }
    }
    try {
      const doc = compileFileText(text)
      return {
        kind: "modified",
        file: entry.file,
        workspace: entry.workspace ?? path.dirname(entry.file),
        doc,
        digest: diskDigest,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        hadBaseline: Boolean(entry.digest),
      }
    } catch (error) {
      return {
        kind: "error",
        file: entry.file,
        message: error?.message || String(error),
        digest: diskDigest,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        text,
      }
    }
  }

  async function acceptDigest(id, nextDigest) {
    if (!isTabId(id) || typeof nextDigest !== "string" || !nextDigest) return false
    const entry = locations.get(id)
    if (!entry?.file) return false
    if (entry.digest === nextDigest) return true
    const next = { ...entry, digest: nextDigest }
    locations.set(id, next)
    await persist()
    notify({ kind: "accept-digest", tabId: id, previous: entry, current: next })
    return true
  }

  async function reload(id) {
    const entry = location(id)
    if (!entry.file) {
      return { ok: false, kind: "no-file", message: "该蓝图尚未保存为本地文件" }
    }
    let text
    try {
      const stat = await fs.stat(entry.file)
      if (!stat.isFile()) {
        return { ok: false, kind: "missing", file: entry.file, message: "找不到本地蓝图文件，文件可能已被移动或删除" }
      }
      text = await fs.readFile(entry.file, "utf8")
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes(error?.code)) {
        return { ok: false, kind: "missing", file: entry.file, message: "找不到本地蓝图文件，文件可能已被移动或删除" }
      }
      return { ok: false, kind: "error", file: entry.file, message: error?.message || String(error) }
    }
    let doc
    try {
      doc = compileFileText(text)
    } catch (error) {
      return { ok: false, kind: "error", file: entry.file, message: error?.message || String(error) }
    }
    const next = { ...entry, workspace: entry.workspace ?? path.dirname(entry.file), digest: digest(text) }
    locations.set(id, next)
    await persist()
    notify({ kind: "reload", tabId: id, previous: entry, current: next })
    return { ok: true, tabId: id, doc, ...next }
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
    const previous = locations.get(id) ?? null
    location(id)
    if (locations.delete(id)) {
      await persist()
      notify({ kind: "forget", tabId: id, previous, current: null })
    }
  }

  return {
    restore,
    location,
    open,
    openPath,
    openRecent,
    recentFiles,
    registerFile,
    save,
    readTabFile,
    acceptDigest,
    reload,
    chooseWorkspace,
    revealInFileManager,
    forget,
    subscribe,
    list: () => [...locations],
  }
}

module.exports = { createDocuments }
