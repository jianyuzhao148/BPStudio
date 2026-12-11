"use strict"
const fs = require("node:fs/promises")
const path = require("node:path")
const { build } = require("esbuild")
const { buildRenderer } = require("./build-renderer.cjs")

async function buildTauriFrontend() {
  const root = path.resolve(__dirname, "..")
  const out = path.join(root, "tauri-dist")
  await buildRenderer()
  await fs.mkdir(out, { recursive: true })
  await fs.copyFile(path.join(root, "renderer/lib/ports.js"), path.join(out, "ports.js"))
  await fs.copyFile(path.join(root, "renderer/lib/layout.js"), path.join(out, "layout.js"))
  for (const filename of ["studio.js", "studio.css", "bp-studio.png"]) {
    await fs.copyFile(path.join(root, "renderer", filename), path.join(out, filename))
  }
  const mocapSrc = path.join(root, "renderer/mocap")
  const mocapOut = path.join(out, "mocap")
  await fs.mkdir(mocapOut, { recursive: true })
  for (const filename of ["vision_wasm_internal.js", "vision_wasm_internal.wasm", "pose_landmarker_full.task"]) {
    const src = path.join(mocapSrc, filename)
    try {
      await fs.copyFile(src, path.join(mocapOut, filename))
    } catch {}
  }

  const html = await fs.readFile(path.join(root, "renderer/index.html"), "utf8")
  const replacements = [
    [
      "connect-src 'none'; img-src 'self' data: blob:;",
      "connect-src 'self' ipc: http://ipc.localhost bpmedia: http://bpmedia.localhost; img-src 'self' data: blob: bpmedia: http://bpmedia.localhost; worker-src 'self' blob:;",
    ],
    ["lib/ports.js", "ports.js"],
    ["lib/layout.js", "layout.js"],
    [
      '<script src="studio.js" defer></script>',
      '<script src="tauri-bridge.js" defer></script>\n  <script src="studio.js" defer></script>',
    ],
  ]
  let tauriHtml = html
  for (const [needle, value] of replacements) {
    if (!tauriHtml.includes(needle)) {
      throw new Error("build-tauri: renderer/index.html 中未找到预期模板片段：" + needle)
    }
    tauriHtml = tauriHtml.replace(needle, value)
  }
  await fs.writeFile(path.join(out, "index.html"), tauriHtml, "utf8")

  await build({
    absWorkingDir: root,
    entryPoints: { "tauri-bridge": "tauri/bridge.js" },
    outdir: out,
    platform: "browser",
    format: "iife",
    target: "es2022",
    bundle: true,
    minify: false,
    legalComments: "eof",
  })
}

if (require.main === module) {
  buildTauriFrontend().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}

module.exports = { buildTauriFrontend }
