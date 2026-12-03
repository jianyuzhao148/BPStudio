"use strict"
const fs = require("node:fs")
const fsp = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")
const { spawn } = require("node:child_process")

const isWin = process.platform === "win32"

function capitalize(text) {
  const s = String(text ?? "").trim()
  return s ? s[0].toUpperCase() + s.slice(1) : ""
}

function stripGradleComments(source) {
  const text = String(source ?? "")
  let out = ""
  let i = 0
  let inSingle = false
  let inDouble = false
  while (i < text.length) {
    const ch = text[i]
    const next = text[i + 1]
    if (!inSingle && !inDouble && ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++
      continue
    }
    if (!inSingle && !inDouble && ch === "/" && next === "*") {
      i += 2
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++
      i += 2
      continue
    }
    if (!inDouble && ch === "'" && text[i - 1] !== "\\") inSingle = !inSingle
    else if (!inSingle && ch === '"' && text[i - 1] !== "\\") inDouble = !inDouble
    out += ch
    i++
  }
  return out
}

function extractBalancedBlock(text, keyword) {
  const regex = new RegExp("\\b" + keyword + "\\s*\\{", "m")
  const match = regex.exec(text)
  if (!match) return null
  let depth = 0
  const start = match.index + match[0].length
  for (let i = match.index + match[0].length - 1; i < text.length; i++) {
    if (text[i] === "{") depth++
    else if (text[i] === "}") {
      depth--
      if (depth === 0) return text.slice(start, i)
    }
  }
  return null
}

function parseProperties(text) {
  const result = {}
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#") || line.startsWith("!")) continue
    const eq = line.indexOf("=")
    if (eq < 1) continue
    const key = line.slice(0, eq).trim()
    const val = line.slice(eq + 1).trim()
      .replace(/\\:/g, ":")
      .replace(/\\\\/g, "\\")
    result[key] = val
  }
  return result
}

function parseSettingsGradle(text) {
  const clean = stripGradleComments(text)
  const includes = [...clean.matchAll(/include\s+['"]:([^'"]+)['"]/g)].map((m) => m[1])
  const dirMap = new Map()
  for (const m of clean.matchAll(/project\(\s*['"]:([^'"]+)['"]\s*\)\.projectDir\s*=\s*new\s+File\(\s*settingsDir\s*,\s*['"]([^'"]+)['"]\s*\)/g)) {
    dirMap.set(m[1], m[2])
  }
  let moduleName = includes.find((name) => dirMap.get(name) === "app")
    || includes.find((name) => name === "app" || name === "game")
    || includes[includes.length - 1]
    || "app"
  const moduleRelDir = dirMap.get(moduleName) || moduleName
  return { moduleName, moduleRelDir, modules: includes }
}

function parseRootBuildGradle(text) {
  const clean = stripGradleComments(text)
  const agpVersion = /com\.android\.tools\.build:gradle:([0-9.]+)/.exec(clean)?.[1] || ""
  const agpMajor = agpVersion ? Number(agpVersion.split(".")[0]) : null
  const agpMinor = agpVersion ? Number(agpVersion.split(".")[1] ?? 0) : null
  return {
    agpVersion,
    agpMajor: Number.isFinite(agpMajor) ? agpMajor : null,
    agpMinor: Number.isFinite(agpMinor) ? agpMinor : null,
  }
}

function checkJdkCompatibility({ agpVersion, agpMajor, agpMinor, javaCompat, jdkInfo }) {
  const minMajor = Math.max(
    Number(javaCompat) || 0,
    agpMajor >= 8 ? 17 : (agpMajor === 7 ? 11 : 8),
  )
  const maxMajor = agpMajor === 7
    ? 17
    : (agpMajor === 8 && (agpMinor ?? 0) < 3 ? 17 : null)
  if (!jdkInfo || !jdkInfo.major) {
    return {
      ok: false,
      minMajor,
      maxMajor,
      message: "未找到与工程兼容的 JDK（AGP " + (agpVersion || "?") + " / Java " + (javaCompat || "?")
        + " 要求 JDK " + minMajor + (maxMajor && maxMajor !== minMajor ? "~" + maxMajor : (maxMajor ? "" : "+"))
        + "），请在节点属性中手动填写 javaHome",
    }
  }
  if (jdkInfo.major < minMajor || (maxMajor && jdkInfo.major > maxMajor)) {
    return {
      ok: false,
      minMajor,
      maxMajor,
      message: "JDK 版本不兼容：当前选定 JDK " + jdkInfo.version + "（" + jdkInfo.dir + "），但 AGP "
        + (agpVersion || "?") + " + Java " + (javaCompat || "?") + " 要求 JDK "
        + minMajor + (maxMajor && maxMajor !== minMajor ? "~" + maxMajor : (maxMajor ? "（不兼容 JDK " + jdkInfo.major + "）" : "+")),
    }
  }
  return { ok: true, minMajor, maxMajor, message: "" }
}

function parseAppBuildGradle(text) {
  const clean = stripGradleComments(text)
  const compileSdk = Number(/\bcompileSdk(?:Version)?\s+(\d+)/.exec(clean)?.[1] ?? 0) || null
  const minSdk = Number(/\bminSdk(?:Version)?\s+(\d+)/.exec(clean)?.[1] ?? 0) || null
  const targetSdk = Number(/\btargetSdk(?:Version)?\s+(\d+)/.exec(clean)?.[1] ?? 0) || null
  const baseAppId = /\bapplicationId\s+["']([^"']+)["']/.exec(clean)?.[1] || ""
  const javaCompat = /sourceCompatibility\s+JavaVersion\.VERSION_(\d+)/.exec(clean)?.[1] || ""
  const targetDirMatch = /def\s+targetDir\s*=\s*file\(\s*["']\$project\.rootDir\/([^"']+)["']\s*\)/.exec(clean)
  const outputRelDir = targetDirMatch?.[1] || ""
  const assetsRepoMatch = /srcDir(?:s\s*=)?[^\n]*['"](\.\.\/[^'"]*assets_repo[^'"]*)['"]/.exec(clean)
  const assetsRepoRel = assetsRepoMatch?.[1] || ""

  const flavorsBlock = extractBalancedBlock(clean, "productFlavors") || ""
  const flavors = []
  let idx = 0
  while (idx < flavorsBlock.length) {
    const m = /([A-Za-z_][\w-]*)\s*\{/.exec(flavorsBlock.slice(idx))
    if (!m) break
    const name = m[1]
    const openPos = idx + m.index + m[0].length - 1
    let depth = 0
    let endPos = openPos
    for (let j = openPos; j < flavorsBlock.length; j++) {
      if (flavorsBlock[j] === "{") depth++
      else if (flavorsBlock[j] === "}") {
        depth--
        if (depth === 0) { endPos = j; break }
      }
    }
    const body = flavorsBlock.slice(openPos + 1, endPos)
    const explicitId = /\bapplicationId\s+["']([^"']+)["']/.exec(body)?.[1]
    const suffix = /\bapplicationIdSuffix\s+["']([^"']+)["']/.exec(body)?.[1] || ""
    const channel = /\bchannel\s*:\s*["']([^"']+)["']/.exec(body)?.[1] || name
    const payChannelId = /\bpay_channel_id\s*:\s*["']([^"']+)["']/.exec(body)?.[1] || ""
    flavors.push({
      name,
      channel,
      payChannelId,
      applicationId: explicitId || (baseAppId ? baseAppId + suffix : suffix),
    })
    idx = endPos + 1
  }
  return {
    compileSdk,
    minSdk,
    targetSdk,
    baseAppId,
    javaCompat,
    outputRelDir,
    assetsRepoRel,
    flavors,
  }
}

function compareVersionNames(a, b) {
  const pa = a.split(".").map((n) => Number(n) || 0)
  const pb = b.split(".").map((n) => Number(n) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff !== 0) return diff
  }
  return a.localeCompare(b)
}

