"use strict"
const { runBlueprint } = require("../core/engine.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { IMAGE_EXTS } = require("../sdk/node.cjs")
const { WORKSPACE_ARTIFACTS, isArtifactPath, artifactGroup } = require("../sdk/artifact-paths.cjs")
const { compileBlueprintScript } = require("../sdk/bp-script.cjs")
const { summarizeBlueprintSignature } = require("../sdk/blueprint-tool.cjs")
const { readExcelBuffer, writeExcelBuffer, parseXml, encodeXml } = require("../adapters/formats.cjs")
const { createConfiguredProviders, sleep, performHttpRequest } = require("../host/providers.cjs")

const MIME_BY_EXT = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  avif: "image/avif",
  ico: "image/x-icon",
  tiff: "image/tiff",
  tif: "image/tiff",
  heic: "image/heic",
  heif: "image/heif",
  json: "application/json",
  xml: "application/xml",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  html: "text/html",
  pdf: "application/pdf",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  glb: "model/gltf-binary",
  gltf: "model/gltf+json",
  fbx: "application/octet-stream",
  obj: "text/plain",
  bvh: "text/plain",
}

function mimeForPath(filename) {
  const clean = String(filename || "").toLowerCase()
  const ext = clean.includes(".") ? clean.split(".").pop() : ""
  return MIME_BY_EXT[ext] ?? "application/octet-stream"
}

function jsonSafe(value) {
  const seen = new WeakSet()
  try {
    return JSON.parse(JSON.stringify(value, (_key, current) => {
      if (typeof current === "bigint") return current.toString()
      if (current && typeof current === "object") {
        if (seen.has(current)) return "[Circular]"
        seen.add(current)
      }
      return current
    }))
  } catch {
    return String(value)
  }
}

function formatScriptResult(value, logs) {
  const stdout = logs.join("\n")
  let json = null
  let text = ""
  let result = null
  if (value === undefined || value === null) {
    json = null; text = ""; result = null
  } else if (typeof value === "string") {
    text = value
    result = value
    try { json = JSON.parse(value) } catch { json = value }
  } else if (typeof value === "number" || typeof value === "boolean") {
    text = String(value)
    json = value
    result = value
  } else {
    json = jsonSafe(value)
    text = typeof json === "string" ? json : JSON.stringify(json, null, 2)
    result = json
  }
  return { result, json, text, stdout }
}

function runIsolatedWebScript(code, safeInput, safeInputs, timeoutMs, signal) {
  const source = [
    '"use strict";',
    "const _post = self.postMessage.bind(self);",
    "for (const k of ['fetch','XMLHttpRequest','WebSocket','EventSource','importScripts','Worker','SharedWorker','indexedDB','caches','BroadcastChannel','postMessage']) {",
    "  try { Object.defineProperty(self, k, { value: undefined, configurable: false, writable: false }) } catch { try { self[k] = undefined } catch {} }",
    "}",
    "self.onmessage = (ev) => {",
    "  const { input, inputs } = ev.data || {};",
    "  const logs = [];",
    "  const log = (...args) => {",
    "    const line = args.map((item) => (typeof item === 'string' ? item : (() => { try { return JSON.stringify(item) } catch { return String(item) } })())).join(' ');",
    "    if (logs.length < 200) logs.push(line);",
    "  };",
    "  const safeConsole = Object.freeze({ log, info: log, warn: log, error: log });",
    "  try {",
    "    const value = (function(input, inputs, log, console, window, self, globalThis) {",
    '      "use strict";',
    String(code ?? ""),
    "    })(input, inputs, log, safeConsole, undefined, undefined, undefined);",
    "    if (value && typeof value.then === 'function') {",
    "      _post({ ok: false, error: 'JS 沙箱脚本仅支持同步数据变换，不支持返回 Promise' });",
    "      return;",
    "    }",
    "    _post({ ok: true, value, logs });",
    "  } catch (err) {",
    "    _post({ ok: false, error: err && err.message ? err.message : String(err) });",
    "  }",
    "};",
  ].join("\n")
  const blobUrl = URL.createObjectURL(new Blob([source], { type: "text/javascript" }))
  const sub = new Worker(blobUrl)
  return new Promise((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      try { sub.terminate() } catch {}
      try { URL.revokeObjectURL(blobUrl) } catch {}
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(signal?.reason ?? new Error("运行已停止"))
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error("JS 脚本执行超时（超过 " + timeoutMs + " ms）"))
    }, timeoutMs)
    signal?.addEventListener("abort", onAbort, { once: true })
    sub.onmessage = ({ data }) => {
      if (settled) return
      settled = true
      cleanup()
      if (data?.ok) resolve(formatScriptResult(data.value, data.logs ?? []))
      else reject(new Error(data?.error || "JS 脚本执行失败"))
    }
    sub.onerror = (err) => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error(err?.message || "JS 沙箱执行出错"))
    }
    sub.postMessage({ input: safeInput, inputs: safeInputs })
  })
}

