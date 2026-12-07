"use strict"
const fs = require("node:fs/promises")
const path = require("node:path")
const zlib = require("node:zlib")
const { createHash } = require("node:crypto")
const { spawn } = require("node:child_process")
const { filterChildEnv, isInsideDir } = require("../sdk/exec-safety.cjs")

const DEFAULT_MAX_DIFF_CHARS = 48 * 1024
const MAX_ZIP_ENTRY_BYTES = 256 * 1024 * 1024
const MAX_ZIP_TOTAL_BYTES = 8 * 1024 * 1024 * 1024
const ZIP_RATIO_FLOOR_BYTES = 512 * 1024 * 1024
const MAX_ZIP_EXPANSION_RATIO = 20

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  if (typeof zlib.crc32 === "function") return zlib.crc32(buffer) >>> 0
  let c = 0xffffffff
  for (let i = 0; i < buffer.length; i++) {
    c = CRC32_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function toPosix(rel) {
  return rel.replace(/\\/g, "/")
}

function normalizeExcludes(list) {
  return (list ?? [])
    .map((item) => toPosix(String(item ?? "").trim()).replace(/^\/+|\/+$/g, ""))
    .filter(Boolean)
}

function matchesExclude(relPosix, entryName, excludes) {
  for (const rule of excludes) {
    if (entryName === rule || relPosix === rule || relPosix.startsWith(rule + "/")) return true
  }
  return false
}

async function resolveExistingDir(base, input, inside, label) {
  const candidate = inside(base, path.resolve(base, input))
  let resolved
  try {
    resolved = inside(base, await fs.realpath(candidate))
  } catch {
    throw new Error(label + "不存在：" + input)
  }
  const st = await fs.stat(resolved)
  if (!st.isDirectory()) throw new Error(label + "不是有效文件夹：" + input)
  return resolved
}

async function resolveTargetDir(base, input, inside) {
  const candidate = inside(base, path.resolve(base, input))
  let current = candidate
  const trailing = []
  for (;;) {
    try {
      const real = inside(base, await fs.realpath(current))
      return trailing.length ? inside(base, path.join(real, ...trailing.reverse())) : real
    } catch {
      const parent = path.dirname(current)
      if (parent === current) throw new Error("目标目录无效：" + input)
      trailing.push(path.basename(current))
      current = parent
    }
  }
}

async function collectRelFiles(dir, signal) {
  const result = new Set()
  async function walk(current) {
    signal?.throwIfAborted()
    const entries = await fs.readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name.startsWith(".blueprint-")) continue
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.isFile()) {
        result.add(toPosix(path.relative(dir, full)))
      }
    }
  }
  await walk(dir)
  return result
}

async function readExact(handle, length, position) {
  const buf = Buffer.alloc(length)
  let offset = 0
  while (offset < length) {
    const { bytesRead } = await handle.read(buf, offset, length - offset, position + offset)
    if (bytesRead <= 0) throw new Error("压缩包数据提前截断")
    offset += bytesRead
  }
  return buf
}