function locateSdkTools(sdkDir) {
  if (!sdkDir || !fs.existsSync(sdkDir)) {
    return { buildToolsDir: "", aapt2Path: "", apksignerPath: "", adbPath: "" }
  }
  const platformTools = path.join(sdkDir, "platform-tools")
  const adbCandidate = path.join(platformTools, isWin ? "adb.exe" : "adb")
  const adbPath = fs.existsSync(adbCandidate) ? adbCandidate : ""
  const btRoot = path.join(sdkDir, "build-tools")
  let buildToolsDir = ""
  let aapt2Path = ""
  let apksignerPath = ""
  if (fs.existsSync(btRoot)) {
    const versions = fs.readdirSync(btRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort(compareVersionNames)
      .reverse()
    for (const ver of versions) {
      const dir = path.join(btRoot, ver)
      const aapt2 = path.join(dir, isWin ? "aapt2.exe" : "aapt2")
      const apksigner = path.join(dir, isWin ? "apksigner.bat" : "apksigner")
      if (!buildToolsDir && (fs.existsSync(aapt2) || fs.existsSync(apksigner))) buildToolsDir = dir
      if (!aapt2Path && fs.existsSync(aapt2)) aapt2Path = aapt2
      if (!apksignerPath && fs.existsSync(apksigner)) apksignerPath = apksigner
      if (aapt2Path && apksignerPath) break
    }
  }
  return { buildToolsDir, aapt2Path, apksignerPath, adbPath }
}

function readJdkRelease(jdkDir) {
  if (!jdkDir) return null
  const javaBin = path.join(jdkDir, "bin", isWin ? "java.exe" : "java")
  if (!fs.existsSync(javaBin)) return null
  const releaseFile = path.join(jdkDir, "release")
  let version = ""
  if (fs.existsSync(releaseFile)) {
    try {
      const content = fs.readFileSync(releaseFile, "utf8")
      version = /JAVA_VERSION="([^"]+)"/.exec(content)?.[1] || ""
    } catch {}
  }
  const major = version.startsWith("1.") ? Number(version.split(".")[1]) : Number(version.split(".")[0])
  return { dir: path.resolve(jdkDir), version: version || "unknown", major: Number.isFinite(major) ? major : null }
}

function locateMatchingJdk(requiredMajor, explicitJavaHome = "") {
  if (explicitJavaHome) {
    const info = readJdkRelease(explicitJavaHome)
    if (!info) throw new Error("指定的 JDK 目录无效（缺少 bin/java）：" + explicitJavaHome)
    return info
  }
  const targetMajor = Number(requiredMajor) || 17
  const directCandidates = [
    "C:\\Program Files\\Android\\Android Studio\\jbr",
    "E:\\Android\\Android Studio\\jbr",
    "D:\\Android\\Android Studio\\jbr",
    "/Applications/Android Studio.app/Contents/jbr/Contents/Home",
  ]
  const scanRoots = [
    "E:\\Java",
    "D:\\Java",
    "C:\\Java",
    "C:\\Program Files\\Java",
    "C:\\Program Files\\Eclipse Adoptium",
    "C:\\Program Files\\Microsoft",
    path.join(os.homedir(), ".gradle", "jdks"),
    "/Library/Java/JavaVirtualMachines",
    "/usr/lib/jvm",
  ]
  const candidates = []
  const seen = new Set()
  const addCandidate = (dir) => {
    const resolved = path.resolve(dir)
    const key = isWin ? resolved.toLowerCase() : resolved
    if (seen.has(key)) return
    seen.add(key)
    const info = readJdkRelease(resolved)
    if (info) candidates.push(info)
  }
  for (const dir of directCandidates) addCandidate(dir)
  for (const root of scanRoots) {
    if (!fs.existsSync(root)) continue
    let entries
    try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const sub = path.join(root, entry.name)
      addCandidate(sub)
      const macHome = path.join(sub, "Contents", "Home")
      if (fs.existsSync(macHome)) addCandidate(macHome)
    }
  }
  const exact = candidates.find((c) => c.major === targetMajor)
  if (exact) return exact
  return candidates.find((c) => c.major === 17) || null
}

function quoteWinArg(arg) {
  const s = String(arg ?? "")
  if (!s) return '""'
  if (!/[\s"&|<>^()]/.test(s)) return s
  return '"' + s.replace(/"/g, '\\"') + '"'
}

function runProcess(command, args = [], options = {}) {
  const {
    cwd,
    timeoutMs = 120000,
    signal,
    onLine,
    useCmdWrapper = false,
    javaHome = "",
  } = options
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("操作已取消"))
      return
    }
    const spawnCmd = isWin && (useCmdWrapper || javaHome || /\.(?:bat|cmd)$/i.test(command))
      ? "cmd.exe"
      : command
    const cmdPrefix = isWin && javaHome
      ? 'set "JAVA_HOME=' + String(javaHome).replace(/"/g, "") + '" && set "PATH=' + path.join(String(javaHome).replace(/"/g, ""), "bin") + ';%PATH%" && '
      : ""
    const spawnArgs = spawnCmd === "cmd.exe"
      ? ["/d", "/s", "/c", cmdPrefix + [quoteWinArg(command), ...args.map(quoteWinArg)].join(" ")]
      : args
    const child = spawn(spawnCmd, spawnArgs, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: spawnCmd === "cmd.exe",
    })
    let stdout = ""
    let stderr = ""
    let lineBuf = ""
    let settled = false
    const killTree = () => {
      try { child.stdout?.destroy() } catch {}
      try { child.stderr?.destroy() } catch {}
      try {
        if (isWin && child.pid) {
          const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true })
          killer.unref()
        }
        child.kill("SIGKILL")
      } catch {}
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
      killTree()
      finish(signal?.reason ?? new Error("构建进程已取消"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    const timer = setTimeout(() => {
      killTree()
      finish(new Error("命令执行超时 (" + Math.round(timeoutMs / 1000) + " s)"))
    }, Math.max(1000, timeoutMs))
    timer.unref?.()

    const MAX_CAPTURE = 512 * 1024
    const appendTail = (current, chunk) => {
      const next = current + chunk
      return next.length > MAX_CAPTURE ? next.slice(next.length - MAX_CAPTURE) : next
    }
    const pushChunk = (chunk, isErr) => {
      if (isErr) stderr = appendTail(stderr, chunk)
      else stdout = appendTail(stdout, chunk)
      if (typeof onLine === "function") {
        lineBuf += chunk
        const lines = lineBuf.split(/\r?\n/)
        lineBuf = lines.pop() ?? ""
        for (const line of lines) {
          const trimmed = line.trim()
          if (trimmed) onLine(trimmed, isErr)
        }
      }
    }
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk) => pushChunk(chunk, false))
    child.stderr.on("data", (chunk) => pushChunk(chunk, true))
    child.on("error", (error) => finish(new Error("无法启动命令「" + command + "」：" + error.message)))
    child.on("close", (code) => {
      if (typeof onLine === "function" && lineBuf.trim()) onLine(lineBuf.trim(), false)
      finish(null, { stdout, stderr, exitCode: code ?? -1 })
    })
  })
}

async function countDirStats(dir, maxFiles = 200000) {
  let fileCount = 0
  let totalBytes = 0
  let latestMtime = 0
  const stack = [dir]
  while (stack.length && fileCount < maxFiles) {
    const current = stack.pop()
    let entries
    try { entries = await fsp.readdir(current, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.isFile()) {
        fileCount++
        try {
          const st = await fsp.stat(full)
          totalBytes += st.size
          if (st.mtimeMs > latestMtime) latestMtime = st.mtimeMs
        } catch {}
      }
    }
  }
  return { fileCount, totalBytes, latestMtime }
}

