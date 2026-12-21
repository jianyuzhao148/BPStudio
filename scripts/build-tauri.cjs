"use strict"
const fs = require("node:fs/promises")
const path = require("node:path")
const { build, transform } = require("esbuild")
const { buildRenderer } = require("./build-renderer.cjs")

async function buildTauriFrontend() {
  const root = path.resolve(__dirname, "..")
  const out = path.join(root, "tauri-dist")
  const rendererInputs = await buildRenderer()
  await fs.mkdir(out, { recursive: true })
  await Promise.all(["ports.js", "layout.js", "plugin-sandbox.js"].map((filename) => fs.rm(path.join(out, filename), { force: true })))
  for (const filename of ["studio.js", "studio.css", "bp-studio.png"]) {
    await fs.copyFile(path.join(root, "renderer", filename), path.join(out, filename))
  }
  const html = await fs.readFile(path.join(root, "renderer/index.html"), "utf8")
  const replacements = [
    [
      "connect-src 'none'; img-src 'self' data: blob:;",
      "connect-src 'self' ipc: http://ipc.localhost bpmedia: http://bpmedia.localhost; img-src 'self' data: blob: bpmedia: http://bpmedia.localhost; worker-src 'self' blob:;",
    ],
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

  const loaderTs = await fs.readFile(path.join(root, "renderer/src/plugin-sandbox.ts"), "utf8")
  // The sandbox uses a classic inline script. Strip module syntax before hashing it.
  const loader = (await transform(loaderTs, { loader: "ts", target: "es2022", format: "iife" })).code
  const hash = require("node:crypto").createHash("sha256").update(loader).digest("base64")
  const sandbox = await fs.readFile(path.join(root, "renderer/plugin-sandbox.html"), "utf8")
  await fs.writeFile(path.join(out, "plugin-sandbox.html"), sandbox.replace("LOADER_HASH", () => hash).replace("LOADER_SCRIPT", () => loader))
  await fs.copyFile(path.join(root, "tauri/frame-worker.html"), path.join(out, "frame-worker.html"))
  const result = await build({
    metafile: true,
    absWorkingDir: root,
    entryPoints: {
      "tauri-bridge": "tauri/bridge.js",
      "frame-bridge": "tauri/frame-bridge.js",
      "frame-worker": "renderer/src/frame-worker.ts",
    },
    outdir: out,
    platform: "browser",
    format: "iife",
    target: "es2022",
    bundle: true,
    minify: false,
    legalComments: "eof",
  })
  return rendererInputs.concat(Object.keys(result.metafile.inputs))
}

if (require.main === module) {
  buildTauriFrontend().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}

module.exports = { buildTauriFrontend }
