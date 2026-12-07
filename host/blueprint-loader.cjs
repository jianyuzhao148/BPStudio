"use strict"
const fs = require("node:fs/promises")
const path = require("node:path")
const { isInsideDir } = require("../sdk/exec-safety.cjs")
const { isArtifactPath } = require("../sdk/artifact-paths.cjs")
const { compileBlueprintScript } = require("../sdk/bp-script.cjs")
const { summarizeBlueprintSignature } = require("../sdk/blueprint-tool.cjs")

const IGNORED_DIRS = new Set(["node_modules", ".git", ".hg", ".svn", "dist", "build", "release", "web-dist"])
const MAX_SCAN_FILES = 100
const MAX_FILE_BYTES = 4 * 1024 * 1024

function pathKey(file) {
  return process.platform === "win32" ? String(file || "").toLowerCase() : String(file || "")
}

function summarizeRisk(doc, registry) {
  let sideEffect = 0
  let cost = 0
  let gate = 0
  const visit = (nodes) => {
    for (const node of nodes ?? []) {
      const spec = registry?.nodes?.get(node?.typeId)
      const tier = spec?.audit?.tier
      if (tier === "side-effect") sideEffect++
      else if (tier === "cost") cost++
      else if (tier === "gate") gate++
    }
  }
  visit(doc?.nodes)
  for (const sg of doc?.subgraphs ?? []) visit(sg?.nodes)
  return { sideEffect, cost, gate }
}