async function inspectZipArchive(filePath, {
  requiredEntries = [],
  verifyCrc = true,
  maxEntryBytes = MAX_ZIP_ENTRY_BYTES,
  maxTotalBytes = MAX_ZIP_TOTAL_BYTES,
  ratioFloorBytes = ZIP_RATIO_FLOOR_BYTES,
  maxExpansionRatio = MAX_ZIP_EXPANSION_RATIO,
} = {}, signal) {
  signal?.throwIfAborted()
  const st = await fs.stat(filePath)
  if (!st.isFile()) throw new Error("所选路径不是文件：" + filePath)
  if (st.size < 22) throw new Error("压缩包格式无效（文件过小）")

  const handle = await fs.open(filePath, "r")
  try {
    const tailLen = Math.min(st.size, 65557)
    const tailPos = st.size - tailLen
    const tail = await readExact(handle, tailLen, tailPos)
    let eocdOffset = -1
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        const commentLen = tail.readUInt16LE(i + 20)
        if (i + 22 + commentLen === tail.length) {
          eocdOffset = i
          break
        }
      }
    }
    if (eocdOffset < 0) throw new Error("无效的 ZIP / APK 文件（缺少 EOCD 目录尾）")

    const totalEntries = tail.readUInt16LE(eocdOffset + 10)
    const cdSize = tail.readUInt32LE(eocdOffset + 12)
    const cdOffset = tail.readUInt32LE(eocdOffset + 16)
    if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      throw new Error("暂不支持 ZIP64 格式压缩包校验")
    }
    if (cdOffset + cdSize > st.size) throw new Error("ZIP 中央目录越界，文件可能已损坏")

    const cd = await readExact(handle, cdSize, cdOffset)
    const maxTotalUncompressed = Math.min(
      maxTotalBytes,
      Math.max(ratioFloorBytes, st.size * maxExpansionRatio)
    )
    const entryNames = new Set()
    let pos = 0
    let count = 0
    let totalUncompressed = 0
    while (pos < cd.length) {
      signal?.throwIfAborted()
      if (pos + 46 > cd.length || cd.readUInt32LE(pos) !== 0x02014b50) {
        throw new Error("ZIP 中央目录记录损坏（偏移 " + pos + "）")
      }
      const method = cd.readUInt16LE(pos + 10)
      const expectedCrc = cd.readUInt32LE(pos + 16)
      const compSize = cd.readUInt32LE(pos + 20)
      const uncompSize = cd.readUInt32LE(pos + 24)
      const nameLen = cd.readUInt16LE(pos + 28)
      const extraLen = cd.readUInt16LE(pos + 30)
      const commentLen = cd.readUInt16LE(pos + 32)
      const localOffset = cd.readUInt32LE(pos + 42)
      const name = cd.subarray(pos + 46, pos + 46 + nameLen).toString("utf8")
      pos += 46 + nameLen + extraLen + commentLen
      entryNames.add(name)
      count += 1

      if (verifyCrc && !name.endsWith("/")) {
        if (uncompSize > maxEntryBytes) {
          throw new Error("条目解压体积超过安全上限（" + Math.round(maxEntryBytes / (1024 * 1024)) + " MiB）：" + name)
        }
        totalUncompressed += uncompSize
        if (totalUncompressed > maxTotalUncompressed) {
          const limitMiB = Math.max(1, Math.round(maxTotalUncompressed / (1024 * 1024)))
          const reason = maxTotalUncompressed < maxTotalBytes ? "，疑似异常压缩比" : ""
          throw new Error("压缩包累计解压体积超过安全上限（" + limitMiB + " MiB" + reason + "），已中止校验")
        }
        if (localOffset + 30 > st.size) throw new Error("条目本地头越界：" + name)
        const local = await readExact(handle, 30, localOffset)
        if (local.readUInt32LE(0) !== 0x04034b50) throw new Error("条目本地头签名无效：" + name)
        const lNameLen = local.readUInt16LE(26)
        const lExtraLen = local.readUInt16LE(28)
        const dataPos = localOffset + 30 + lNameLen + lExtraLen
        if (dataPos + compSize > st.size) throw new Error("条目压缩数据越界：" + name)
        const compressed = compSize > 0 ? await readExact(handle, compSize, dataPos) : Buffer.alloc(0)
        let uncompressed
        if (method === 0) {
          uncompressed = compressed
        } else if (method === 8) {
          try {
            uncompressed = zlib.inflateRawSync(compressed, { maxOutputLength: Math.min(maxEntryBytes, uncompSize + 1) })
          } catch (err) {
            throw new Error("条目解压失败：" + name + "（" + err.message + "）")
          }
        } else {
          throw new Error("不支持的 ZIP 压缩方式 " + method + "：" + name)
        }
        if (uncompressed.length !== uncompSize) {
          throw new Error("条目解压大小不匹配：" + name)
        }
        if (crc32(uncompressed) !== expectedCrc) {
          throw new Error("条目 CRC32 校验失败：" + name)
        }
      }
    }

    if (count !== totalEntries) {
      throw new Error("ZIP 条目数量不一致（目录尾声明 " + totalEntries + "，实际 " + count + "）")
    }
    const missing = requiredEntries.filter((req) => !entryNames.has(req))
    if (missing.length) {
      throw new Error("压缩包缺少必含条目：" + missing.join(", "))
    }
    return { valid: true, entryCount: count, size: st.size }
  } finally {
    await handle.close()
  }
}

