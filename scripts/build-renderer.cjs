"use strict"
const fs = require("node:fs/promises")
const path = require("node:path")
const { build } = require("esbuild")

const MOCAP_WASM_FILES = ["vision_wasm_internal.js", "vision_wasm_internal.wasm"]

async function syncMocapWasmAssets(root) {
  const srcDir = path.join(root, "node_modules/@mediapipe/tasks-vision/wasm")
  const dstDir = path.join(root, "renderer/mocap")
  try {
    await fs.access(srcDir)
  } catch {
    return
  }
  await fs.mkdir(dstDir, { recursive: true })
  for (const filename of MOCAP_WASM_FILES) {
    const src = path.join(srcDir, filename)
    const dst = path.join(dstDir, filename)
    const srcStat = await fs.stat(src)
    let needsCopy = true
    try {
      const dstStat = await fs.stat(dst)
      if (dstStat.size === srcStat.size && dstStat.mtimeMs >= srcStat.mtimeMs) needsCopy = false
    } catch {}
    if (needsCopy) await fs.copyFile(src, dst)
  }
}

async function buildRenderer() {
  const root = path.resolve(__dirname, "..")
  await syncMocapWasmAssets(root)
  await build({
    absWorkingDir: root,
    entryPoints: ["renderer/src/main.js"],
    outfile: path.join(root, "renderer/studio.js"),
    platform: "browser",
    format: "iife",
    target: "es2022",
    bundle: true,
    minify: false,
    legalComments: "eof",
  })
}

if (require.main === module) {
  buildRenderer().catch((error) => { console.error(error.message); process.exitCode = 1 })
}

module.exports = { buildRenderer }
