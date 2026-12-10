"use strict"
const fs = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")
const { spawn } = require("node:child_process")
const { randomUUID } = require("node:crypto")
const { readExcelBuffer, writeExcelBuffer, parseXml, encodeXml } = require("../adapters/formats.cjs")
const { IMAGE_EXTS } = require("../sdk/node.cjs")
const { normalizeSettings, createConfiguredProviders, sleep, performHttpRequest } = require("./providers.cjs")
const { PROVIDER_PRESETS, createCliRunnerRegistry } = require("./agent-runtime.cjs")
const { parseSkillMarkdown } = require("./skills.cjs")
const { createHttpMcpClient } = require("./mcp.cjs")
const { createStdioMcpClient } = require("./mcp-stdio.cjs")
const { listCliServices } = require("./cli-services.cjs")
const { createEngineeringOps } = require("./engineering-ops.cjs")
const { runControlledScript } = require("./script-runner.cjs")
const { captureWorkspaceSnapshot, diffWorkspaceSnapshot } = require("./workspace-diff.cjs")
const { atomicWriteFile } = require("./atomic-write.cjs")
const { filterChildEnv, isInsideDir } = require("../sdk/exec-safety.cjs")
const { WORKSPACE_ARTIFACTS, isArtifactPath, artifactGroup } = require("../sdk/artifact-paths.cjs")

const IMAGE_EXT_SET = new Set(IMAGE_EXTS)

function inside(root, target) {
  if (!isInsideDir(root, target)) {
    throw new Error("文件路径超出当前工作目录，请切换工作目录")
  }
  return target
}

function splitCommandArgs(raw) {
  if (Array.isArray(raw)) return raw.map((item) => String(item))
  const text = String(raw ?? "")
  const out = []
  let current = ""
  let quote = null
  let hasToken = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === quote) quote = null
      else if (quote === '"' && ch === "\\" && i + 1 < text.length && (text[i + 1] === '"' || text[i + 1] === "\\")) {
        current += text[++i]
      } else {
        current += ch
      }
      hasToken = true
      continue
    }
    if ((ch === '"' || ch === "'") && (!hasToken || current.endsWith("="))) {
      quote = ch
      hasToken = true
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        out.push(current)
        current = ""
        hasToken = false
      }
    } else {
      current += ch
      hasToken = true
    }
  }
  if (hasToken) out.push(current)
  return out
}

function resolveEnvApiKey(envKeys = []) {
  for (const key of envKeys) {
    if (process.env[key]) return process.env[key]
  }
  return ""
}

function settingsWithEnv(settings) {
  const normalized = normalizeSettings(settings)
  const providers = {}
  for (const [id, entry] of Object.entries(normalized.providers)) {
    const envKeys = PROVIDER_PRESETS[id]?.envKeys ?? []
    providers[id] = {
      ...entry,
      apiKey: entry.apiKey || resolveEnvApiKey(envKeys),
    }
  }
  return normalizeSettings({
    ...normalized,
    providers,
  })
}

async function discoverWorkspaceSkills(root) {
  if (!root) return []
  const discovered = []
  const seen = new Set()
  const roots = [path.join(root, "skills"), path.join(root, ".agents", "skills")]
  for (const dir of roots) {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const skillFile = path.join(dir, entry.name, "SKILL.md")
      const content = await fs.readFile(skillFile, "utf8").catch(() => null)
      if (!content) continue
      const parsed = parseSkillMarkdown(content, entry.name)
      if (seen.has(parsed.id)) continue
      seen.add(parsed.id)
      discovered.push({ ...parsed, source: "workspace" })
    }
  }
  return discovered
}