async function listApks(dir) {
  if (!dir || !fs.existsSync(dir)) return []
  const found = []
  const stack = [dir]
  while (stack.length) {
    const current = stack.pop()
    let entries
    try { entries = await fsp.readdir(current, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile() && /\.apk$/i.test(entry.name)) {
        const st = await fsp.stat(full)
        found.push({ path: full, name: entry.name, sizeBytes: st.size, mtimeMs: st.mtimeMs })
      }
    }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return found
}

function formatMB(bytes) {
  return Number((bytes / (1024 * 1024)).toFixed(2))
}

function splitTokens(raw) {
  return String(raw ?? "")
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function normalizeRelAssetPath(rel) {
  return String(rel ?? "").replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase()
}

async function listRelFiles(rootDir) {
  const results = []
  if (!rootDir || !fs.existsSync(rootDir)) return results
  const stack = [rootDir]
  while (stack.length) {
    const current = stack.pop()
    let entries
    try { entries = await fsp.readdir(current, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile()) results.push(path.relative(rootDir, full).replace(/\\/g, "/"))
    }
  }
  return results
}

async function collectFlavorOverridePaths(project) {
  const moduleDir = project?.moduleDir
  const active = Array.isArray(project?.activeFlavors) ? project.activeFlavors : []
  const selected = Array.isArray(project?.selectedFlavors) && project.selectedFlavors.length
    ? project.selectedFlavors
    : active
  if (!moduleDir || !active.length) return new Map()

  const perFlavor = new Map()
  for (const flavor of active) {
    const flavorAssets = path.join(moduleDir, "src", flavor, "assets")
    const files = await listRelFiles(flavorAssets)
    perFlavor.set(flavor, new Map(files.map((rel) => [normalizeRelAssetPath(rel), rel])))
  }

  const overrides = new Map()
  for (const flavor of selected) {
    for (const [norm, rel] of perFlavor.get(flavor) ?? []) {
      overrides.set(norm, rel)
    }
  }
  const first = perFlavor.get(active[0]) ?? new Map()
  for (const [norm, rel] of first) {
    if (active.every((f) => perFlavor.get(f)?.has(norm))) {
      overrides.set(norm, rel)
    }
  }
  return overrides
}

function parseArgsList(raw) {
  const text = String(raw ?? "").trim()
  if (!text) return []
  return text.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((s) => s.replace(/^["']|["']$/g, "")) ?? []
}

function extractGradleFailure(stdout, stderr) {
  const stderrLines = String(stderr ?? "").split(/\r?\n/).map((l) => l.trimEnd())
  const stdoutLines = String(stdout ?? "").split(/\r?\n/).map((l) => l.trimEnd())
  const combined = [...stderrLines, ...stdoutLines]

  const whatWentWrong = []
  const wIdx = combined.findIndex((l) => /^\*\s*What went wrong:/i.test(l.trim()))
  if (wIdx >= 0) {
    for (let i = wIdx + 1; i < combined.length && whatWentWrong.length < 24; i++) {
      const trimmed = combined[i].trim()
      if (/^\*\s*(?:Try|Get more help|Exception is):/i.test(trimmed) || /^BUILD FAILED/i.test(trimmed)) break
      if (trimmed) whatWentWrong.push(trimmed)
    }
  }

  const causedBy = []
  const seen = new Set(whatWentWrong)
  for (const line of combined) {
    const trimmed = line.trim()
    if (!trimmed || seen.has(trimmed)) continue
    if (/^Caused by:/i.test(trimmed)) {
      seen.add(trimmed)
      causedBy.push(trimmed)
      if (causedBy.length >= 6) break
    }
  }

  const detailLines = []
  for (const line of combined) {
    const trimmed = line.trim()
    if (!trimmed || seen.has(trimmed)) continue
    if (/^(?:e:|ERROR:|error:|> Task .* FAILED|Execution failed|AAPT:|ld:|clang\+\+:)|(?:\.java:\d+:\s*error:|\.(?:kt|cpp|c|h|xml|gradle):\d+)/i.test(trimmed)) {
      seen.add(trimmed)
      detailLines.push(trimmed)
      if (detailLines.length >= 16) break
    }
  }

  const tailLines = combined.map((l) => l.trim()).filter(Boolean).slice(-35)
  const sections = []
  if (whatWentWrong.length) sections.push("【What went wrong】\n" + whatWentWrong.join("\n"))
  if (causedBy.length) sections.push("【Caused by】\n" + causedBy.join("\n"))
  if (detailLines.length) sections.push("【编译 / 工具错误详情】\n" + detailLines.join("\n"))
  if (!sections.length && tailLines.length) sections.push("【构建日志尾部】\n" + tailLines.slice(-20).join("\n"))

  return {
    summary: sections.join("\n\n"),
    tail: tailLines.join("\n"),
  }
}

module.exports = (sdk) => {
  const execIn = sdk.pin("in", "执行", "Exec", true)
  const done = sdk.pin("done", "完成", "Exec")
  const failed = sdk.pin("failed", "失败", "Exec")
  const errorPin = sdk.pin("error", "错误信息", "Text")
  const cfg = (ctx, key, fallback) => ctx.node.config[key] ?? fallback

  return sdk.definePlugin({
    group: "Android 打包",
    types: [
      {
        id: "android.ProjectInfo",
        slug: "android-project",
        label: "Android 工程信息",
        color: "#3ddc84",
        accepts: (v) => sdk.asRecord(v) && typeof v.projectDir === "string" && typeof v.moduleName === "string",
      },
      {
        id: "android.ApkArtifact",
        slug: "android-apk",
        label: "APK 产物",
        color: "#67d5b5",
        accepts: (v) => sdk.asRecord(v) && typeof v.path === "string" && typeof v.flavor === "string",
      },
    ],
    nodes: [
      {
        id: "android.inspect-project",
        label: "Android 工程预检",
        glyph: "settings",
        style: "data",
        mode: "action",
        width: 256,
        inputs: [
          execIn,
          sdk.pin("projectDir", "工程目录", "Text"),
          sdk.pin("requestedFlavors", "目标渠道", "Text"),
        ],
        outputs: [
          done,
          failed,
          sdk.pin("project", "工程信息", "android.ProjectInfo"),
          sdk.pin("flavors", "渠道列表", "Text[]"),
          sdk.pin("flavorsText", "渠道文本", "Text"),
          sdk.pin("summary", "预检报告", "Text"),
          sdk.pin("ready", "环境就绪", "Boolean"),
          errorPin,
        ],
        defaults: {
          projectDir: "",
          requestedFlavors: "ero18",
          javaHome: "",
          probeJava: true,
        },
        summary: { field: "requestedFlavors", fallback: "扫描渠道与构建环境" },
        fields: [
          sdk.field("projectDir", "Android 工程根目录（留空使用工作目录）", "Text", "text"),
          sdk.field("requestedFlavors", "目标渠道（逗号分隔，填 all 表示全部现役渠道）", "Text", "text"),
          sdk.field("javaHome", "指定 Gradle JDK 目录（留空按 build.gradle 自动匹配，如 E:\\Java\\17）", "Text", "text"),
          sdk.field("probeJava", "探测本机 JDK 版本", "Boolean", "select", { options: [[true, "开启"], [false, "跳过"]] }),
        ],
        steps: sdk.describe(["parse", "probe", "check"], ["解析 Gradle 工程与渠道", "探测 JDK / Android SDK", "校验目标渠道与签名配置"]),
        async run(ctx) {
          const rawDir = String((await ctx.input("projectDir")) || cfg(ctx, "projectDir", "")).trim()
          const requestedRaw = String((await ctx.input("requestedFlavors")) || cfg(ctx, "requestedFlavors", "")).trim()
          const projectDir = rawDir ? path.resolve(rawDir) : path.resolve(".")

          const parsed = await ctx.step("parse", async () => {
            if (!fs.existsSync(projectDir)) throw new Error("Android 工程目录不存在：" + projectDir)
            const settingsPath = path.join(projectDir, "settings.gradle")
            if (!fs.existsSync(settingsPath)) throw new Error("目录缺少 settings.gradle：" + projectDir)
            const settingsInfo = parseSettingsGradle(await fsp.readFile(settingsPath, "utf8"))
            const rootGradlePath = path.join(projectDir, "build.gradle")
            const rootGradleInfo = fs.existsSync(rootGradlePath)
              ? parseRootBuildGradle(await fsp.readFile(rootGradlePath, "utf8"))
              : { agpVersion: "", agpMajor: null, agpMinor: null }
            const moduleDir = path.resolve(projectDir, settingsInfo.moduleRelDir)
            const appGradlePath = path.join(moduleDir, "build.gradle")
            if (!fs.existsSync(appGradlePath)) throw new Error("找不到模块 build.gradle：" + appGradlePath)
            const gradleInfo = parseAppBuildGradle(await fsp.readFile(appGradlePath, "utf8"))
            const gradlePropsPath = path.join(projectDir, "gradle.properties")
            const gradleProps = fs.existsSync(gradlePropsPath) ? parseProperties(await fsp.readFile(gradlePropsPath, "utf8")) : {}
            const localPropsPath = path.join(projectDir, "local.properties")
            const localProps = fs.existsSync(localPropsPath) ? parseProperties(await fsp.readFile(localPropsPath, "utf8")) : {}
            return { settingsInfo, rootGradleInfo, moduleDir, gradleInfo, gradleProps, localProps }
          }, (res) => ":" + res.settingsInfo.moduleName + " · " + res.gradleInfo.flavors.length + " 个现役渠道")

          const env = await ctx.step("probe", async () => {
            const sdkDir = parsed.localProps["sdk.dir"] || ""
            const ndkDir = parsed.localProps["ndk.dir"] || ""
            const tools = locateSdkTools(sdkDir)
            const wrapperName = isWin ? "gradlew.bat" : "gradlew"
            const gradleWrapper = path.join(projectDir, wrapperName)
            const explicitJavaHome = String(cfg(ctx, "javaHome", "")).trim()
            const matchedJdk = locateMatchingJdk(parsed.gradleInfo.javaCompat || "17", explicitJavaHome)
            const jdkCheck = checkJdkCompatibility({
              agpVersion: parsed.rootGradleInfo.agpVersion,
              agpMajor: parsed.rootGradleInfo.agpMajor,
              agpMinor: parsed.rootGradleInfo.agpMinor,
              javaCompat: parsed.gradleInfo.javaCompat,
              jdkInfo: matchedJdk,
            })
            let javaVersion = matchedJdk
              ? ("JDK " + matchedJdk.version + " (" + matchedJdk.dir + ")")
              : (cfg(ctx, "probeJava", true) === false ? "已跳过探测" : "未检测到兼容 JDK")
            if (!matchedJdk && cfg(ctx, "probeJava", true) !== false) {
              try {
                const j = await runProcess("java", ["-version"], { cwd: projectDir, timeoutMs: 4000, signal: ctx.signal })
                const firstLine = (j.stderr || j.stdout).split(/\r?\n/).find((l) => l.trim()) || ""
                if (firstLine.trim()) javaVersion = "默认 " + firstLine.trim()
              } catch {}
            }
            const keystoreRel = parsed.gradleProps.RELEASE_STORE_FILE || ""
            const keystorePath = keystoreRel ? path.resolve(parsed.moduleDir, keystoreRel) : ""
            const keystoreExists = Boolean(keystorePath && fs.existsSync(keystorePath))
            const outputDir = parsed.gradleInfo.outputRelDir
              ? path.resolve(projectDir, parsed.gradleInfo.outputRelDir)
              : path.join(parsed.moduleDir, "build", "outputs", "apk")
            const assetsRepoDir = parsed.gradleInfo.assetsRepoRel
              ? path.resolve(parsed.moduleDir, parsed.gradleInfo.assetsRepoRel)
              : ""
            return {
              sdkDir,
              ndkDir,
              ...tools,
              gradleWrapper: fs.existsSync(gradleWrapper) ? gradleWrapper : "",
              javaHome: matchedJdk?.dir || "",
              javaVersion,
              jdkCheck,
              signing: {
                configured: Boolean(keystoreRel && parsed.gradleProps.RELEASE_KEY_ALIAS),
                storeFile: keystorePath,
                storeExists: keystoreExists,
                keyAlias: parsed.gradleProps.RELEASE_KEY_ALIAS || "",
              },
              outputDir,
              assetsRepoDir,
            }
          }, (res) => res.buildToolsDir ? "SDK & build-tools 就绪" : "未找到 build-tools")

          const checked = await ctx.step("check", async () => {
            const activeFlavorNames = parsed.gradleInfo.flavors.map((f) => f.name)
            let selected = []
            if (!requestedRaw || requestedRaw.toLowerCase() === "all") {
              selected = activeFlavorNames.slice()
            } else {
              selected = splitTokens(requestedRaw)
              const unknown = selected.filter((name) => !activeFlavorNames.includes(name))
              if (unknown.length) {
                throw new Error("请求了未启用或不存在的渠道：" + unknown.join(", ") + "（当前现役渠道：" + activeFlavorNames.join(", ") + "）")
              }
            }
            const warnings = []
            if (!env.gradleWrapper) warnings.push("缺少 Gradle Wrapper（gradlew.bat / gradlew）")
            if (!env.sdkDir || !fs.existsSync(env.sdkDir)) warnings.push("local.properties 中的 sdk.dir 无效：" + (env.sdkDir || "未配置"))
            if (!env.signing.storeExists) warnings.push("Release 签名 keystore 不存在：" + (env.signing.storeFile || "未配置"))
            if (!env.jdkCheck.ok) {
              if (cfg(ctx, "probeJava", true) !== false && parsed.rootGradleInfo.agpVersion) {
                throw new Error(env.jdkCheck.message)
              }
              warnings.push(env.jdkCheck.message)
            }
            if (selected.includes("playhorny")) {
              const hornyCfg = path.join(parsed.moduleDir, "src", "playhorny", "assets", "res", "HornyConfig.json")
              if (!fs.existsSync(hornyCfg)) {
                warnings.push("playhorny 渠道缺少必要配置：app/src/playhorny/assets/res/HornyConfig.json")
              }
            }
            const ready = Boolean(env.gradleWrapper && env.sdkDir && fs.existsSync(env.sdkDir) && env.jdkCheck.ok)
            return { activeFlavorNames, selected, warnings, ready }
          }, (res) => "选中 " + res.selected.length + " 个渠道：" + res.selected.join(", "))

          const project = {
            projectDir,
            moduleName: parsed.settingsInfo.moduleName,
            moduleDir: parsed.moduleDir,
            agpVersion: parsed.rootGradleInfo.agpVersion,
            compileSdk: parsed.gradleInfo.compileSdk,
            minSdk: parsed.gradleInfo.minSdk,
            targetSdk: parsed.gradleInfo.targetSdk,
            javaCompat: parsed.gradleInfo.javaCompat,
            flavors: parsed.gradleInfo.flavors,
            activeFlavors: checked.activeFlavorNames,
            selectedFlavors: checked.selected,
            signing: env.signing,
            sdkDir: env.sdkDir,
            ndkDir: env.ndkDir,
            buildToolsDir: env.buildToolsDir,
            aapt2Path: env.aapt2Path,
            apksignerPath: env.apksignerPath,
            adbPath: env.adbPath,
            gradleWrapper: env.gradleWrapper,
            javaHome: env.javaHome,
            javaVersion: env.javaVersion,
            outputDir: env.outputDir,
            assetsRepoDir: env.assetsRepoDir,
            warnings: checked.warnings,
          }

          const summaryLines = [
            "工程目录：" + projectDir,
            "Gradle 模块：:" + project.moduleName + "（目录 " + path.relative(projectDir, project.moduleDir)
              + (project.agpVersion ? "，AGP " + project.agpVersion : "")
              + "，Java " + (project.javaCompat || "?") + "，compileSdk " + (project.compileSdk || "?") + "）",
            "现役渠道（" + checked.activeFlavorNames.length + "）：" + checked.activeFlavorNames.join(", "),
            "本次计划打包（" + checked.selected.length + "）：" + checked.selected.join(", "),
            "签名配置：" + (project.signing.storeExists ? "就绪 (" + project.signing.keyAlias + ")" : "未就绪"),
            "Gradle JDK：" + project.javaVersion,
            "Android SDK：" + (project.sdkDir || "未配置") + (project.buildToolsDir ? "（build-tools " + path.basename(project.buildToolsDir) + "）" : ""),
            "APK 输出目录：" + project.outputDir,
            ...(checked.warnings.length ? ["⚠ 告警：" + checked.warnings.join("；")] : []),
          ]
          const summary = summaryLines.join("\n")
          ctx.log("Android 工程预检完成 · :" + project.moduleName + " · 计划打包：" + checked.selected.join(", "), checked.warnings.length ? "warn" : "good")

          return {
            outputs: {
              project,
              flavors: checked.selected,
              flavorsText: checked.selected.join(", "),
              summary,
              ready: checked.ready,
            },
            next: "done",
            preview: {
              kind: "table",
              title: "Android 工程预检",
              columns: ["检查项", "状态", "详情"],
              rows: [
                ["模块 / SDK", "OK", ":" + project.moduleName + " · compileSdk " + (project.compileSdk || "?") + " · Java " + (project.javaCompat || "?")],
                ["待打包渠道", checked.selected.length + " 个", checked.selected.join(", ")],
                ["签名 Keystore", project.signing.storeExists ? "就绪" : "缺失", project.signing.keyAlias || "未配置"],
                ["Build Tools", project.apksignerPath ? "就绪" : "缺失", project.buildToolsDir ? path.basename(project.buildToolsDir) : "未找到"],
                ["Gradle JDK", env.jdkCheck.ok ? "匹配" : "不兼容", project.javaVersion],
              ],
            },
          }
        },
      },
      {
        id: "android.sync-assets",
        label: "资源目录校验 / 同步",
        glyph: "file",
        style: "file",
        mode: "action",
        width: 244,
        inputs: [
          execIn,
          sdk.pin("project", "工程信息", "android.ProjectInfo"),
          sdk.pin("sync", "执行同步", "Boolean"),
          sdk.pin("sourceDir", "源资源目录", "Text"),
          sdk.pin("targetDir", "目标资源目录", "Text"),
        ],
        outputs: [
          done,
          failed,
          sdk.pin("assetsDir", "资源目录", "Text"),
          sdk.pin("fileCount", "文件数", "Number"),
          sdk.pin("summary", "资源摘要", "Text"),
          errorPin,
        ],
        defaults: {
          sync: false,
          sourceDir: "",
          targetDir: "",
          cleanTarget: false,
          pruneFlavorConflicts: true,
          excludePaths: "",
        },
        summary: {
          field: "sync",
          map: {
            false: "仅校验资源目录（只读）",
            true: "从源目录同步资源",
          },
        },
        fields: [
          sdk.field("sync", "同步模式（未连线时生效）", "Boolean", "select", {
            options: [
              [false, "仅校验目标目录（只读，不改动文件）"],
              [true, "从源目录同步到目标资源目录"],
            ],
          }),
          sdk.field("sourceDir", "源资源目录（执行同步时复制，支持相对工程目录或绝对路径）", "Text", "text"),
          sdk.field("targetDir", "目标资源目录（留空自动取 build.gradle 中的 assets 目录）", "Text", "text"),
          sdk.field("cleanTarget", "同步前清空目标目录", "Boolean", "select", {
            options: [[false, "增量覆盖（推荐）"], [true, "先清空再复制"]],
          }),
          sdk.field("pruneFlavorConflicts", "自动排除渠道 assets 覆写冲突文件（防 Duplicate resources）", "Boolean", "select", {
            options: [[true, "开启（推荐）"], [false, "关闭"]],
          }),
          sdk.field("excludePaths", "额外排除相对路径（逗号或换行分隔，如 src/config_demo.luac）", "Text", "text"),
        ],
        steps: sdk.describe(["prepare", "verify"], ["校验或同步资源目录", "统计文件数量与冲突检测"]),
        async run(ctx) {
          const project = await ctx.input("project")
          const shouldSync = Boolean(await ctx.input("sync"))
          const rawTarget = String((await ctx.input("targetDir")) || cfg(ctx, "targetDir", "")).trim()
          const targetDir = rawTarget
            ? path.resolve(project?.projectDir || ".", rawTarget)
            : (project?.assetsRepoDir || path.resolve(project?.moduleDir || ".", "src", "main", "assets"))

          const pruneFlavorConflicts = cfg(ctx, "pruneFlavorConflicts", true) !== false
          const excludeMap = pruneFlavorConflicts ? await collectFlavorOverridePaths(project) : new Map()
          for (const extra of splitTokens(cfg(ctx, "excludePaths", ""))) {
            const clean = extra.replace(/\\/g, "/").replace(/^\/+/, "")
            if (clean) excludeMap.set(normalizeRelAssetPath(clean), clean)
          }

          let prunedList = []
          await ctx.step("prepare", async (report) => {
            if (!shouldSync) {
              report("只读校验资源目录")
              if (!fs.existsSync(targetDir)) throw new Error("找不到目标资源目录：" + targetDir)
              return
            }
            const rawSource = String((await ctx.input("sourceDir")) || cfg(ctx, "sourceDir", "")).trim()
            if (!rawSource) throw new Error("执行同步需要配置 sourceDir 源资源目录")
            const sourceDir = path.resolve(project?.projectDir || ".", rawSource)
            if (!fs.existsSync(sourceDir)) throw new Error("找不到源资源目录：" + sourceDir)
            report("同步 " + path.basename(sourceDir) + " → " + path.basename(targetDir))
            if (cfg(ctx, "cleanTarget", false) && fs.existsSync(targetDir)) {
              await fsp.rm(targetDir, { recursive: true, force: true })
            }
            await fsp.mkdir(targetDir, { recursive: true })
            const excludedSeen = new Set()
            await fsp.cp(sourceDir, targetDir, {
              recursive: true,
              force: true,
              filter: (srcPath) => {
                if (srcPath === sourceDir || excludeMap.size === 0) return true
                const rel = path.relative(sourceDir, srcPath)
                const norm = normalizeRelAssetPath(rel)
                if (excludeMap.has(norm)) {
                  excludedSeen.add(excludeMap.get(norm))
                  return false
                }
                return true
              },
            })
            for (const rel of excludeMap.values()) {
              const targetFile = path.join(targetDir, ...rel.split("/"))
              if (fs.existsSync(targetFile)) {
                await fsp.rm(targetFile, { force: true })
                excludedSeen.add(rel)
              }
            }
            prunedList = [...excludedSeen].sort()
            if (prunedList.length) {
              ctx.log("已自动排除渠道覆写冲突文件（" + prunedList.length + "）：" + prunedList.join(", "), "info")
            }
          }, () => shouldSync
            ? ("已同步源目录" + (prunedList.length ? "（排除 " + prunedList.length + " 个冲突文件）" : ""))
            : "目标资源目录只读就绪")

          const stats = await ctx.step("verify", async () => {
            const entries = await fsp.readdir(targetDir, { withFileTypes: true })
            const topDirs = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort()
            const counts = await countDirStats(targetDir)
            if (counts.fileCount === 0) throw new Error("资源目录为空：" + targetDir)
            const remainingConflicts = []
            for (const rel of excludeMap.values()) {
              if (fs.existsSync(path.join(targetDir, ...rel.split("/")))) {
                remainingConflicts.push(rel)
              }
            }
            remainingConflicts.sort()
            return { ...counts, topDirs, remainingConflicts }
          }, (s) => s.fileCount + " 个文件 · " + formatMB(s.totalBytes) + " MB" + (s.remainingConflicts.length ? " · ⚠ " + s.remainingConflicts.length + " 冲突" : ""))

          const updatedAt = stats.latestMtime ? new Date(stats.latestMtime).toLocaleString("zh-CN", { hour12: false }) : "未知"
          const dirSummary = stats.topDirs.length ? stats.topDirs.slice(0, 6).join(", ") : "（无子目录）"
          const modeLabel = shouldSync ? "同步复制" : "只读校验"
          const summaryLines = [
            "资源目录：" + targetDir,
            "模式：" + modeLabel,
            "状态：" + stats.fileCount + " 个文件（" + formatMB(stats.totalBytes) + " MB），一级目录：" + dirSummary + "，最近更新：" + updatedAt,
          ]
          if (prunedList.length) {
            summaryLines.push("已自动排除渠道覆写冲突（" + prunedList.length + "）：" + prunedList.join(", "))
          }
          if (stats.remainingConflicts.length) {
            const msg = "⚠ 检测到 " + stats.remainingConflicts.length + " 个文件与渠道 src/<flavor>/assets 重名，Gradle mergeAssets 将报 Duplicate resources：" + stats.remainingConflicts.join(", ")
            summaryLines.push(msg)
            ctx.log(msg, "warn")
          }
          const summary = summaryLines.join("\n")
          ctx.log("资源目录" + modeLabel + "通过 · " + stats.fileCount + " 个文件（" + formatMB(stats.totalBytes) + " MB）", stats.remainingConflicts.length ? "warn" : "good")

          return {
            outputs: {
              assetsDir: targetDir,
              fileCount: stats.fileCount,
              summary,
            },
            next: "done",
            preview: {
              kind: "kv",
              title: "资源目录状态",
              items: [
                { label: "模式", value: modeLabel },
                { label: "文件总数", value: stats.fileCount + " 个 (" + formatMB(stats.totalBytes) + " MB)" },
                { label: "一级目录", value: dirSummary },
                {
                  label: "渠道冲突",
                  value: stats.remainingConflicts.length
                    ? ("⚠ 存在 " + stats.remainingConflicts.length + " 个重名：" + stats.remainingConflicts.join(", "))
                    : (prunedList.length ? ("已排除 " + prunedList.length + " 个") : "无冲突"),
                },
                { label: "最近更新", value: updatedAt },
              ],
            },
          }
        },
      },
      {
        id: "android.gradle-build",
        label: "Gradle 渠道打包",
        glyph: "code",
        style: "agent",
        mode: "action",
        width: 252,
        inputs: [
          execIn,
          sdk.pin("project", "工程信息", "android.ProjectInfo"),
          sdk.pin("flavor", "渠道名", "Text"),
        ],
        outputs: [
          done,
          failed,
          sdk.pin("apk", "APK 产物", "android.ApkArtifact"),
          sdk.pin("apkPath", "APK 路径", "Text"),
          sdk.pin("task", "Gradle 任务", "Text"),
          sdk.pin("durationSec", "耗时 (秒)", "Number"),
          sdk.pin("logTail", "构建日志尾部", "Text"),
          errorPin,
        ],
        defaults: {
          flavor: "ero18",
          buildType: "release",
          cleanFirst: false,
          dryRun: false,
          javaHome: "",
          extraArgs: "--console=plain",
          timeoutMs: 900000,
        },
        summary: { field: "buildType", map: { release: "Release 渠道打包", debug: "Debug 渠道打包" } },
        fields: [
          sdk.field("flavor", "默认渠道（连线优先）", "Text", "text"),
          sdk.field("buildType", "构建类型", "Text", "select", { options: [["release", "Release"], ["debug", "Debug"]] }),
          sdk.field("cleanFirst", "构建前执行 clean", "Boolean", "select", { options: [[false, "否（增量更快）"], [true, "是（先 clean）"]] }),
          sdk.field("dryRun", "预演模式（不触发实际编译，定位已有 APK）", "Boolean", "select", { options: [[false, "关闭（正式执行 Gradle）"], [true, "开启（仅预演命令与产物定位）"]] }),
          sdk.field("javaHome", "覆盖 Gradle JDK 目录（留空使用预检自动匹配的 JDK）", "Text", "text"),
          sdk.field("extraArgs", "附加 Gradle 参数", "Text", "text"),
          sdk.field("timeoutMs", "构建超时 (ms)", "Number", "text"),
        ],
        steps: sdk.describe(["plan", "gradle", "collect"], ["生成 Gradle 任务", "执行 Gradle 编译打包", "定位输出 APK"]),
        async run(ctx) {
          const project = await ctx.input("project")
          if (!project?.projectDir) throw new Error("请先连接「Android 工程预检」节点的工程信息输出")
          const flavor = String((await ctx.input("flavor")) || cfg(ctx, "flavor", "")).trim()
          if (!flavor) throw new Error("缺少目标渠道名（flavor）")
          const buildType = cfg(ctx, "buildType", "release") === "debug" ? "debug" : "release"
          const cleanFirst = cfg(ctx, "cleanFirst", false) === true
          const dryRun = cfg(ctx, "dryRun", false) === true
          const extraArgs = parseArgsList(cfg(ctx, "extraArgs", "--console=plain"))
          const timeoutMs = Number(cfg(ctx, "timeoutMs", 900000)) || 900000
          const javaHome = String(cfg(ctx, "javaHome", "")).trim() || project.javaHome || ""

          const plan = await ctx.step("plan", () => {
            if (!project.gradleWrapper) throw new Error("找不到 Gradle Wrapper，请先确保工程根目录存在 gradlew.bat / gradlew")
            const assembleTask = ":" + project.moduleName + ":assemble" + capitalize(flavor) + capitalize(buildType)
            const hasJavaHomeArg = extraArgs.some((a) => a.startsWith("-Dorg.gradle.java.home="))
            const gradleArgs = [
              ...(cleanFirst ? [":" + project.moduleName + ":clean"] : []),
              assembleTask,
              ...(javaHome && !hasJavaHomeArg ? ["-Dorg.gradle.java.home=" + javaHome] : []),
              ...extraArgs,
            ]
            return { assembleTask, gradleArgs, javaHome, commandPreview: path.basename(project.gradleWrapper) + " " + gradleArgs.join(" ") }
          }, (p) => p.assembleTask)

          const startedAt = Date.now()
          let logTail = ""
          let durationSec = 0

          if (dryRun) {
            await ctx.step("gradle", () => {
              logTail = "[DRY-RUN] " + plan.commandPreview
              ctx.log("预演模式 · 将执行：" + plan.commandPreview, "info")
            }, () => "已预演（未实际编译）")
          } else {
            await ctx.step("gradle", async (report) => {
              ctx.log("开始 Gradle 构建：" + plan.commandPreview)
              let liveErrLines = 0
              const res = await runProcess(project.gradleWrapper, plan.gradleArgs, {
                cwd: project.projectDir,
                timeoutMs,
                signal: ctx.signal,
                useCmdWrapper: isWin,
                javaHome: plan.javaHome,
                onLine: (line, isErr) => {
                  if (line.startsWith("> Task ") || /BUILD (?:SUCCESSFUL|FAILED)/i.test(line)) {
                    report(line.slice(0, 88))
                    ctx.log("[Gradle] " + line, /FAILED/i.test(line) ? "error" : "info")
                    return
                  }
                  if (isErr || /^(?:e:|ERROR:|error:|FAILURE:|Execution failed|\*\s*What went wrong:|Caused by:)/i.test(line)) {
                    if (++liveErrLines <= 120) {
                      report(line.slice(0, 88))
                      ctx.log("[Gradle] " + line, "error")
                    }
                  }
                },
              })
              durationSec = Number(((Date.now() - startedAt) / 1000).toFixed(1))
              const merged = [res.stdout, res.stderr].filter(Boolean).join("\n")
              logTail = merged.split(/\r?\n/).slice(-60).join("\n")
              if (res.exitCode !== 0) {
                const diag = extractGradleFailure(res.stdout, res.stderr)
                let logFile = ""
                try {
                  const safeFlavor = flavor.replace(/[^\w.-]/g, "_")
                  logFile = path.join(os.tmpdir(), "bpstudio-gradle-" + safeFlavor + "-" + Date.now() + ".log")
                  await fsp.writeFile(logFile, [
                    "Command: " + plan.commandPreview,
                    "Cwd: " + project.projectDir,
                    "ExitCode: " + res.exitCode,
                    "Duration: " + durationSec + " s",
                    "",
                    "===== STDERR =====",
                    res.stderr || "(empty)",
                    "",
                    "===== STDOUT =====",
                    res.stdout || "(empty)",
                  ].join("\n"), "utf8")
                } catch {}
                const fullMsg = [
                  "Gradle 构建失败（" + plan.assembleTask + "，退出码 " + res.exitCode + "，耗时 " + durationSec + " s）",
                  diag.summary || diag.tail || "(无输出)",
                  ...(logFile ? ["完整构建日志已保存：" + logFile] : []),
                ].join("\n")
                ctx.log(fullMsg, "error")
                throw new Error(fullMsg)
              }
            }, () => "耗时 " + durationSec + " s")
          }

          const apk = await ctx.step("collect", async () => {
            const searchDirs = [
              project.outputDir,
              path.join(project.moduleDir, "build", "outputs", "apk", flavor, buildType),
              path.join(project.moduleDir, "build", "outputs", "apk"),
            ].filter(Boolean)
            const candidates = []
            for (const dir of searchDirs) {
              candidates.push(...await listApks(dir))
            }
            const flavorLower = flavor.toLowerCase()
            const matching = candidates.filter((item) => item.name.toLowerCase().includes(flavorLower))
            const chosen = dryRun
              ? (matching[0] || candidates[0] || null)
              : (matching.find((item) => item.mtimeMs >= startedAt - 5000) || matching[0] || null)
            if (!chosen) {
              throw new Error(dryRun
                ? "预演模式在输出目录中未找到已有 " + flavor + " APK（目录：" + project.outputDir + "）"
                : "Gradle 返回成功但未在输出目录找到 " + flavor + " 的 APK 文件：" + project.outputDir)
            }
            const flavorMeta = (project.flavors ?? []).find((f) => f.name === flavor)
            return {
              path: chosen.path,
              name: chosen.name,
              flavor,
              buildType,
              applicationId: flavorMeta?.applicationId || "",
              sizeBytes: chosen.sizeBytes,
              sizeMB: formatMB(chosen.sizeBytes),
              modifiedAt: new Date(chosen.mtimeMs).toISOString(),
              durationMs: Math.round(durationSec * 1000),
              dryRun,
            }
          }, (item) => item.name + " (" + item.sizeMB + " MB)")

          ctx.log("渠道 [" + flavor + "] " + (dryRun ? "预演定位产物" : "打包完成") + "：" + apk.name + " (" + apk.sizeMB + " MB)", "good")

          return {
            outputs: {
              apk,
              apkPath: apk.path,
              task: plan.assembleTask,
              durationSec,
              logTail,
            },
            next: "done",
            preview: {
              kind: "kv",
              title: (dryRun ? "[预演] " : "") + "渠道构建 · " + flavor,
              items: [
                { label: "Gradle 任务", value: plan.assembleTask },
                { label: "APK 产物", value: apk.name },
                { label: "文件体积", value: apk.sizeMB + " MB" },
                { label: "构建耗时", value: dryRun ? "预演跳过编译" : (durationSec + " s") },
              ],
            },
          }
        },
      },
      {
        id: "android.verify-apk",
        label: "APK 产物与签名核验",
        glyph: "check",
        style: "data",
        mode: "action",
        width: 252,
        inputs: [
          execIn,
          sdk.pin("project", "工程信息", "android.ProjectInfo"),
          sdk.pin("apk", "APK 产物", "android.ApkArtifact"),
          sdk.pin("apkPath", "APK 路径（可选）", "Text"),
        ],
        outputs: [
          done,
          failed,
          sdk.pin("verifiedApk", "已核验产物", "android.ApkArtifact"),
          sdk.pin("passed", "核验通过", "Boolean"),
          sdk.pin("report", "核验报告", "Text"),
          sdk.pin("summaryRow", "汇总记录", "Record"),
          errorPin,
        ],
        defaults: {
          requireSigned: true,
          timeoutMs: 180000,
        },
        summary: { field: "requireSigned", map: { true: "强制校验 V1/V2 签名", false: "仅检查包体与元信息" } },
        fields: [
          sdk.field("requireSigned", "签名校验策略", "Boolean", "select", {
            options: [[true, "严格要求签名通过（Release 推荐）"], [false, "允许未签名包（Debug 测试）"]],
          }),
          sdk.field("timeoutMs", "工具核验超时 (ms，大包建议 ≥ 180000)", "Number", "text"),
        ],
        steps: sdk.describe(["stat", "badging", "sign"], ["检查文件与体积", "解析包名/版本/ABI", "校验 APK 签名"]),
        async run(ctx) {
          const project = await ctx.input("project")
          const apkIn = await ctx.input("apk")
          const explicitPath = String((await ctx.input("apkPath")) || "").trim()
          const targetPath = apkIn?.path || explicitPath
          if (!targetPath) throw new Error("请连接 APK 产物或传入 APK 路径")
          const requireSigned = cfg(ctx, "requireSigned", true) === true
          const verifyTimeoutMs = Number(cfg(ctx, "timeoutMs", 180000)) || 180000

          const fileMeta = await ctx.step("stat", async () => {
            if (!fs.existsSync(targetPath)) throw new Error("找不到 APK 文件：" + targetPath)
            const st = await fsp.stat(targetPath)
            if (st.size <= 0) throw new Error("APK 文件大小为 0：" + targetPath)
            return {
              path: targetPath,
              name: path.basename(targetPath),
              sizeBytes: st.size,
              sizeMB: formatMB(st.size),
              modifiedAt: new Date(st.mtimeMs).toISOString(),
            }
          }, (m) => m.name + " · " + m.sizeMB + " MB")

          const badging = await ctx.step("badging", async () => {
            if (!project?.aapt2Path) {
              return { applicationId: apkIn?.applicationId || "", versionCode: "", versionName: "", minSdk: "", targetSdk: "", abis: [], toolAvailable: false }
            }
            const res = await runProcess(project.aapt2Path, ["dump", "badging", targetPath], {
              cwd: project.projectDir,
              timeoutMs: Math.min(verifyTimeoutMs, 60000),
              signal: ctx.signal,
            })
            if (res.exitCode !== 0) {
              throw new Error("aapt2 解析 APK 失败：" + (res.stderr || res.stdout).trim().slice(0, 200))
            }
            const out = res.stdout
            const pkgLine = /package:\s+name='([^']+)'\s+versionCode='([^']*)'\s+versionName='([^']*)'/.exec(out)
            const minSdk = /sdkVersion:'([^']+)'/.exec(out)?.[1] || ""
            const targetSdk = /targetSdkVersion:'([^']+)'/.exec(out)?.[1] || ""
            const nativeLine = /native-code:\s*(.+)/.exec(out)?.[1] || ""
            const abis = [...nativeLine.matchAll(/'([^']+)'/g)].map((m) => m[1])
            return {
              applicationId: pkgLine?.[1] || apkIn?.applicationId || "",
              versionCode: pkgLine?.[2] || "",
              versionName: pkgLine?.[3] || "",
              minSdk,
              targetSdk,
              abis,
              toolAvailable: true,
            }
          }, (b) => b.applicationId ? (b.applicationId + " v" + b.versionName) : "未找到 aapt2")

          const sign = await ctx.step("sign", async () => {
            if (!project?.apksignerPath) {
              return { signed: false, v1: false, v2: false, v3: false, sha256: "", toolAvailable: false, raw: "未找到 apksigner" }
            }
            const res = await runProcess(project.apksignerPath, ["verify", "--verbose", "--print-certs", targetPath], {
              cwd: project.projectDir,
              timeoutMs: verifyTimeoutMs,
              signal: ctx.signal,
              useCmdWrapper: isWin,
              javaHome: project.javaHome || "",
            })
            const combined = [res.stdout, res.stderr].filter(Boolean).join("\n")
            const v1 = /Verified using v1 scheme \(JAR signing\):\s*true/i.test(combined)
            const v2 = /Verified using v2 scheme \(APK Signature Scheme v2\):\s*true/i.test(combined)
            const v3 = /Verified using v3 scheme \(APK Signature Scheme v3\):\s*true/i.test(combined)
            const sha256 = /certificate SHA-256 digest:\s*([0-9a-f]+)/i.exec(combined)?.[1] || ""
            const signed = res.exitCode === 0 && (v1 || v2 || v3)
            if (requireSigned && !signed) {
              throw new Error("APK 签名校验未通过：" + combined.trim().slice(0, 240))
            }
            return { signed, v1, v2, v3, sha256, toolAvailable: true, raw: combined }
          }, (s) => !s.toolAvailable ? "跳过（无 apksigner）" : (s.signed ? ("通过 (V1:" + (s.v1 ? "✓" : "✗") + " V2:" + (s.v2 ? "✓" : "✗") + ")") : "未签名"))

          const passed = !requireSigned || !sign.toolAvailable || sign.signed
          const verifiedApk = {
            ...(apkIn ?? { flavor: "unknown", buildType: "release" }),
            ...fileMeta,
            applicationId: badging.applicationId,
            versionName: badging.versionName,
            versionCode: badging.versionCode,
            abis: badging.abis,
            signed: sign.signed,
            v1: sign.v1,
            v2: sign.v2,
            v3: sign.v3,
            sha256: sign.sha256,
          }
          const summaryRow = {
            渠道: verifiedApk.flavor,
            文件名: verifiedApk.name,
            包名: verifiedApk.applicationId,
            版本: verifiedApk.versionName + (verifiedApk.versionCode ? " (" + verifiedApk.versionCode + ")" : ""),
            体积MB: verifiedApk.sizeMB,
            ABI: (verifiedApk.abis ?? []).join("/"),
            签名: sign.toolAvailable ? (sign.signed ? "V1:" + (sign.v1 ? "✓" : "✗") + " V2:" + (sign.v2 ? "✓" : "✗") : "失败") : "未检测",
            SHA256前16位: sign.sha256 ? sign.sha256.slice(0, 16) : "",
          }
          const report = [
            "APK 核验" + (passed ? "通过" : "未通过") + " · " + verifiedApk.name,
            "  包名：" + (verifiedApk.applicationId || "未知") + " | 版本：" + (verifiedApk.versionName || "?") + " (" + (verifiedApk.versionCode || "?") + ")",
            "  体积：" + verifiedApk.sizeMB + " MB | ABI：" + ((verifiedApk.abis ?? []).join(", ") || "未知") + " | SDK：" + (badging.minSdk || "?") + "→" + (badging.targetSdk || "?"),
            "  签名：" + summaryRow.签名 + (sign.sha256 ? " | SHA256: " + sign.sha256.slice(0, 24) + "…" : ""),
            "  路径：" + verifiedApk.path,
          ].join("\n")
          ctx.log(report, passed ? "good" : "warn")

          return {
            outputs: { verifiedApk, passed, report, summaryRow },
            next: "done",
            preview: {
              kind: "kv",
              title: "APK 核验 · " + verifiedApk.flavor,
              items: [
                { label: "包名", value: verifiedApk.applicationId || "未知" },
                { label: "版本号", value: (verifiedApk.versionName || "?") + " (" + (verifiedApk.versionCode || "?") + ")" },
                { label: "体积 / ABI", value: verifiedApk.sizeMB + " MB · " + ((verifiedApk.abis ?? []).join(", ") || "-") },
                { label: "签名校验", value: summaryRow.签名 },
                ...(sign.sha256 ? [{ label: "SHA-256", value: sign.sha256.slice(0, 24) + "…" }] : []),
              ],
            },
          }
        },
      },
      {
        id: "android.adb-install",
        label: "ADB 真机安装",
        glyph: "play",
        style: "flow",
        mode: "action",
        width: 232,
        inputs: [
          execIn,
          sdk.pin("project", "工程信息", "android.ProjectInfo"),
          sdk.pin("apk", "APK 产物", "android.ApkArtifact"),
          sdk.pin("apkPath", "APK 路径（可选）", "Text"),
        ],
        outputs: [
          done,
          failed,
          sdk.pin("installed", "是否已安装", "Boolean"),
          sdk.pin("device", "目标设备", "Text"),
          sdk.pin("output", "ADB 输出", "Text"),
          errorPin,
        ],
        defaults: {
          enabled: false,
          deviceSerial: "",
          replaceExisting: true,
          launchAfterInstall: false,
        },
        summary: { field: "enabled", map: { true: "自动安装到已连接真机", false: "默认跳过（需要时开启）" } },
        fields: [
          sdk.field("enabled", "启用 ADB 安装", "Boolean", "select", { options: [[false, "关闭（仅出包不安装）"], [true, "开启（安装到真机/模拟器）"]] }),
          sdk.field("deviceSerial", "指定设备序列号（留空取首台在线设备）", "Text", "text", { when: ["enabled", true] }),
          sdk.field("replaceExisting", "覆盖安装 (-r)", "Boolean", "select", { when: ["enabled", true], options: [[true, "是 (-r)"], [false, "否"]] }),
          sdk.field("launchAfterInstall", "安装后自动启动应用", "Boolean", "select", { when: ["enabled", true], options: [[false, "否"], [true, "是"]] }),
        ],
        steps: sdk.describe(["devices", "install"], ["检测在线 ADB 设备", "推送并安装 APK"]),
        async run(ctx) {
          if (cfg(ctx, "enabled", false) !== true) {
            await ctx.step("devices", () => ctx.log("已跳过 ADB 真机安装（节点开关未启用）"), () => "已跳过")
            await ctx.step("install", () => {}, () => "未执行")
            return sdk.action({ installed: false, device: "", output: "skipped" })
          }
          const project = await ctx.input("project")
          const apkIn = await ctx.input("apk")
          const apkPath = apkIn?.path || String((await ctx.input("apkPath")) || "").trim()
          if (!apkPath || !fs.existsSync(apkPath)) throw new Error("找不到要安装的 APK：" + (apkPath || "未传入"))
          const adbCmd = project?.adbPath || "adb"

          const device = await ctx.step("devices", async () => {
            const res = await runProcess(adbCmd, ["devices"], { cwd: project?.projectDir || process.cwd(), timeoutMs: 15000, signal: ctx.signal })
            if (res.exitCode !== 0) throw new Error("执行 adb devices 失败：" + (res.stderr || res.stdout).trim())
            const online = res.stdout.split(/\r?\n/)
              .slice(1)
              .map((line) => line.trim().split(/\s+/))
              .filter((parts) => parts.length >= 2 && parts[1] === "device")
              .map((parts) => parts[0])
            if (!online.length) throw new Error("未检测到在线 Android 设备，请连接真机并开启 USB 调试")
            const wanted = String(cfg(ctx, "deviceSerial", "")).trim()
            if (wanted && !online.includes(wanted)) {
              throw new Error("找不到指定设备 " + wanted + "（当前在线：" + online.join(", ") + "）")
            }
            return wanted || online[0]
          }, (serial) => serial)

          const output = await ctx.step("install", async () => {
            const args = ["-s", device, "install", ...(cfg(ctx, "replaceExisting", true) ? ["-r"] : []), apkPath]
            const res = await runProcess(adbCmd, args, { cwd: project?.projectDir || process.cwd(), timeoutMs: 180000, signal: ctx.signal })
            const combined = [res.stdout, res.stderr].filter(Boolean).join("\n").trim()
            if (res.exitCode !== 0 || !/Success/i.test(combined)) {
              throw new Error("ADB 安装失败：" + combined.slice(0, 240))
            }
            if (cfg(ctx, "launchAfterInstall", false) === true && apkIn?.applicationId) {
              await runProcess(adbCmd, ["-s", device, "shell", "monkey", "-p", apkIn.applicationId, "-c", "android.intent.category.LAUNCHER", "1"], {
                cwd: project?.projectDir || process.cwd(),
                timeoutMs: 15000,
                signal: ctx.signal,
              })
            }
            return combined
          }, () => "安装成功")

          ctx.log("已通过 ADB 安装到设备 [" + device + "]：" + path.basename(apkPath), "good")
          return sdk.action({ installed: true, device, output })
        },
      },
    ],
  })
}
