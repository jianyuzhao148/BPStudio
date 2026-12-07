"use strict"
const fs = require("node:fs/promises")
const path = require("node:path")
const { spawn } = require("node:child_process")
const { filterChildEnv } = require("../sdk/exec-safety.cjs")
const { isArtifactPath } = require("../sdk/artifact-paths.cjs")

const DEFAULT_MAX_FILES = 5000
const MAX_DIFF_TEXT = 12 * 1024
const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "release",
  "dist",
  "web-dist",
  "build",
  ".next",
  "target",
  "__pycache__",
  ".venv",
  "venv",
])

function runGitCapture(cwd, args, { timeoutMs = 4000, signal } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve({ ok: false, stdout: "", stderr: "" }); return }
    let child
    try {
      const { env } = filterChildEnv(process.env, [], { GIT_OPTIONAL_LOCKS: "0" })
      child = spawn("git", args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      })
    } catch {
      resolve({ ok: false, stdout: "", stderr: "" })
      return
    }
    let stdout = ""
    let stderr = ""
    let settled = false
    const finish = (ok) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      resolve({ ok, stdout, stderr })
    }
    const onAbort = () => { try { child.kill() } catch {}; finish(false) }
    signal?.addEventListener("abort", onAbort, { once: true })
    const timer = setTimeout(() => { try { child.kill() } catch {}; finish(false) }, timeoutMs)
    timer.unref?.()
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk) => { if (stdout.length < 256 * 1024) stdout += chunk })
    child.stderr.on("data", (chunk) => { if (stderr.length < 64 * 1024) stderr += chunk })
    child.on("error", () => finish(false))
    child.on("close", (code) => finish(code === 0))
  })
}

async function statSafe(fullPath) {
  try {
    const st = await fs.stat(fullPath)
    if (!st.isFile()) return null
    return { size: st.size, mtimeMs: Math.round(st.mtimeMs) }
  } catch {
    return null
  }
}

function parsePorcelainLine(line) {
  if (!line || line.length < 4) return null
  const xy = line.slice(0, 2)
  let rawPath = line.slice(3).trim()
  const arrow = rawPath.indexOf(" -> ")
  if (arrow >= 0) rawPath = rawPath.slice(arrow + 4).trim()
  if (rawPath.startsWith('"') && rawPath.endsWith('"')) {
    try { rawPath = JSON.parse(rawPath) } catch { rawPath = rawPath.slice(1, -1) }
  }
  const kind = xy === "??" || xy.includes("A") ? "create"
    : xy.includes("D") ? "delete"
    : "update"
  return { path: rawPath.replace(/\\/g, "/"), xy, kind }
}

async function readGitStatusMap(root, signal) {
  const statusRes = await runGitCapture(root, ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-uall"], { signal })
  if (!statusRes.ok) return null
  const map = new Map()
  const lines = statusRes.stdout.split(/\r?\n/).filter(Boolean)
  for (const line of lines) {
    const parsed = parsePorcelainLine(line)
    if (!parsed || isArtifactPath(parsed.path)) continue
    const st = parsed.kind === "delete" ? null : await statSafe(path.join(root, parsed.path))
    map.set(parsed.path, {
      xy: parsed.xy,
      kind: parsed.kind,
      size: st?.size ?? -1,
      mtimeMs: st?.mtimeMs ?? -1,
    })
  }
  return map
}

async function scanFsSnapshot(root, maxFiles, signal) {
  const files = new Map()
  let count = 0
  let exceeded = false

  async function walk(dir, prefix) {
    if (exceeded || signal?.aborted) return
    let entries
    try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (exceeded || signal?.aborted) return
      if (entry.name.startsWith(".blueprint-")) continue
      const rel = prefix ? prefix + "/" + entry.name : entry.name
      if (isArtifactPath(rel)) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue
        await walk(full, rel)
      } else if (entry.isFile()) {
        if (++count > maxFiles) { exceeded = true; return }
        const st = await statSafe(full)
        if (st) files.set(rel, st)
      }
    }
  }

  await walk(root, "")
  return { exceeded, count, files }
}

async function captureWorkspaceSnapshot(root, { maxFiles = DEFAULT_MAX_FILES, signal } = {}) {
  if (!root) return { mode: "skipped", reason: "未设置工作目录" }
  let resolvedRoot
  try { resolvedRoot = await fs.realpath(root) } catch { return { mode: "skipped", reason: "工作目录不可访问" } }

  const isGit = await runGitCapture(resolvedRoot, ["rev-parse", "--is-inside-work-tree"], { timeoutMs: 2500, signal })
  if (isGit.ok && isGit.stdout.trim() === "true") {
    const topRes = await runGitCapture(resolvedRoot, ["rev-parse", "--show-toplevel"], { timeoutMs: 2500, signal })
    const gitRoot = (topRes.ok && topRes.stdout.trim()) ? path.resolve(topRes.stdout.trim()) : resolvedRoot
    const headRes = await runGitCapture(gitRoot, ["rev-parse", "HEAD"], { timeoutMs: 2500, signal })
    const dirty = await readGitStatusMap(gitRoot, signal)
    if (dirty) {
      return {
        mode: "git",
        root: gitRoot,
        head: headRes.ok ? headRes.stdout.trim() : "",
        dirty,
      }
    }
  }

  const scan = await scanFsSnapshot(resolvedRoot, maxFiles, signal)
  if (scan.exceeded) {
    return {
      mode: "skipped",
      reason: "非 Git 工作区文件数超过 " + maxFiles + "，已自动跳过扫描防卡顿",
    }
  }
  return { mode: "fs", root: resolvedRoot, maxFiles, files: scan.files }
}