function runGitProcess(cwd, args, timeoutMs, signal, allowedEnvVars = []) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const { env } = filterChildEnv(process.env, allowedEnvVars, { GIT_OPTIONAL_LOCKS: "0" })
    const child = spawn("git", ["-c", "i18n.logOutputEncoding=UTF-8", ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    const outChunks = []
    const errChunks = []
    let settled = false
    const done = (err, val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      if (err) reject(err)
      else resolve(val)
    }
    const kill = () => {
      try { child.kill() } catch {}
    }
    const onAbort = () => { kill(); done(signal?.reason ?? new Error("Git 操作已取消")) }
    signal?.addEventListener("abort", onAbort, { once: true })
    const timer = setTimeout(() => { kill(); done(new Error("Git 命令超时 (" + timeoutMs + " ms)")) }, Math.max(500, timeoutMs))
    timer.unref?.()
    child.stdout.on("data", (chunk) => outChunks.push(chunk))
    child.stderr.on("data", (chunk) => errChunks.push(chunk))
    child.on("error", (err) => done(new Error("无法启动 git：" + err.message)))
    child.on("close", (code) => {
      const stdout = Buffer.concat(outChunks).toString("utf8")
      const stderr = Buffer.concat(errChunks).toString("utf8")
      if (code !== 0) done(new Error((stderr || stdout).trim() || "git " + args[0] + " 退出码 " + code))
      else done(null, stdout)
    })
  })
}

async function readGitChanges(cwd, before, after, timeoutMs, signal, allowedEnvVars = []) {
  const logRaw = await runGitProcess(cwd, ["log", "-z", "--format=%H%x00%s", before + ".." + after, "--"], timeoutMs, signal, allowedEnvVars)
  const logFields = logRaw ? logRaw.split("\0") : []
  const commits = []
  for (let i = 0; i + 1 < logFields.length; i += 2) {
    if (!logFields[i]) continue
    commits.push({ id: logFields[i], subject: logFields[i + 1] })
  }
  const diffRaw = await runGitProcess(cwd, ["diff", "--no-ext-diff", "--name-status", "-z", "--find-renames", before, after, "--"], timeoutMs, signal, allowedEnvVars)
  const fields = diffRaw ? diffRaw.split("\0") : []
  const files = []
  for (let i = 0; i < fields.length;) {
    const status = fields[i++]
    if (!status) break
    const first = fields[i++] ?? ""
    if (status.startsWith("R") || status.startsWith("C")) {
      files.push({ status, from: first, path: fields[i++] ?? "" })
    } else {
      files.push({ status, path: first })
    }
  }
  return { commits, files }
}

async function readGitDiffText(cwd, before, after, timeoutMs, signal, maxChars = DEFAULT_MAX_DIFF_CHARS, allowedEnvVars = []) {
  if (!before || !after || before === after) return ""
  const raw = await runGitProcess(
    cwd,
    [
      "diff", "--no-ext-diff", "--no-color", "--find-renames",
      before, after, "--", ".",
      ":!package-lock.json", ":!yarn.lock", ":!pnpm-lock.yaml", ":!Cargo.lock",
    ],
    timeoutMs,
    signal,
    allowedEnvVars,
  )
  const cap = Math.max(1024, Number(maxChars) || DEFAULT_MAX_DIFF_CHARS)
  if (raw.length <= cap) return raw
  return raw.slice(0, cap) + "\n\n… [BP Studio Git Diff 已截断：原长 " + raw.length + " 字符，已保留前 " + cap + " 字符] …\n"
}

