const { build } = require("esbuild")
const path = require("node:path")
const fs = require("node:fs")
const root = path.join(__dirname, "plugins")
for (const name of fs.readdirSync(root)) {
  const dir = path.join(root, name)
  const entries = ["preview", "worker"].filter(k => fs.existsSync(path.join(dir, "web", k + ".js")))
  if (!entries.length) continue
  build({
    absWorkingDir: dir,
    entryPoints: entries.map(k => "web/" + k + ".js"),
    outdir: "web-dist", bundle: true, minify: true, format: "iife", target: "es2022",
    loader: { ".css": "text" }, logLevel: "info",
  }).catch(() => { process.exitCode = 1 })
}
