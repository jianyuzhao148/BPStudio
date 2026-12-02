"use strict"
const { runBlueprint } = require("../core/engine.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { firstSheetRows, writeRowsToWorkbook, parseXml, encodeXml } = require("../adapters/formats.cjs")
const { createConfiguredProviders, sleep, performHttpRequest } = require("../host/providers.cjs")

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "svg", "tiff", "tif", "avif", "heic", "heif", "ico"])

let abort
let pendingResume = null

function waitForResume(pauseInfo, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason ?? new Error("运行已停止")); return }
    const onAbort = () => {
      if (pendingResume?.pauseId === pauseInfo.pauseId) pendingResume = null
      reject(signal.reason ?? new Error("运行已停止"))
    }
    signal.addEventListener("abort", onAbort, { once: true })
    pendingResume = {
      pauseId: pauseInfo.pauseId,
      resolve(decision) {
        signal.removeEventListener("abort", onAbort)
        resolve(decision)
      },
    }
  })
}

function browserServices({ demo, files, settings }) {
  const key = (name) => String(name).replace(/\\/g, "/")
  const simulated = (name) => demo && !files.has(key(name))
  const read = (name) => {
    const file = files.get(key(name))
    if (!file) throw new Error("请在浏览器中重新选择输入文件：" + name)
    return file
  }
  const output = (name, data, mime, signal) => {
    signal?.throwIfAborted()
    if (!demo) postMessage({ type: "artifact", name, data, mime })
  }
  const readBinary = async (name) => new Uint8Array(await read(name).arrayBuffer())
  const saveArtifact = async (filename, bytes, signal) => {
    signal?.throwIfAborted()
    const safe = String(filename || "artifact.bin").split(/[\\/]/).pop().replace(/[<>:"|?*]/g, "_")
    const virtualPath = ".bpstudio-outputs/" + crypto.randomUUID().slice(0, 8) + "-" + safe
    const ext = safe.toLowerCase().split(".").pop()
    const mime = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "webp" ? "image/webp" : "image/png"
    files.set(virtualPath, new Blob([bytes], { type: mime }))
    if (IMAGE_EXTS.has(ext)) postMessage({ type: "media", path: virtualPath, bytes, mime })
    return virtualPath
  }
  const providers = createConfiguredProviders({
    settings,
    demo,
    io: { readBinary, saveArtifact },
  })
  return {
    demo,
    codex: providers.codex,
    agents: providers.agents,
    comfy: providers.comfy,
    sleep,
    readBinary,
    saveArtifact,
    async http(request, signal) {
      return performHttpRequest(request, signal)
    },
    async listDir({ dir = ".", extensions = [], recursive = false } = {}, signal) {
      signal?.throwIfAborted()
      const cleanDir = key(dir).replace(/^\.\/?/, "").replace(/\/+$/, "")
      const extSet = new Set(extensions)
      const list = []
      const images = []
      for (const name of [...files.keys()].sort()) {
        if (name.startsWith(".bpstudio-outputs/")) continue
        if (cleanDir) {
          if (!name.startsWith(cleanDir + "/")) continue
          const rest = name.slice(cleanDir.length + 1)
          if (!recursive && rest.includes("/")) continue
        } else if (!recursive && name.includes("/")) {
          continue
        }
        const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : ""
        if (extSet.size && !extSet.has(ext)) continue
        list.push({ kind: "file", path: name })
        if (IMAGE_EXTS.has(ext)) images.push({ kind: "image", path: name })
      }
      return { files: list, images }
    },
    async image(path) {
      if (!path) throw new Error("请设置图片路径")
      if (!simulated(path)) read(path)
      return { kind: "image", path }
    },
    async saveImage(image, outputPath, signal) {
      signal?.throwIfAborted()
      if (!image?.path) throw new Error("图片输入无效")
      if (simulated(image.path) || demo) return { kind: "image", path: outputPath }
      const bytes = await readBinary(image.path)
      const ext = outputPath.toLowerCase().split(".").pop()
      const mime = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "webp" ? "image/webp" : "image/png"
      files.set(key(outputPath), new Blob([bytes], { type: mime }))
      output(outputPath, bytes, mime, signal)
      return { kind: "image", path: outputPath }
    },
    async file(path) {
      read(path)
      return { kind: "file", path }
    },
    async readText(path) { return read(path).text() },
    async readExcel(path) {
      if (simulated(path)) return [{ 名称: "示例商品", 库存: 8 }]
      const ExcelJS = require("exceljs")
      const workbook = new ExcelJS.Workbook()
      await workbook.xlsx.load(await read(path).arrayBuffer())
      return firstSheetRows(workbook)
    },
    async writeExcel(name, rows, signal) {
      signal?.throwIfAborted()
      if (demo) return
      const ExcelJS = require("exceljs")
      const workbook = writeRowsToWorkbook(new ExcelJS.Workbook(), rows)
      const buffer = await workbook.xlsx.writeBuffer()
      output(name, buffer, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", signal)
    },
    async readXml(path) { return simulated(path) ? { root: {} } : parseXml(await read(path).text()) },
    async writeXml(name, value, signal) { output(name, encodeXml(value), "application/xml", signal) },
    async writeText(name, value, signal) { output(name, value, "text/plain", signal) },
  }
}

self.onmessage = async ({ data }) => {
  if (data === "cancel") { abort?.abort(); return }
  if (data?.type === "resume") {
    if (pendingResume && pendingResume.pauseId === data.pauseId) {
      const resume = pendingResume.resolve
      pendingResume = null
      resume(data)
    }
    return
  }
  const { doc, id, files, settings } = data
  abort = new AbortController()
  pendingResume = null
  let phase, message
  try {
    const result = await runBlueprint(doc, {
      runId: id,
      registry: createRegistry(),
      services: browserServices({ demo: doc.demo === true, files: new Map(files), settings }),
      signal: abort.signal,
      waitForResume,
      onEvent: (event) => postMessage(event),
    })
    phase = "completed"
    message = result.failures.length ? "流程结束 · " + result.failures.length + " 个节点走了失败分支"
      : doc.demo ? "演示完成 · 使用模拟文件服务" : "流程完成"
  } catch (error) {
    phase = abort.signal.aborted ? "stopped" : "failed"
    message = abort.signal.aborted ? "运行已停止" : error.message
  }
  postMessage({ type: "finished", runId: id, phase, message })
}