async function resolveGitRepoDir(base, input, inside, allowedDirs = []) {
  const raw = String(input || ".").trim() || "."
  if (path.isAbsolute(raw)) {
    const allowedRoots = []
    if (base) allowedRoots.push(base)
    for (const dir of allowedDirs ?? []) {
      try {
        const real = await fs.realpath(path.resolve(dir))
        if ((await fs.stat(real)).isDirectory()) allowedRoots.push(real)
      } catch {}
    }
    let resolved
    try {
      resolved = await fs.realpath(raw)
    } catch {
      throw new Error("仓库目录不存在：" + raw)
    }
    if (!allowedRoots.some((rootDir) => isInsideDir(rootDir, resolved))) {
      throw new Error("仓库目录超出当前工作目录与允许白名单范围：" + raw + "（可在「设置 → 安全策略」中添加到允许目录白名单）")
    }
    if (!(await fs.stat(resolved)).isDirectory()) throw new Error("仓库目录不是有效文件夹：" + raw)
    return resolved
  }
  if (!base) throw new Error("请先选择工作目录")
  return resolveExistingDir(base, raw, inside, "仓库目录")
}

function createEngineeringOps({ getRoot, inside, checkedPath, demo, getAllowedDirs = () => [], getAllowedEnvVars = () => [] }) {
  async function requireBase() {
    const root = getRoot()
    if (!root) throw new Error("请先选择工作目录")
    return fs.realpath(root)
  }

  return {
    async syncDir({ source, target, mode = "replace", exclude = [], pruneFrom = [] } = {}, signal) {
      signal?.throwIfAborted()
      const base = await requireBase()
      const srcDir = await resolveExistingDir(base, source, inside, "源目录")
      const dstDir = await resolveTargetDir(base, target, inside)
      const relDst = toPosix(path.relative(base, dstDir)) || "."
      if (mode === "replace" && dstDir === base) {
        throw new Error("禁止以 replace 模式清空整个工作目录根路径")
      }
      const relSrcToDst = path.relative(srcDir, dstDir)
      const relDstToSrc = path.relative(dstDir, srcDir)
      if (dstDir === srcDir || (relSrcToDst && !relSrcToDst.startsWith("..") && !path.isAbsolute(relSrcToDst))
          || (mode === "replace" && relDstToSrc && !relDstToSrc.startsWith("..") && !path.isAbsolute(relDstToSrc))) {
        throw new Error("源目录与目标目录不能相同或互相包含")
      }
      const excludes = normalizeExcludes(exclude)
      const pruneSet = new Set()
      for (const ref of pruneFrom) {
        const refDir = await resolveExistingDir(base, ref, inside, "冲突剔除目录")
        for (const rel of await collectRelFiles(refDir, signal)) pruneSet.add(rel)
      }

      if (demo) return { copied: 0, skipped: 0, pruned: 0, target: relDst }

      if (mode === "replace") {
        await fs.rm(dstDir, { recursive: true, force: true })
      }
      await fs.mkdir(dstDir, { recursive: true })

      let copied = 0
      let skipped = 0
      let pruned = 0

      async function walkCopy(current) {
        signal?.throwIfAborted()
        const entries = await fs.readdir(current, { withFileTypes: true })
        entries.sort((a, b) => a.name.localeCompare(b.name))
        for (const entry of entries) {
          if (entry.name.startsWith(".blueprint-")) continue
          const full = path.join(current, entry.name)
          const relPosix = toPosix(path.relative(srcDir, full))
          if (matchesExclude(relPosix, entry.name, excludes)) {
            skipped += 1
            continue
          }
          const dest = path.join(dstDir, path.relative(srcDir, full))
          if (entry.isDirectory()) {
            await fs.mkdir(dest, { recursive: true })
            await walkCopy(full)
          } else if (entry.isFile()) {
            if (pruneSet.has(relPosix)) {
              pruned += 1
              continue
            }
            if (mode === "missing-only") {
              const exists = await fs.access(dest).then(() => true, () => false)
              if (exists) {
                skipped += 1
                continue
              }
            }
            await fs.mkdir(path.dirname(dest), { recursive: true })
            await fs.copyFile(full, dest)
            copied += 1
          }
        }
      }

      await walkCopy(srcDir)

      if (mode !== "replace" && pruneSet.size) {
        for (const rel of pruneSet) {
          const existing = path.join(dstDir, ...rel.split("/"))
          const st = await fs.stat(existing).catch(() => null)
          if (st?.isFile()) {
            await fs.rm(existing, { force: true })
            pruned += 1
          }
        }
      }

      return { copied, skipped, pruned, target: relDst }
    },

    async renameExt({ dir, fromExt, toExt, recursive = true, overwrite = true } = {}, signal) {
      signal?.throwIfAborted()
      const base = await requireBase()
      const targetDir = await resolveExistingDir(base, dir, inside, "目标目录")
      const rawFrom = String(fromExt ?? "").trim()
      const rawTo = String(toExt ?? "").trim()
      if (!rawFrom || !rawTo || /[\\/\0]/.test(rawFrom) || /[\\/\0]/.test(rawTo) || rawFrom.includes("..") || rawTo.includes("..")) {
        throw new Error("扩展名格式无效：禁止包含路径分隔符或上级目录标记")
      }
      const srcExt = (rawFrom.startsWith(".") ? rawFrom : "." + rawFrom).toLowerCase()
      const dstExt = rawTo.startsWith(".") ? rawTo : "." + rawTo
      if (srcExt === dstExt.toLowerCase()) throw new Error("原扩展名与目标扩展名相同")

      const renamed = []
      async function walk(current) {
        signal?.throwIfAborted()
        const entries = await fs.readdir(current, { withFileTypes: true })
        entries.sort((a, b) => a.name.localeCompare(b.name))
        for (const entry of entries) {
          if (entry.name.startsWith(".")) continue
          const full = path.join(current, entry.name)
          if (entry.isDirectory()) {
            if (recursive) await walk(full)
          } else if (entry.isFile() && entry.name.toLowerCase().endsWith(srcExt)) {
            const nextPath = inside(base, full.slice(0, full.length - srcExt.length) + dstExt)
            const exists = await fs.access(nextPath).then(() => true, () => false)
            if (exists && !overwrite) continue
            if (!demo) {
              if (exists) await fs.rm(nextPath, { force: true })
              await fs.rename(full, nextPath)
            }
            renamed.push(toPosix(path.relative(targetDir, nextPath)))
          }
        }
      }

      await walk(targetDir)
      return { count: renamed.length, files: renamed }
    },

    async hashManifest({ dir = ".", algorithm = "md5", exclude = [] } = {}, signal) {
      signal?.throwIfAborted()
      const base = await requireBase()
      const targetDir = await resolveExistingDir(base, dir, inside, "扫描目录")
      const algo = algorithm === "sha256" ? "sha256" : "md5"
      const excludes = normalizeExcludes([".git", ".svn", ...exclude])
      const manifest = {}
      let count = 0
      let totalBytes = 0

      async function walk(current) {
        signal?.throwIfAborted()
        const entries = await fs.readdir(current, { withFileTypes: true })
        entries.sort((a, b) => a.name.localeCompare(b.name))
        for (const entry of entries) {
          if (entry.name.startsWith(".blueprint-")) continue
          const full = path.join(current, entry.name)
          const relPosix = toPosix(path.relative(targetDir, full))
          if (matchesExclude(relPosix, entry.name, excludes)) continue
          if (entry.isDirectory()) {
            await walk(full)
          } else if (entry.isFile()) {
            const data = await fs.readFile(full)
            const hash = createHash(algo).update(data).digest("hex")
            manifest[relPosix] = { hash, size: data.length }
            count += 1
            totalBytes += data.length
          }
        }
      }

      await walk(targetDir)
      return { manifest, count, totalBytes }
    },

    async verifyZip({ path: targetPath, requiredEntries = [], verifyCrc = true } = {}, signal) {
      signal?.throwIfAborted()
      const resolved = await checkedPath(targetPath)
      const result = await inspectZipArchive(resolved, { requiredEntries, verifyCrc }, signal)
      const root = getRoot()
      const display = root ? toPosix(path.relative(await fs.realpath(root), resolved)) : path.basename(resolved)
      return { ...result, path: display }
    },

    async git({ repoDir = ".", action = "status", baseRef = "", timeoutMs = 60000 } = {}, signal) {
      signal?.throwIfAborted()
      const rawRoot = getRoot()
      const base = rawRoot ? await fs.realpath(rawRoot) : null
      const cwd = await resolveGitRepoDir(base, repoDir, inside, getAllowedDirs())
      const envAllow = getAllowedEnvVars()
      const git = (args) => runGitProcess(cwd, args, timeoutMs, signal, envAllow)
      const branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"])).trim()
      const before = (await git(["rev-parse", "HEAD"])).trim()
      let head = before
      let commits = []
      let files = []
      let diffText = ""

      if (action === "pull") {
        if (!demo) {
          await git(["pull", "--ff-only"])
          head = (await git(["rev-parse", "HEAD"])).trim()
          if (before !== head) {
            const diff = await readGitChanges(cwd, before, head, timeoutMs, signal, envAllow)
            commits = diff.commits
            files = diff.files
            diffText = await readGitDiffText(cwd, before, head, timeoutMs, signal, DEFAULT_MAX_DIFF_CHARS, envAllow)
          }
        }
      } else if (action === "diff") {
        if (!baseRef) throw new Error("Git diff 模式需要设置对比基线提交（baseRef）")
        const resolvedBase = (await git(["rev-parse", baseRef])).trim()
        const diff = await readGitChanges(cwd, resolvedBase, head, timeoutMs, signal, envAllow)
        commits = diff.commits
        files = diff.files
        diffText = await readGitDiffText(cwd, resolvedBase, head, timeoutMs, signal, DEFAULT_MAX_DIFF_CHARS, envAllow)
        const dirtyOut = (await git(["status", "--porcelain"])).trim()
        const changed = resolvedBase !== head
        const summary = changed
          ? branch + " · " + resolvedBase.slice(0, 10) + " → " + head.slice(0, 10) + "（" + commits.length + " 提交，" + files.length + " 文件）"
          : branch + " · 无提交变更（HEAD " + head.slice(0, 10) + "）"
        return { branch, head, before: resolvedBase, changed, dirty: Boolean(dirtyOut), commits, files, diffText, summary }
      } else if (action !== "status") {
        throw new Error("不支持的 Git 操作：" + action)
      }

      const dirtyOut = (await git(["status", "--porcelain"])).trim()
      const dirty = Boolean(dirtyOut)
      const changed = before !== head
      const summary = action === "pull"
        ? (changed
            ? branch + " 已更新 · " + before.slice(0, 10) + " → " + head.slice(0, 10) + "（" + commits.length + " 提交，" + files.length + " 文件）"
            : branch + " 已是最新 · HEAD " + head.slice(0, 10))
        : branch + " · HEAD " + head.slice(0, 10) + (dirty ? "（工作区有修改）" : "（工作区干净）")

      return { branch, head, before, changed, dirty, commits, files, diffText, summary }
    },
  }
}

module.exports = { createEngineeringOps, inspectZipArchive, crc32, runGitProcess, readGitChanges, readGitDiffText, resolveGitRepoDir }
