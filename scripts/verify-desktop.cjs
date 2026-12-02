"use strict"
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")

const root = path.resolve(__dirname, "..")
const preload = fs.readFileSync(path.join(root, "desktop/preload.cjs"), "utf8")
const webBridge = fs.readFileSync(path.join(root, "web/bridge.js"), "utf8")

function extractBridgeKeys(source, anchor) {
  const start = source.indexOf(anchor)
  assert.ok(start >= 0, "找不到协议块：" + anchor)
  const block = source.slice(start)
  const keys = new Set()
  for (const match of block.matchAll(/^\s{2}(?:async\s+)?([a-zA-Z0-9_]+)\s*(?::|\(|,)/gm)) {
    keys.add(match[1])
  }
  return keys
}

const desktopKeys = extractBridgeKeys(preload, 'exposeInMainWorld("blueprint"')
const webKeys = extractBridgeKeys(webBridge, "window.blueprint = {")

const missingInWeb = [...desktopKeys].filter((k) => !webKeys.has(k))
const missingInDesktop = [...webKeys].filter((k) => !desktopKeys.has(k))
assert.deepEqual(missingInWeb, [], "Web bridge 缺少桌面协议方法：" + missingInWeb.join(", "))
assert.deepEqual(missingInDesktop, [], "Desktop preload 缺少 Web 协议方法：" + missingInDesktop.join(", "))

for (const requiredFile of [
  "desktop/main.cjs",
  "desktop/preload.cjs",
  "desktop/worker.cjs",
  "desktop/documents.cjs",
  "desktop/settings.cjs",
  "desktop/drafts.cjs",
  "desktop/runs.cjs",
  "renderer/index.html",
  "renderer/bp-studio.png",
  "renderer/bp-studio.ico",
  "renderer/bp-studio.icns",
  "renderer/studio.js",
  "renderer/spine-4.1.js",
  "sdk/ports.js",
  "sdk/layout.js",
]) {
  assert.ok(fs.existsSync(path.join(root, requiredFile)), "缺少桌面交付必需文件：" + requiredFile)
}

console.log("桌面与 Web 协议一致性校验通过（共 " + desktopKeys.size + " 项共享桥接方法），桌面交付文件完整。")