async function diffWorkspaceSnapshot(before, { signal } = {}) {
  if (!before || before.mode === "skipped") {
    return {
      mode: "skipped",
      skipped: true,
      reason: before?.reason || "未启用工作区快照",
      changes: [],
      statText: "",
      diffText: "",
      summary: "",
    }
  }

  if (before.mode === "git") {
    const afterDirty = await readGitStatusMap(before.root, signal)
    if (!afterDirty) {
      return { mode: "git", skipped: true, reason: "无法读取执行后 Git 状态", changes: [], statText: "", diffText: "", summary: "" }
    }
    const changes = []
    for (const [filePath, cur] of afterDirty.entries()) {
      const prev = before.dirty.get(filePath)
      if (!prev) {
        changes.push({ kind: cur.kind, path: filePath })
      } else if (prev.xy !== cur.xy || prev.size !== cur.size || prev.mtimeMs !== cur.mtimeMs) {
        changes.push({ kind: cur.kind, path: filePath })
      }
    }
    for (const [filePath] of before.dirty.entries()) {
      if (!afterDirty.has(filePath)) {
        const exists = await statSafe(path.join(before.root, filePath))
        changes.push({ kind: exists ? "update" : "delete", path: filePath })
      }
    }
    changes.sort((a, b) => a.path.localeCompare(b.path))
    if (!changes.length) {
      return { mode: "git", skipped: false, changes: [], statText: "", diffText: "", summary: "无工作区文件变更" }
    }

    const trackedPaths = changes
      .filter((c) => c.kind !== "create" || (afterDirty.get(c.path)?.xy && afterDirty.get(c.path).xy !== "??"))
      .slice(0, 20)
      .map((c) => c.path)
    let statText = ""
    let diffText = ""
    if (trackedPaths.length) {
      const baseArgs = before.head
        ? ["-c", "core.quotepath=false", "diff", "HEAD"]
        : ["-c", "core.quotepath=false", "diff"]
      const statRes = await runGitCapture(before.root, [...baseArgs, "--stat", "--", ...trackedPaths], { signal })
      if (statRes.ok) statText = statRes.stdout.trim()
      const diffRes = await runGitCapture(before.root, [...baseArgs, "--unified=2", "--", ...trackedPaths], { signal })
      if (diffRes.ok && diffRes.stdout.trim()) {
        diffText = diffRes.stdout.trim().slice(0, MAX_DIFF_TEXT)
      }
    }
    const created = changes.filter((c) => c.kind === "create").length
    const updated = changes.filter((c) => c.kind === "update").length
    const deleted = changes.filter((c) => c.kind === "delete").length
    const summaryParts = []
    if (created) summaryParts.push("新增 " + created)
    if (updated) summaryParts.push("修改 " + updated)
    if (deleted) summaryParts.push("删除 " + deleted)
    return {
      mode: "git",
      skipped: false,
      changes,
      statText,
      diffText: diffText || statText,
      summary: summaryParts.join(" · ") + "（Git）",
    }
  }

  const afterScan = await scanFsSnapshot(before.root, before.maxFiles ?? DEFAULT_MAX_FILES, signal)
  if (afterScan.exceeded) {
    return {
      mode: "skipped",
      skipped: true,
      reason: "执行后非 Git 工作区文件数超过 " + (before.maxFiles ?? DEFAULT_MAX_FILES) + "，已跳过扫描",
      changes: [],
      statText: "",
      diffText: "",
      summary: "",
    }
  }
  const changes = []
  for (const [filePath, cur] of afterScan.files.entries()) {
    const prev = before.files.get(filePath)
    if (!prev) changes.push({ kind: "create", path: filePath })
    else if (prev.size !== cur.size || prev.mtimeMs !== cur.mtimeMs) changes.push({ kind: "update", path: filePath })
  }
  for (const [filePath] of before.files.entries()) {
    if (!afterScan.files.has(filePath)) changes.push({ kind: "delete", path: filePath })
  }
  changes.sort((a, b) => a.path.localeCompare(b.path))
  const created = changes.filter((c) => c.kind === "create").length
  const updated = changes.filter((c) => c.kind === "update").length
  const deleted = changes.filter((c) => c.kind === "delete").length
  const summaryParts = []
  if (created) summaryParts.push("新增 " + created)
  if (updated) summaryParts.push("修改 " + updated)
  if (deleted) summaryParts.push("删除 " + deleted)
  return {
    mode: "fs",
    skipped: false,
    changes,
    statText: changes.slice(0, 40).map((c) => c.kind.toUpperCase() + " " + c.path).join("\n"),
    diffText: "",
    summary: summaryParts.length ? (summaryParts.join(" · ") + "（目录扫描）") : "无工作区文件变更",
  }
}

module.exports = {
  DEFAULT_MAX_FILES,
  captureWorkspaceSnapshot,
  diffWorkspaceSnapshot,
}
