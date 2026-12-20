"use strict"
const path = require("node:path")
const { build } = require("esbuild")

async function buildRenderer() {
  const root = path.resolve(__dirname, "..")
  const result = await build({
    metafile: true,
    absWorkingDir: root,
    entryPoints: ["renderer/src/main.ts"],
    outfile: path.join(root, "renderer/studio.js"),
    platform: "browser",
    format: "iife",
    target: "es2022",
    bundle: true,
    minify: false,
    legalComments: "eof",
  })
  return Object.keys(result.metafile.inputs)
}

if (require.main === module) {
  buildRenderer().catch((error) => { console.error(error.message); process.exitCode = 1 })
}

module.exports = { buildRenderer }
