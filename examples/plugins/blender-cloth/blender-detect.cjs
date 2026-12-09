"use strict"
const fs = require("node:fs")
const path = require("node:path")
const { execFile } = require("node:child_process")

function parseVersionScore(name) {
  const m = String(name ?? "").match(/(\d+)\.(\d+)(?:\.(\d+))?/)
  if (!m) return 0
  return Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3] || 0)
}

function scanBlenderDir(baseDir, namePattern = null) {
  const found = []
  try {
    if (!fs.existsSync(baseDir)) return found
    for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      if (namePattern && !namePattern.test(entry.name)) continue
      const exe = path.join(baseDir, entry.name, "blender.exe")
      if (fs.existsSync(exe)) {
        found.push({ exe, score: parseVersionScore(entry.name) })
      }
    }
  } catch {}
  found.sort((a, b) => b.score - a.score)
  return found.map((item) => item.exe)
}

function resolveBlenderBinary(configuredPath = "") {
  const custom = String(configuredPath ?? "").trim().replace(/^["']|["']$/g, "")
  if (custom) {
    if (fs.existsSync(custom)) return custom
    return custom
  }
  if (process.platform === "win32") {
    const candidates = []
    const roots = [
      "C:\\Program Files\\Blender Foundation",
      "D:\\Program Files\\Blender Foundation",
      "E:\\Program Files\\Blender Foundation",
      "F:\\Program Files\\Blender Foundation",
      "C:\\Program Files (x86)\\Steam\\steamapps\\common\\Blender",
      "D:\\SteamLibrary\\steamapps\\common\\Blender",
      "E:\\SteamLibrary\\steamapps\\common\\Blender",
      "D:\\Blender",
      "E:\\Blender",
      "F:\\Blender",
    ]
    for (const root of roots) {
      const direct = path.join(root, "blender.exe")
      if (fs.existsSync(direct)) {
        candidates.push({ exe: direct, score: parseVersionScore(root) })
      }
      for (const hit of scanBlenderDir(root)) {
        candidates.push({ exe: hit, score: parseVersionScore(path.basename(path.dirname(hit))) })
      }
    }
    for (const drive of ["C:\\", "D:\\", "E:\\", "F:\\"]) {
      for (const hit of scanBlenderDir(drive, /^blender\b/i)) {
        candidates.push({ exe: hit, score: parseVersionScore(path.basename(path.dirname(hit))) })
      }
    }
    if (candidates.length) {
      candidates.sort((a, b) => b.score - a.score)
      return candidates[0].exe
    }
    return "blender"
  }
  if (process.platform === "darwin") {
    const macApp = "/Applications/Blender.app/Contents/MacOS/Blender"
    if (fs.existsSync(macApp)) return macApp
    return "blender"
  }
  return "blender"
}

function runVersionCheck(binary, signal) {
  return new Promise((resolve) => {
    execFile(binary, ["--version"], { timeout: 8000, windowsHide: true, signal }, (err, stdout, stderr) => {
      if (err) {
        resolve({ ok: false, error: err.message || String(err), output: String(stderr || stdout || "").trim() })
        return
      }
      const text = String(stdout || stderr || "").trim()
      const firstLine = text.split(/\r?\n/)[0] || text
      resolve({ ok: true, version: firstLine, binary })
    })
  })
}

async function probeBlender(config = {}, { signal } = {}) {
  const binary = resolveBlenderBinary(config?.blenderPath)
  const res = await runVersionCheck(binary, signal)
  if (res.ok) {
    return {
      ok: true,
      message: "已检测到 " + res.version + "（" + res.binary + "）",
    }
  }
  return {
    ok: false,
    message: "未检测到本机 Blender（尝试路径：" + binary + "）。请安装 Blender 3.6 / 4.x / 5.x（https://www.blender.org/download/）后在「扩展设置 → Blender 路径」中指定 blender.exe。",
  }
}

module.exports = {
  resolveBlenderBinary,
  probeBlender,
}
