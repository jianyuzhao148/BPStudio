"use strict"
const fs = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")
const { spawn } = require("node:child_process")
const { randomUUID } = require("node:crypto")
const { firstSheetRows, writeRowsToWorkbook, parseXml, encodeXml } = require("../adapters/formats.cjs")
const { normalizeSettings, createConfiguredProviders, sleep, performHttpRequest } = require("./providers.cjs")
const { parseSkillMarkdown } = require("./skills.cjs")
const { createHttpMcpClient } = require("./mcp.cjs")
const { createStdioMcpClient } = require("./mcp-stdio.cjs")
const { createCodexCliRunner } = require("./codex-cli.cjs")
const { createAntigravityCliRunner } = require("./antigravity-cli.cjs")
const { createEngineeringOps } = require("./engineering-ops.cjs")
const { runControlledScript } = require("./script-runner.cjs")
const { captureWorkspaceSnapshot, diffWorkspaceSnapshot } = require("./workspace-diff.cjs")
const { filterChildEnv } = require("../sdk/exec-safety.cjs")

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "svg", "tiff", "tif", "avif", "heic", "heif", "ico"])

function isInsideDir(base, target) {
  const a = process.platform === "win32" ? base.toLowerCase() : base
  const b = process.platform === "win32" ? target.toLowerCase() : target
  const relative = path.relative(a, b)
  return !(relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))
}

function inside(root, target) {
  if (!isInsideDir(root, target)) {
    throw new Error("文件路径超出当前工作目录，请切换工作目录")
  }
  return target
}

function settingsWithEnv(settings) {
  const normalized = normalizeSettings(settings)
  return normalizeSettings({
    ...normalized,
    codex: {
      ...normalized.providers.codex,
      apiKey: normalized.providers.codex.apiKey || process.env.OPENAI_API_KEY || "",
    },
    providers: {
      codex: {
        ...normalized.providers.codex,
        apiKey: normalized.providers.codex.apiKey || process.env.OPENAI_API_KEY || "",
      },
      gemini: {
        ...normalized.providers.gemini,
        apiKey: normalized.providers.gemini.apiKey || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "",
      },
      deepseek: {
        ...normalized.providers.deepseek,
        apiKey: normalized.providers.deepseek.apiKey || process.env.DEEPSEEK_API_KEY || "",
      },
      anthropic: {
        ...normalized.providers.anthropic,
        apiKey: normalized.providers.anthropic.apiKey || process.env.ANTHROPIC_API_KEY || "",
      },
      custom: {
        ...normalized.providers.custom,
        apiKey: normalized.providers.custom.apiKey || process.env.CUSTOM_LLM_API_KEY || "",
      },
    },
    comfy: {
      localUrl: normalized.comfy.localUrl || process.env.COMFY_LOCAL_URL || "",
      cloudUrl: normalized.comfy.cloudUrl || process.env.COMFY_CLOUD_URL || "",
      cloudApiKey: normalized.comfy.cloudApiKey || process.env.COMFY_CLOUD_API_KEY || "",
    },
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

function createServices({ root, demo = false, settings, codex, agents, comfy, importedFiles = [], fetchImpl, mcpClientFactory, codexCliRunner, antigravityCliRunner } = {}) {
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

  const nodeMcpFactory = mcpClientFactory ?? ((server) => (
    server.transport === "stdio"
      ? createStdioMcpClient(server, { cwd: root })
      : createHttpMcpClient(server, fetchImpl)
  ))

  const resolvedSettings = settingsWithEnv(settings)
  const resolvedCodexCliRunner = codexCliRunner ?? createCodexCliRunner({
    root,
    cliPath: resolvedSettings.providers.codex.cliPath,
    sandbox: resolvedSettings.providers.codex.sandbox,
  })
  const resolvedAntigravityCliRunner = antigravityCliRunner ?? createAntigravityCliRunner({
    root,
    cliPath: resolvedSettings.providers.gemini.cliPath,
    sandbox: resolvedSettings.providers.gemini.sandbox,
  })

  const providers = createConfiguredProviders({
    settings: resolvedSettings,
    demo,
    io: { readBinary, saveArtifact, durableArtifacts: true },
    codex,
    agents,
    comfy,
    mcpClientFactory: nodeMcpFactory,
    loadWorkspaceSkills: () => discoverWorkspaceSkills(root),
    codexCliRunner: resolvedCodexCliRunner,
    antigravityCliRunner: resolvedAntigravityCliRunner,
    fetchImpl,
  })

  const engineering = createEngineeringOps({
    getRoot: () => root,
    inside,
    checkedPath,
    demo,
  })

  return {
    demo,
    comfy: providers.comfy,
    codex: providers.codex,
    agents: providers.agents,
    sleep,
    readBinary,
    saveArtifact,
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
          if (entry.name.startsWith(".blueprint-")) continue
          const full = path.join(current, entry.name)
          if (entry.isDirectory()) {
            if (recursive) await walk(full)
            continue
          }
          if (!entry.isFile()) continue
          const ext = path.extname(entry.name).replace(/^\./, "").toLowerCase()
          if (extSet.size && !extSet.has(ext)) continue
          const canonical = inside(base, await fs.realpath(full))
          files.push({ kind: "file", path: canonical })
          if (IMAGE_EXTS.has(ext)) images.push({ kind: "image", path: canonical })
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
      const argList = Array.isArray(args) ? args : (args ? args.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((s) => s.replace(/^["']|["']$/g, "")) ?? [] : [])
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

module.exports = { createServices, settingsWithEnv, discoverWorkspaceSkills }
