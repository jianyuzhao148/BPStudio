"use strict"
const fs = require("node:fs/promises")
const path = require("node:path")
const { build } = require("esbuild")
const { buildRenderer } = require("./build-renderer.cjs")

async function main() {
  const root = path.resolve(__dirname, "..")
  const out = path.join(root, "web-dist")
  await buildRenderer()
  await fs.mkdir(out, { recursive: true })
  await fs.copyFile(path.join(root, "sdk/ports.js"), path.join(out, "ports.js"))
  await fs.copyFile(path.join(root, "sdk/layout.js"), path.join(out, "layout.js"))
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
    ["connect-src 'none'", "connect-src 'self' http://127.0.0.1:* http://localhost:* https:; worker-src 'self' blob:"],
    ["../sdk/ports.js", "ports.js"],
    ["../sdk/layout.js", "layout.js"],
    ['<script src="studio.js" defer></script>', '<script src="browser-bridge.js" defer></script>\n  <script src="studio.js" defer></script>'],
  ]
  let webHtml = html
  for (const [needle, value] of replacements) {
    if (!webHtml.includes(needle)) {
      throw new Error("build-web: renderer/index.html 中未找到预期模板片段：" + needle)
    }
    webHtml = webHtml.replace(needle, value)
  }
  await fs.writeFile(path.join(out, "index.html"), webHtml)
  await build({
    absWorkingDir: root,
    entryPoints: { "browser-bridge": "web/bridge.js", "browser-worker": "web/worker.js" },
    outdir: out, platform: "browser", target: "es2022", bundle: true, minify: true, legalComments: "eof",
  })
}
main().catch((error) => { console.error(error.message); process.exitCode = 1 })