function createServices({ root, demo = false, settings, agents, importedFiles = [], artifactScope = {}, fetchImpl, mcpClientFactory, cliRunners, codexCliRunner, antigravityCliRunner, providerRegistry, renderModel3d = null } = {}) {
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
    await atomicWriteFile(target, data, { prefix: ".blueprint-", signal })
  }

  async function writeFile(input, text, signal) {
    signal?.throwIfAborted()
    if (demo) return
    const target = await ensureParentInsideWorkspace(input)
    await atomicWriteBytes(target, Buffer.from(text, "utf8"), signal)
  }

  async function readBinary(input) {
    const resolved = await checkedPath(input)
    return new Uint8Array(await fs.readFile(resolved))
  }

  async function ensureParentInsideWorkspace(input) {
    if (typeof input !== "string" || !input.trim()) throw new Error("请设置文件路径")
    if (!root) throw new Error("请先选择工作目录")
    const base = await fs.realpath(root)
    const target = inside(base, path.resolve(base, input))
    const relParent = path.relative(base, path.dirname(target))
    let folder = base
    if (relParent && relParent !== ".") {
      for (const part of relParent.split(path.sep).filter(Boolean)) {
        const next = inside(base, path.join(folder, part))
        await fs.mkdir(next).catch((error) => { if (error.code !== "EEXIST") throw error })
        folder = inside(base, await fs.realpath(next))
      }
    }
    return path.join(folder, path.basename(target))
  }

  async function writeBinary(input, bytes, signal) {
    signal?.throwIfAborted()
    if (demo) return String(input)
    const target = await ensureParentInsideWorkspace(input)
    const buf = bytes instanceof Uint8Array
      ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : Buffer.from(String(bytes ?? ""), "utf8")
    await atomicWriteBytes(target, buf, signal)
    const canonical = await fs.realpath(target)
    selectedFiles.add(canonical)
    return canonical
  }

  async function renderModel3dFrames(request = {}, signal) {
    signal?.throwIfAborted()
    if (typeof renderModel3d !== "function") {
      throw new Error("当前运行环境不支持 3D 离屏渲染或视频动作提取（请在桌面版或 Web 浏览器版 BP Studio 中运行）")
    }
    if (request.task === "video-to-motion") {
      const videoPath = typeof request.videoPath === "string" ? request.videoPath.trim() : ""
      if (!videoPath) throw new Error("请提供有效的视频文件路径 (.mp4 / .webm / .mov)")
      const videoBytes = await readBinary(videoPath)
      if (videoBytes.byteLength > 200 * 1024 * 1024) {
        throw new Error("视频文件超过 200 MB 上限，请先裁剪或压缩后再提取动作")
      }
      const videoExt = path.extname(videoPath).replace(/^\./, "").toLowerCase() || "mp4"
      return renderModel3d({
        task: "video-to-motion",
        video: { name: path.basename(videoPath), ext: videoExt, bytes: videoBytes },
        name: typeof request.name === "string" ? request.name : path.basename(videoPath),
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
    const modelExt = path.extname(modelPath).replace(/^\./, "").toLowerCase() || "glb"
    const rawClips = Array.isArray(request.clips) ? request.clips : []
    const clips = []
    for (const clip of rawClips) {
      signal?.throwIfAborted()
      const clipPath = typeof clip?.path === "string" ? clip.path.trim() : ""
      const bytes = clipPath ? await readBinary(clipPath) : null
      const ext = clipPath ? (path.extname(clipPath).replace(/^\./, "").toLowerCase() || "glb") : ""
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
      const ext = path.extname(propPath).replace(/^\./, "").toLowerCase() || "glb"
      props.push({
        name: path.basename(propPath),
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
      const ext = imgPath ? path.extname(imgPath).replace(/^\./, "").toLowerCase() : ""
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
    return renderModel3d({
      model: { name: path.basename(modelPath), ext: modelExt, bytes: modelBytes },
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

  async function saveArtifact(filename, bytes, signal) {
    signal?.throwIfAborted()
    const clean = path.basename(String(filename || "artifact.bin")).replace(/[<>:"/\\|?*]/g, "_")
    const ext = path.extname(clean)
    const stem = ext ? clean.slice(0, -ext.length) : clean
    const blueprintFile = artifactScope.file && await fs.realpath(artifactScope.file).catch(() => path.resolve(artifactScope.file))
    const groupName = blueprintFile ? path.basename(blueprintFile).replace(/\.bp\.js$/i, "") : artifactScope.name
    const identity = blueprintFile && process.platform === "win32" ? blueprintFile.toLowerCase() : blueprintFile || artifactScope.id
    const group = await artifactGroup(groupName, identity)
    const base = await fs.realpath(root || os.tmpdir())
    const storage = root ? WORKSPACE_ARTIFACTS : "bpstudio-artifacts"
    let folder = base
    for (const part of [...storage.split("/"), group]) {
      const next = path.join(folder, part)
      await fs.mkdir(next).catch((error) => { if (error.code !== "EEXIST") throw error })
      folder = inside(base, await fs.realpath(next))
    }
    const target = path.join(folder, stem + "-" + randomUUID().slice(0, 8) + ext)
    await atomicWriteBytes(target, Buffer.from(bytes), signal)
    const canonical = await fs.realpath(target)
    selectedFiles.add(canonical)
    return canonical
  }

  const resolvedSettings = settingsWithEnv(settings)
  const nodeMcpFactory = mcpClientFactory ?? ((server) => (
    server.transport === "stdio"
      ? createStdioMcpClient(server, { cwd: root, allowedEnvVars: resolvedSettings.security?.allowedExecEnvVars ?? [] })
      : createHttpMcpClient(server, fetchImpl)
  ))
  const resolvedCliRunners = cliRunners && typeof cliRunners.get === "function"
    ? cliRunners
    : createCliRunnerRegistry(cliRunners)
  const explicitRunners = { "codex-cli": codexCliRunner, "antigravity-cli": antigravityCliRunner }
  const allowedEnvVars = resolvedSettings.security?.allowedExecEnvVars ?? []
  for (const desc of listCliServices()) {
    if (resolvedCliRunners.has(desc.authMode)) continue
    const explicit = explicitRunners[desc.authMode]
    const providerCfg = resolvedSettings.providers?.[desc.providerId] ?? {}
    resolvedCliRunners.register(desc.authMode, explicit ?? desc.createRunner({
      root,
      cliPath: providerCfg.cliPath,
      sandbox: providerCfg.sandbox,
      allowedEnvVars,
    }))
  }

  const providers = createConfiguredProviders({
    settings: resolvedSettings,
    demo,
    io: { readBinary, saveArtifact, durableArtifacts: true },
    agents,
    mcpClientFactory: nodeMcpFactory,
    loadWorkspaceSkills: () => discoverWorkspaceSkills(root),
    cliRunners: resolvedCliRunners,
    providerRegistry,
    fetchImpl,
  })

  const engineering = createEngineeringOps({
    getRoot: () => root,
    inside,
    checkedPath,
    demo,
    getAllowedDirs: () => resolvedSettings.security?.allowedExecDirs ?? [],
    getAllowedEnvVars: () => resolvedSettings.security?.allowedExecEnvVars ?? [],
  })

  return {
    demo,
    durableArtifacts: true,
    agents: providers.agents,
    pluginConfigs: structuredClone(resolvedSettings.pluginConfigs ?? {}),
    sleep,
    readBinary,
    writeBinary,
    saveArtifact,
    renderModel3dFrames,
    ...engineering,
    async http(request, signal) {
      return performHttpRequest(request, signal, fetchImpl)
    },
    async runScript(request, signal) {
      const { env } = filterChildEnv(
        process.env,
        resolvedSettings.security?.allowedExecEnvVars,
        { PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" }
      )
      return runControlledScript(request, { cwd: root, env }, signal)
    },
    async snapshotWorkspace(signal) {
      if (demo || !root) return null
      return captureWorkspaceSnapshot(root, { signal })
    },
    async diffWorkspace(before, signal) {
      if (demo || !before) return null
      return diffWorkspaceSnapshot(before, { signal })
    },
    async listDir({ dir = ".", extensions = [], recursive = false } = {}, signal) {
      signal?.throwIfAborted()
      if (!root) throw new Error("请先选择工作目录")
      const base = await fs.realpath(root)
      const targetDir = inside(base, await fs.realpath(inside(base, path.resolve(base, dir))))
      const extSet = new Set(extensions)
      const files = []
      const images = []
      async function walk(current) {
        signal?.throwIfAborted()
        const entries = await fs.readdir(current, { withFileTypes: true })
        entries.sort((a, b) => a.name.localeCompare(b.name))
        for (const entry of entries) {
          const full = path.join(current, entry.name)
          if (entry.name.startsWith(".blueprint-") || isArtifactPath(path.relative(base, full))) continue
          if (entry.isDirectory()) {
            if (recursive) await walk(full)
            continue
          }
          if (!entry.isFile()) continue
          const ext = path.extname(entry.name).replace(/^\./, "").toLowerCase()
          if (extSet.size && !extSet.has(ext)) continue
          const canonical = inside(base, await fs.realpath(full))
          files.push({ kind: "file", path: canonical })
          if (IMAGE_EXT_SET.has(ext)) images.push({ kind: "image", path: canonical })
        }
      }
      await walk(targetDir)
      return { files, images }
    },
    async exec({ command, args = "", cwd: customCwd = "", timeoutMs = 30000, onLine } = {}, signal) {
      signal?.throwIfAborted()
      const rawCwd = String(customCwd || "").trim()
      const rootReal = root ? await fs.realpath(root) : null
      const allowedRoots = []
      if (rootReal) allowedRoots.push(rootReal)
      for (const extraDir of resolvedSettings.security?.allowedExecDirs ?? []) {
        try {
          const resolvedExtra = await fs.realpath(path.resolve(extraDir))
          const extraStat = await fs.stat(resolvedExtra)
          if (extraStat.isDirectory()) allowedRoots.push(resolvedExtra)
        } catch {}
      }
      let cwd
      if (rawCwd) {
        if (!allowedRoots.length) throw new Error("执行本地命令前请先选择工作目录")
        const candidate = path.isAbsolute(rawCwd) ? path.resolve(rawCwd) : path.resolve(rootReal || allowedRoots[0], rawCwd)
        let st
        try { st = await fs.stat(candidate) } catch { throw new Error("命令执行目录不存在：" + candidate) }
        if (!st.isDirectory()) throw new Error("命令执行目录不是有效文件夹：" + candidate)
        const resolvedCwd = await fs.realpath(candidate)
        if (!allowedRoots.some((base) => isInsideDir(base, resolvedCwd))) {
          throw new Error("命令执行目录超出允许范围：「" + resolvedCwd + "」不在当前工作目录内。如需跨目录执行，请在「设置 → 安全策略」中将该目录加入白名单。")
        }
        cwd = resolvedCwd
      } else {
        if (!rootReal) throw new Error("执行本地命令前请先选择工作目录")
        cwd = rootReal
      }
      const { env: safeEnv } = filterChildEnv(
        process.env,
        resolvedSettings.security?.allowedExecEnvVars,
        { PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" }
      )
      const argList = splitCommandArgs(args)
      const utf8Strict = new TextDecoder("utf-8", { fatal: true })
      const gbkDecoder = process.platform === "win32" ? new TextDecoder("gb18030") : null
      const decodeBytes = (buf) => {
        if (typeof buf === "string") return buf
        try {
          return utf8Strict.decode(buf)
        } catch {
          return gbkDecoder ? gbkDecoder.decode(buf) : buf.toString("utf8")
        }
      }
      return new Promise((resolve, reject) => {
        const child = spawn(command, argList, {
          cwd,
          env: safeEnv,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        })
        let stdout = ""
        let stderr = ""
        let outPending = Buffer.alloc(0)
        let errPending = Buffer.alloc(0)
        let settled = false
        const MAX_CAPTURE = 512 * 1024
        const appendTail = (current, chunk) => {
          const next = current + chunk
          return next.length > MAX_CAPTURE ? next.slice(next.length - MAX_CAPTURE) : next
        }
        const killChild = () => {
          try { child.stdout?.destroy() } catch {}
          try { child.stderr?.destroy() } catch {}
          if (process.platform === "win32" && child.pid) {
            try { spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true }).unref() } catch {}
          }
          try { child.kill() } catch {}
          try { child.unref() } catch {}
        }
        const finish = (err, res) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener("abort", onAbort)
          if (err) reject(err)
          else resolve(res)
        }
        const onAbort = () => {
          killChild()
          finish(signal?.reason ?? new Error("命令执行已取消"))
        }
        signal?.addEventListener("abort", onAbort, { once: true })
        const timer = setTimeout(() => {
          killChild()
          finish(new Error("本地命令执行超时 (" + timeoutMs + " ms)"))
        }, Math.max(200, timeoutMs))
        timer.unref?.()
        const emitDecoded = (text, isErr, emitLines) => {
          if (!text) return
          if (isErr) stderr = appendTail(stderr, text)
          else stdout = appendTail(stdout, text)
          if (emitLines && typeof onLine === "function") {
            const trimmed = text.replace(/\r?\n$/, "").trim()
            if (trimmed) onLine(trimmed, isErr)
          }
        }
        const pushChunk = (rawChunk, isErr) => {
          const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(String(rawChunk))
          let pending = Buffer.concat([isErr ? errPending : outPending, buf])
          let start = 0
          let nl = pending.indexOf(0x0a, start)
          while (nl !== -1) {
            const lineSlice = pending.subarray(start, nl + 1)
            emitDecoded(decodeBytes(lineSlice), isErr, true)
            start = nl + 1
            nl = pending.indexOf(0x0a, start)
          }
          const rest = start > 0 ? Buffer.from(pending.subarray(start)) : pending
          if (isErr) errPending = rest
          else outPending = rest
        }
        child.stdout.on("data", (chunk) => pushChunk(chunk, false))
        child.stderr.on("data", (chunk) => pushChunk(chunk, true))
        child.on("error", (error) => finish(new Error("无法启动命令「" + command + "」：" + error.message)))
        child.on("close", (code) => {
          if (outPending.length) emitDecoded(decodeBytes(outPending), false, true)
          if (errPending.length) emitDecoded(decodeBytes(errPending), true, true)
          finish(null, { stdout, stderr, exitCode: code ?? -1 })
        })
      })
    },
    async image(input) {
      const resolved = simulated(input) ? input : await checkedPath(input)
      if (!resolved) throw new Error("请设置图片路径")
      if (!simulated(input) && !(await fs.stat(resolved)).isFile()) throw new Error("所选图片路径不是文件")
      return { kind: "image", path: resolved }
    },
    async saveImage(image, outputPath, signal) {
      signal?.throwIfAborted()
      if (!image?.path) throw new Error("图片输入无效")
      if (demo) return { kind: "image", path: outputPath }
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
      const bytes = await fs.readFile(await checkedPath(input))
      return readExcelBuffer(bytes)
    },
    async writeExcel(input, rows, signal) {
      signal?.throwIfAborted()
      if (demo) return
      const target = await checkedPath(input, true)
      const buffer = await writeExcelBuffer(rows)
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

module.exports = { createServices, settingsWithEnv, discoverWorkspaceSkills }
