"use strict"
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")

const root = path.resolve(__dirname, "..")
const preload = fs.readFileSync(path.join(root, "desktop/preload.cjs"), "utf8")
const webBridge = fs.readFileSync(path.join(root, "web/bridge.js"), "utf8")

function extractBridgeKeys(source, startPattern) {
  const lines = source.split(/\r?\n/)
  const startIdx = lines.findIndex((line) => startPattern.test(line))
  assert.ok(startIdx >= 0, "找不到协议块：" + String(startPattern))
  const keys = new Set()
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i]
    if (/^\}(?:\)|\s*;|\s*$)/.test(line)) break
    const match = line.match(/^  (?:async\s+)?([A-Za-z_$][\w$]*)\s*(?::|\(|,|\r?$)/)
    if (match) keys.add(match[1])
  }
  return keys
}

const desktopKeys = extractBridgeKeys(preload, /contextBridge\.exposeInMainWorld\(\s*["']blueprint["']\s*,\s*\{/)
const webKeys = extractBridgeKeys(webBridge, /^window\.blueprint\s*=\s*\{/)

const missingInWeb = [...desktopKeys].filter((k) => !webKeys.has(k))
const missingInDesktop = [...webKeys].filter((k) => !desktopKeys.has(k))
assert.deepEqual(missingInWeb, [], "Web bridge 缺少桌面协议方法：" + missingInWeb.join(", "))
assert.deepEqual(missingInDesktop, [], "Desktop preload 缺少 Web 协议方法：" + missingInDesktop.join(", "))

for (const requiredFile of [
  "desktop/main.cjs",
  "desktop/preload.cjs",
  "desktop/plugin-host.cjs",
  "desktop/plugin-worker.cjs",
  "desktop/worker.cjs",
  "desktop/documents.cjs",
  "desktop/file-watcher.cjs",
  "desktop/settings.cjs",
  "desktop/drafts.cjs",
  "desktop/runs.cjs",
  "desktop/run-cache.cjs",
  "desktop/profile.cjs",
  "desktop/live-sync.cjs",
  "desktop/import-files.cjs",
  "desktop/media-preview.cjs",
  "desktop/stop-runs.cjs",
  "renderer/index.html",
  "renderer/bp-studio.png",
  "renderer/bp-studio.ico",
  "renderer/bp-studio.icns",
  "renderer/studio.js",
  "renderer/mocap/vision_wasm_internal.js",
  "renderer/mocap/vision_wasm_internal.wasm",
  "renderer/mocap/pose_landmarker_full.task",
  "sdk/ports.js",
  "sdk/layout.js",
]) {
  assert.ok(fs.existsSync(path.join(root, requiredFile)), "缺少桌面交付必需文件：" + requiredFile)
}

console.log("桌面与 Web 协议一致性校验通过（共 " + desktopKeys.size + " 项共享桥接方法），桌面交付文件完整。")
