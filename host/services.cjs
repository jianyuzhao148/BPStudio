"use strict"
const fs = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")
const { randomUUID } = require("node:crypto")
const { firstSheetRows, writeRowsToWorkbook, parseXml, encodeXml } = require("../adapters/formats.cjs")
const { normalizeSettings, createConfiguredProviders } = require("./providers.cjs")

function inside(root, target) {
  const relative = path.relative(root, target)
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    throw new Error("文件路径超出当前工作目录，请切换工作目录")
  }
  return target
}

function settingsWithEnv(settings) {
  const normalized = normalizeSettings(settings)
  return normalizeSettings({
    codex: {
      endpoint: normalized.codex.endpoint,
      model: normalized.codex.model,
      apiKey: normalized.codex.apiKey || process.env.OPENAI_API_KEY || "",
    },
    comfy: {
      localUrl: normalized.comfy.localUrl || process.env.COMFY_LOCAL_URL || "",
      cloudUrl: normalized.comfy.cloudUrl || process.env.COMFY_CLOUD_URL || "",
      cloudApiKey: normalized.comfy.cloudApiKey || process.env.COMFY_CLOUD_API_KEY || "",
    },
  })
}

function createServices({ root, demo = false, settings, codex, comfy, importedFiles = [], fetchImpl } = {}) {
  const selectedFiles = new Set(importedFiles)
  const simulated = (input) => demo && !selectedFiles.has(input)

  async function checkedPath(input, write = false) {
    if (typeof input !== "string" || !input.trim()) throw new Error("请设置文件路径")
    if (!write && path.isAbsolute(input) && selectedFiles.has(input)) {
      const resolved = await fs.realpath(input)
      if (resolved !== input || !(await fs.stat(resolved)).isFile()) throw new Error("所选文件已更改，请重新选择")
      return resolved
    }
    if (!root) throw new Error("请先选择工作目录")
    const base = await fs.realpath(root)
    const target = inside(base, path.resolve(base, input))
    if (!write) return inside(base, await fs.realpath(target))
    const parent = inside(base, await fs.realpath(path.dirname(target)))
    return path.join(parent, path.basename(target))
  }

  async function atomicWriteBytes(target, data, signal) {
    signal?.throwIfAborted()
    const temporary = path.join(path.dirname(target), ".blueprint-" + randomUUID() + ".tmp")
    try {
      await fs.writeFile(temporary, data, { signal, flag: "wx" })
      signal?.throwIfAborted()
      await fs.rename(temporary, target)
    } finally {
      await fs.rm(temporary, { force: true })
    }
  }

  async function writeFile(input, text, signal) {
    signal?.throwIfAborted()
    if (demo) return
    const target = await checkedPath(input, true)
    await atomicWriteBytes(target, Buffer.from(text, "utf8"), signal)
  }

  async function readBinary(input) {
    const resolved = await checkedPath(input)
    return new Uint8Array(await fs.readFile(resolved))
  }

  async function saveArtifact(filename, bytes, signal) {
    signal?.throwIfAborted()
    const clean = path.basename(String(filename || "artifact.bin")).replace(/[<>:"/\\|?*]/g, "_")
    const ext = path.extname(clean)
    const stem = ext ? clean.slice(0, -ext.length) : clean
    const folder = root
      ? path.join(await fs.realpath(root), ".bpstudio-outputs")
      : path.join(os.tmpdir(), "bpstudio-artifacts")
    await fs.mkdir(folder, { recursive: true })
    const target = path.join(folder, stem + "-" + randomUUID().slice(0, 8) + ext)
    await atomicWriteBytes(target, Buffer.from(bytes), signal)
    const canonical = await fs.realpath(target)
    selectedFiles.add(canonical)
    return canonical
  }

  const providers = createConfiguredProviders({
    settings: settingsWithEnv(settings),
    demo,
    io: { readBinary, saveArtifact },
    codex,
    comfy,
    fetchImpl,
  })

  return {
    demo,
    comfy: providers.comfy,
    codex: providers.codex,
    readBinary,
    saveArtifact,
    async image(input) {
      const resolved = simulated(input) ? input : await checkedPath(input)
      if (!resolved) throw new Error("请设置图片路径")
      if (!simulated(input) && !(await fs.stat(resolved)).isFile()) throw new Error("所选图片路径不是文件")
      return { kind: "image", path: resolved }
    },
    async saveImage(image, outputPath, signal) {
      signal?.throwIfAborted()
      if (!image?.path) throw new Error("图片输入无效")
      if (simulated(image.path) || demo) return { kind: "image", path: outputPath }
      const bytes = await readBinary(image.path)
      const target = await checkedPath(outputPath, true)
      await atomicWriteBytes(target, Buffer.from(bytes), signal)
      const canonical = await fs.realpath(target)
      selectedFiles.add(canonical)
      return { kind: "image", path: canonical }
    },
    async file(input) {
      const resolved = await checkedPath(input)
      if (!(await fs.stat(resolved)).isFile()) throw new Error("所选路径不是文件")
      return { kind: "file", path: resolved }
    },
    async readText(input) { return fs.readFile(await checkedPath(input), "utf8") },
    writeText: writeFile,
    async readExcel(input) {
      if (simulated(input)) return [{ 名称: "示例商品", 库存: 8 }]
      const ExcelJS = require("exceljs")
      const book = new ExcelJS.Workbook()
      await book.xlsx.readFile(await checkedPath(input))
      return firstSheetRows(book)
    },
    async writeExcel(input, rows, signal) {
      signal?.throwIfAborted()
      if (demo) return
      const ExcelJS = require("exceljs")
      const book = writeRowsToWorkbook(new ExcelJS.Workbook(), rows)
      const target = await checkedPath(input, true)
      const buffer = await book.xlsx.writeBuffer()
      await atomicWriteBytes(target, Buffer.from(buffer), signal)
    },
    async readXml(input) {
      if (simulated(input)) return { root: {} }
      return parseXml(await fs.readFile(await checkedPath(input), "utf8"))
    },
    async writeXml(input, value, signal) {
      await writeFile(input, encodeXml(value), signal)
    },
  }
}

module.exports = { createServices, settingsWithEnv }