function createNodeBlueprintLoader({ root, registry, currentFile = "" } = {}) {
  const currentRealPromise = currentFile
    ? fs.realpath(currentFile).catch(() => path.resolve(currentFile))
    : Promise.resolve("")

  async function resolveScopeRoot(baseDir = "") {
    if (!root) throw new Error("尚未选择工作目录，无法发现或调用外部蓝图")
    const rootReal = await fs.realpath(root)
    const cleanBase = String(baseDir || "").trim()
    if (!cleanBase || cleanBase === ".") return { rootReal, scopeRoot: rootReal }
    const candidate = path.resolve(rootReal, cleanBase)
    if (!isInsideDir(rootReal, candidate)) {
      throw new Error("蓝图工具限定目录超出当前工作目录：" + cleanBase)
    }
    const scopeReal = await fs.realpath(candidate)
    if (!isInsideDir(rootReal, scopeReal)) {
      throw new Error("蓝图工具限定目录超出当前工作目录：" + cleanBase)
    }
    return { rootReal, scopeRoot: scopeReal }
  }

  async function list({ dir = "", baseDir = "", recursive = true } = {}) {
    if (!root) {
      return { blueprints: [], note: "当前尚未选择工作目录，无法扫描外部 .bp.js 蓝图文件。" }
    }
    const { rootReal, scopeRoot } = await resolveScopeRoot(baseDir)
    const cleanDir = String(dir || "").trim()
    let scanDir = scopeRoot
    if (cleanDir && cleanDir !== ".") {
      const fromRoot = path.resolve(rootReal, cleanDir)
      const fromScope = path.resolve(scopeRoot, cleanDir)
      let chosen = null
      if (isInsideDir(scopeRoot, fromRoot)) {
        chosen = fromRoot
      } else if (isInsideDir(scopeRoot, fromScope)) {
        const realFromScope = await fs.realpath(fromScope).catch(() => null)
        if (realFromScope && isInsideDir(scopeRoot, realFromScope)) {
          chosen = realFromScope
        } else {
          throw new Error("扫描目录超出允许范围：" + cleanDir)
        }
      } else {
        throw new Error("扫描目录超出允许范围：" + cleanDir)
      }
      scanDir = await fs.realpath(chosen)
      if (!isInsideDir(scopeRoot, scanDir)) {
        throw new Error("扫描目录超出允许范围：" + cleanDir)
      }
    }
    const currentCanonical = await currentRealPromise
    const found = []
    async function walk(currentDir) {
      if (found.length >= MAX_SCAN_FILES) return
      const entries = await fs.readdir(currentDir, { withFileTypes: true }).catch(() => [])
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        if (found.length >= MAX_SCAN_FILES) break
        if (entry.name.startsWith(".blueprint-")) continue
        const full = path.join(currentDir, entry.name)
        const relFromRoot = path.relative(rootReal, full).replace(/\\/g, "/")
        if (isArtifactPath(relFromRoot)) continue
        if (entry.isDirectory()) {
          if (!recursive || IGNORED_DIRS.has(entry.name) || entry.name.startsWith(".")) continue
          await walk(full)
          continue
        }
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".bp.js")) continue
        const canonical = await fs.realpath(full).catch(() => null)
        if (!canonical || !isInsideDir(scopeRoot, canonical)) continue
        const st = await fs.stat(canonical).catch(() => null)
        if (!st || !st.isFile() || st.size > MAX_FILE_BYTES) continue
        const relPath = path.relative(rootReal, canonical).replace(/\\/g, "/")
        try {
          const text = (await fs.readFile(canonical, "utf8")).replace(/^\uFEFF/, "")
          const parsed = compileBlueprintScript(text, registry, { allowMissingPlugins: true })
          const sig = summarizeBlueprintSignature(parsed, {
            relPath,
            riskSummary: summarizeRisk(parsed, registry),
          })
          if (currentCanonical && pathKey(canonical) === pathKey(currentCanonical)) {
            sig.isCurrentBlueprint = true
          }
          found.push(sig)
        } catch (error) {
          found.push({
            path: relPath,
            name: entry.name.replace(/\.bp\.js$/i, ""),
            parseError: error?.message || "无法解析蓝图脚本",
          })
        }
      }
    }
    await walk(scanDir)
    return {
      blueprints: found,
      ...(found.length >= MAX_SCAN_FILES ? { note: "已达单次扫描上限 (" + MAX_SCAN_FILES + " 个文件)，可传 dir 参数缩小目录范围。" } : {}),
    }
  }

  async function load(relPath, { baseDir = "" } = {}) {
    const raw = String(relPath || "").trim()
    if (!raw) throw new Error("请提供外部蓝图相对路径")
    const { rootReal, scopeRoot } = await resolveScopeRoot(baseDir)
    const fromRoot = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(rootReal, raw)
    let candidate = null
    if (isInsideDir(scopeRoot, fromRoot)) {
      candidate = fromRoot
    } else if (!path.isAbsolute(raw)) {
      const fromScope = path.resolve(scopeRoot, raw)
      if (isInsideDir(scopeRoot, fromScope)) {
        const realFromScope = await fs.realpath(fromScope).catch(() => null)
        if (realFromScope && isInsideDir(scopeRoot, realFromScope)) {
          candidate = realFromScope
        }
      }
    }
    if (!candidate) {
      throw new Error("目标蓝图路径超出允许范围：" + raw)
    }
    const canonical = await fs.realpath(candidate).catch(() => {
      throw new Error("找不到外部蓝图文件：" + raw)
    })
    if (!isInsideDir(scopeRoot, canonical)) {
      throw new Error("目标蓝图路径超出允许范围：" + raw)
    }
    if (!canonical.toLowerCase().endsWith(".bp.js")) {
      throw new Error("只能调用 .bp.js 蓝图文件：" + raw)
    }
    const st = await fs.stat(canonical)
    if (!st.isFile() || st.size > MAX_FILE_BYTES) {
      throw new Error("外部蓝图文件无效或过大：" + raw)
    }
    const source = (await fs.readFile(canonical, "utf8")).replace(/^\uFEFF/, "")
    const doc = compileBlueprintScript(source, registry, { allowMissingPlugins: false })
    return {
      doc,
      file: canonical,
      relPath: path.relative(rootReal, canonical).replace(/\\/g, "/"),
    }
  }

  return { list, load }
}

module.exports = { createNodeBlueprintLoader }