let abort
let pendingResume = null
const pendingRenders = new Map()

function requestModel3dRender(payload, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error("运行已停止")); return }
    const requestId = crypto.randomUUID()
    const onAbort = () => {
      if (pendingRenders.delete(requestId)) reject(signal.reason ?? new Error("运行已停止"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    pendingRenders.set(requestId, {
      resolve,
      reject,
      cleanup: () => signal?.removeEventListener("abort", onAbort),
    })
    postMessage({ type: "render-model3d-request", requestId, payload })
  })
}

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

function browserServices({ demo, files, settings, artifactScope }) {
  const key = (name) => String(name).replace(/\\/g, "/")
  const simulated = (name) => demo && !files.has(key(name))
  const read = (name) => {
    const file = files.get(key(name))
    if (!file) {
      const error = new Error("请在浏览器中重新选择输入文件：" + name)
      error.code = "ENOENT"
      throw error
    }
    return file
  }
  const output = (name, data, mime, signal) => {
    signal?.throwIfAborted()
    if (!demo) postMessage({ type: "artifact", name, data, mime })
  }
  const readBinary = async (name) => new Uint8Array(await read(name).arrayBuffer())
  const writeBinary = async (name, bytes, signal) => {
    signal?.throwIfAborted()
    const clean = key(name)
    const rawBytes = bytes instanceof Uint8Array ? bytes : new TextEncoder().encode(String(bytes ?? ""))
    const ext = clean.includes(".") ? clean.toLowerCase().split(".").pop() : ""
    const mime = mimeForPath(clean)
    files.set(clean, new Blob([rawBytes], { type: mime }))
    postMessage({ type: "generated-file", path: clean, bytes: rawBytes, mime, image: IMAGE_EXTS.includes(ext) })
    output(clean.split("/").pop() || clean, rawBytes, mime, signal)
    return clean
  }
  const renderModel3dFrames = async (request = {}, signal) => {
    signal?.throwIfAborted()
    if (request.task === "video-to-motion") {
      const videoPath = typeof request.videoPath === "string" ? request.videoPath.trim() : ""
      if (!videoPath) throw new Error("请提供有效的视频文件路径 (.mp4 / .webm / .mov)")
      const videoBytes = await readBinary(videoPath)
      if (videoBytes.byteLength > 200 * 1024 * 1024) {
        throw new Error("视频文件超过 200 MB 上限，请先裁剪或压缩后再提取动作")
      }
      const videoName = videoPath.split(/[\\/]/).pop() || videoPath
      const videoExt = videoName.includes(".") ? videoName.split(".").pop().toLowerCase() : "mp4"
      return requestModel3dRender({
        task: "video-to-motion",
        video: { name: videoName, ext: videoExt, bytes: videoBytes },
        name: typeof request.name === "string" ? request.name : videoName,
        fps: Number(request.fps) || 24,
        startSec: Number(request.startSec) || 0,
        endSec: Number(request.endSec) || 0,
        maxFrames: Number(request.maxFrames) || 1800,
        mirror: request.mirror === true,
        rootMotion: request.rootMotion !== false,
        smoothness: Number.isFinite(Number(request.smoothness)) ? Number(request.smoothness) : 0.48,
      }, signal)
    }
    const modelPath = typeof request.modelPath === "string" ? request.modelPath.trim() : ""
    if (!modelPath) throw new Error("请提供有效的 3D 模型文件路径")
    const modelBytes = await readBinary(modelPath)
    const modelExt = modelPath.includes(".") ? modelPath.split(".").pop().toLowerCase() : "glb"
    const clips = []
    for (const clip of Array.isArray(request.clips) ? request.clips : []) {
      signal?.throwIfAborted()
      const clipPath = typeof clip?.path === "string" ? clip.path.trim() : ""
      const bytes = clipPath ? await readBinary(clipPath) : null
      const ext = clipPath && clipPath.includes(".") ? clipPath.split(".").pop().toLowerCase() : ""
      clips.push({
        id: String(clip?.id || clip?.name || "anim_" + clips.length),
        name: String(clip?.name || clip?.id || "anim_" + clips.length),
        ext,
        bytes,
        embeddedIndex: Number.isInteger(clip?.embeddedIndex) ? clip.embeddedIndex : -1,
        embeddedClipName: typeof clip?.embeddedClipName === "string" ? clip.embeddedClipName : "",
        fps: Number(clip?.fps) || 16,
        maxFrames: Number(clip?.maxFrames) || 64,
        startTime: Number(clip?.startTime) || 0,
        endTime: Number.isFinite(clip?.endTime) ? Number(clip.endTime) : null,
        retargetMode: String(clip?.retargetMode || "auto"),
        events: Array.isArray(clip?.events) ? clip.events : [],
      })
    }
    const props = []
    for (const prop of Array.isArray(request.props) ? request.props.slice(0, 4) : []) {
      signal?.throwIfAborted()
      const propPath = typeof prop?.path === "string" ? prop.path.trim() : ""
      if (!propPath) continue
      const bytes = await readBinary(propPath)
      const ext = propPath.includes(".") ? propPath.split(".").pop().toLowerCase() : "glb"
      props.push({
        name: propPath.split(/[\\/]/).pop() || propPath,
        ext,
        bytes,
        bone: String(prop?.bone || "righthand"),
        grip: String(prop?.grip || "bottom"),
        scale: Number.isFinite(Number(prop?.scale)) ? Number(prop.scale) : 0.68,
        offset: prop?.offset,
        rotation: prop?.rotation,
      })
    }
    const vfx = []
    for (const item of Array.isArray(request.vfx) ? request.vfx.slice(0, 12) : []) {
      signal?.throwIfAborted()
      if (!item || typeof item !== "object") continue
      const imgPath = typeof item.imagePath === "string" ? item.imagePath.trim() : ""
      const imageBytes = imgPath ? await readBinary(imgPath) : null
      const ext = imgPath && imgPath.includes(".") ? imgPath.split(".").pop().toLowerCase() : ""
      const imageMime = ext === "webp" ? "image/webp" : (ext === "jpg" || ext === "jpeg" ? "image/jpeg" : "image/png")
      vfx.push({
        regionName: String(item.regionName || ""),
        preset: String(item.preset || "glow"),
        color: String(item.color || "#ffd866"),
        size: Number.isFinite(Number(item.size)) ? Number(item.size) : 192,
        screenAlpha: item.screenAlpha === true,
        ...(imageBytes ? { imageBytes, imageMime } : {}),
      })
    }
    return requestModel3dRender({
      model: { name: modelPath.split(/[\\/]/).pop() || modelPath, ext: modelExt, bytes: modelBytes },
      clips,
      props,
      vfx,
      vfxLayers: Array.isArray(request.vfxLayers) ? request.vfxLayers : undefined,
      generateReviewSheet: request.generateReviewSheet === true,
      physics: request.physics && typeof request.physics === "object" ? request.physics : undefined,
      exportSockets: request.exportSockets !== false,
      width: Number(request.width) || 384,
      height: Number(request.height) || 384,
      yawDeg: Number.isFinite(request.yawDeg) ? Number(request.yawDeg) : 90,
      pitchDeg: Number.isFinite(request.pitchDeg) ? Number(request.pitchDeg) : 8,
      zoom: Number(request.zoom) || 1,
      unlit: request.unlit !== false,
      shading: String(request.shading || (request.unlit === false ? "lit" : "unlit")),
      outlineMode: typeof request.outlineMode === "string" ? request.outlineMode : "",
      outlineWidth: Number.isFinite(Number(request.outlineWidth)) ? Number(request.outlineWidth) : 0,
      outlineColor: String(request.outlineColor || "#24191e"),
      interiorInk: Number.isFinite(Number(request.interiorInk)) ? Number(request.interiorInk) : undefined,
      flatness: Number.isFinite(Number(request.flatness)) ? Number(request.flatness) : undefined,
      sharpen: Number.isFinite(Number(request.sharpen)) ? Number(request.sharpen) : undefined,
      flipX: request.flipX === true,
      padding: Number.isFinite(request.padding) ? Number(request.padding) : 4,
      maxAtlasSize: Number(request.maxAtlasSize) || 4096,
      trimAlpha: request.trimAlpha !== false,
    }, signal)
  }
  const saveArtifact = async (filename, bytes, signal) => {
    signal?.throwIfAborted()
    const safe = String(filename || "artifact.bin").split(/[\\/]/).pop().replace(/[<>:"|?*]/g, "_")
    const group = await artifactGroup(artifactScope.name, artifactScope.id)
    const virtualPath = WORKSPACE_ARTIFACTS + "/" + group + "/" + crypto.randomUUID().slice(0, 8) + "-" + safe
    const ext = safe.includes(".") ? safe.toLowerCase().split(".").pop() : ""
    const mime = mimeForPath(safe)
    files.set(virtualPath, new Blob([bytes], { type: mime }))
    postMessage({ type: "generated-file", path: virtualPath, bytes, mime, image: IMAGE_EXTS.includes(ext) })
    return virtualPath
  }
  const providers = createConfiguredProviders({
    settings,
    demo,
    io: { readBinary, saveArtifact },
  })
  return {
    demo,
    durableArtifacts: false,
    agents: providers.agents,
    pluginConfigs: structuredClone(settings?.pluginConfigs ?? {}),
    sleep,
    readBinary,
    writeBinary,
    saveArtifact,
    renderModel3dFrames,
    async http(request, signal) {
      return performHttpRequest(request, signal)
    },
    async runScript(request, signal) {
      signal?.throwIfAborted()
      if (request?.language === "python") {
        throw new Error("Python 脚本模式仅支持在桌面版或 CLI 环境中运行，Web 版请切换为 JavaScript 模式")
      }
      const code = String(request?.code ?? "")
      const timeoutMs = Math.max(500, Math.min(30000, Number(request?.timeoutMs) || 10000))
      const safeInput = request?.input === undefined ? undefined : structuredClone(request.input)
      const safeInputs = structuredClone(request?.inputs ?? {})
      if (typeof Worker === "function" && typeof Blob === "function" && typeof URL?.createObjectURL === "function") {
        try {
          return await runIsolatedWebScript(code, safeInput, safeInputs, timeoutMs, signal)
        } catch (err) {
          if (signal?.aborted || /超时|Promise|SyntaxError|ReferenceError|TypeError|RangeError/.test(String(err?.message))) {
            throw err
          }
          // Fall back to hardened in-worker evaluator when nested Blob Workers are disallowed by host policy.
        }
      }
      if (/\b(?:constructor|__proto__|prototype|Function|eval|importScripts)\b/.test(code)) {
        throw new Error("当前浏览器环境禁用了嵌套 Worker 沙箱，脚本中禁止访问 constructor/Function/eval 等逃逸属性")
      }
      const logs = []
      const log = (...args) => {
        const line = args.map((item) => (typeof item === "string" ? item : (() => { try { return JSON.stringify(item) } catch { return String(item) } })())).join(" ")
        if (logs.length < 200) logs.push(line)
      }
      const fn = new Function(
        "input", "inputs", "log", "console",
        "window", "self", "globalThis", "fetch", "importScripts", "postMessage", "Worker", "XMLHttpRequest", "WebSocket",
        '"use strict";\n' + code
      )
      const value = fn(safeInput, safeInputs, log, Object.freeze({ log, info: log, warn: log, error: log }))
      if (value && typeof value.then === "function") {
        throw new Error("JS 沙箱脚本仅支持同步数据变换，不支持返回 Promise")
      }
      return formatScriptResult(value, logs)
    },
    async listDir({ dir = ".", extensions = [], recursive = false } = {}, signal) {
      signal?.throwIfAborted()
      const cleanDir = key(dir).replace(/^\.\/?/, "").replace(/\/+$/, "")
      const extSet = new Set(extensions)
      const list = []
      const images = []
      for (const name of [...files.keys()].sort()) {
        if (isArtifactPath(name)) continue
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
        if (IMAGE_EXTS.includes(ext)) images.push({ kind: "image", path: name })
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
      if (demo) return { kind: "image", path: outputPath }
      const bytes = await readBinary(image.path)
      const mime = mimeForPath(outputPath)
      files.set(key(outputPath), new Blob([bytes], { type: mime }))
      postMessage({ type: "generated-file", path: key(outputPath), bytes, mime, image: true })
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
      return readExcelBuffer(await read(path).arrayBuffer())
    },
    async writeExcel(name, rows, signal) {
      signal?.throwIfAborted()
      if (demo) return
      const buffer = await writeExcelBuffer(rows)
      output(name, buffer, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", signal)
    },
    async readXml(path) { return simulated(path) ? { root: {} } : parseXml(await read(path).text()) },
    async writeXml(name, value, signal) { output(name, encodeXml(value), "application/xml", signal) },
    async writeText(name, value, signal) { output(name, value, "text/plain", signal) },
  }
}

function createBrowserBlueprintLoader({ files, registry }) {
  const norm = (p) => String(p || "").replace(/\\/g, "/").replace(/^\.\/?/, "").replace(/\/+$/, "")
  const safeNorm = (p) => {
    const parts = String(p || "").replace(/\\/g, "/").trim().split("/").filter(Boolean)
    const resolved = []
    for (const part of parts) {
      if (part === ".") continue
      if (part === "..") throw new Error("蓝图目录路径不能越界：..")
      resolved.push(part)
    }
    return resolved.join("/")
  }
  return {
    async list({ dir = "", baseDir = "", recursive = true } = {}) {
      const base = safeNorm(baseDir)
      const sub = safeNorm(dir)
      const prefix = !sub ? base
        : !base ? sub
        : (sub === base || sub.startsWith(base + "/")) ? sub
        : base + "/" + sub
      const blueprints = []
      for (const name of [...files.keys()].sort()) {
        const clean = norm(name)
        if (!clean.toLowerCase().endsWith(".bp.js") || isArtifactPath(clean)) continue
        if (prefix) {
          if (!clean.startsWith(prefix + "/")) continue
          const rest = clean.slice(prefix.length + 1)
          if (!recursive && rest.includes("/")) continue
        } else if (!recursive && clean.includes("/")) {
          continue
        }
        try {
          const text = (await files.get(name).text()).replace(/^\uFEFF/, "")
          const parsed = compileBlueprintScript(text, registry, { allowMissingPlugins: true })
          blueprints.push(summarizeBlueprintSignature(parsed, { relPath: clean }))
        } catch (error) {
          blueprints.push({ path: clean, name: clean.split("/").pop().replace(/\.bp\.js$/i, ""), parseError: error?.message || "无法解析蓝图脚本" })
        }
        if (blueprints.length >= 100) break
      }
      return {
        blueprints,
        ...(!files.size ? { note: "请先在浏览器中点击「工作目录…」选择包含 .bp.js 的文件夹以发现外部蓝图。" } : {}),
      }
    },
    async load(relPath, { baseDir = "" } = {}) {
      const base = safeNorm(baseDir)
      const rawTarget = safeNorm(relPath)
      if (!rawTarget) throw new Error("外部蓝图路径无效：" + relPath)
      let target = rawTarget
      if (base && target !== base && !target.startsWith(base + "/")) {
        const scoped = base + "/" + target
        if (files.has(scoped)) target = scoped
        else throw new Error("目标蓝图路径超出允许目录：" + relPath)
      }
      if (!target.toLowerCase().endsWith(".bp.js")) throw new Error("只能调用 .bp.js 蓝图文件：" + relPath)
      const file = files.get(target)
      if (!file) throw new Error("浏览器工作区中找不到外部蓝图：" + target)
      const source = (await file.text()).replace(/^\uFEFF/, "")
      const doc = compileBlueprintScript(source, registry, { allowMissingPlugins: false })
      return { doc, file: target, relPath: target }
    },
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
  if (data?.type === "render-model3d-response" && pendingRenders.has(data.requestId)) {
    const req = pendingRenders.get(data.requestId)
    pendingRenders.delete(data.requestId)
    req.cleanup()
    if (data.ok) req.resolve(data.result)
    else req.reject(new Error(data.error || "3D 离屏帧渲染失败"))
    return
  }
  const { doc, id, tabId, singleNode, pinnedOutputs = null, trigger = null, files, settings } = data
  abort = new AbortController()
  pendingResume = null
  let phase, message
  try {
    const fileMap = new Map(files)
    const registry = createRegistry()
    const blueprintLoader = createBrowserBlueprintLoader({ files: fileMap, registry })
    const result = await runBlueprint(doc, {
      runId: id,
      nodeRun: singleNode,
      pinnedOutputs,
      trigger,
      shareReplayOutputs: true,
      captureInputs: true,
      registry,
      blueprintLoader,
      services: browserServices({ demo: doc.demo === true, files: fileMap, settings, artifactScope: { name: doc.name, id: tabId } }),
      signal: abort.signal,
      waitForResume,
      onEvent: (event) => postMessage(event),
    })
    phase = "completed"
    message = singleNode?.mode === "from" ? "从此节点运行完成" + (result.failures.length ? " · " + result.failures.length + " 个节点走了失败分支" : "")
      : singleNode ? "单节点运行完成" : result.failures.length ? "流程结束 · " + result.failures.length + " 个节点走了失败分支"
      : doc.demo ? "演示完成 · 使用模拟文件服务" : "流程完成"
  } catch (error) {
    phase = abort.signal.aborted ? "stopped" : "failed"
    message = abort.signal.aborted ? "运行已停止" : error.message
  }
  postMessage({ type: "finished", runId: id, phase, message })
}
