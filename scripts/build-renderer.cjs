"use strict"
const path = require("node:path")
const { readFile, writeFile } = require("node:fs/promises")
const { build } = require("esbuild")

async function buildRenderer() {
  const root = path.resolve(__dirname, "..")
  const spineDist = path.dirname(require.resolve("@esotericsoftware/spine-webgl"))
  const [runtime, license] = await Promise.all([
    readFile(path.join(spineDist, "iife", "spine-webgl.js"), "utf8"),
    readFile(path.join(spineDist, "..", "LICENSE"), "utf8"),
  ])
  await writeFile(path.join(root, "renderer/spine-4.1.js"), "/*!\n" + license + "\n*/\n" + runtime)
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
