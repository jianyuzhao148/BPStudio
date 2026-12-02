"use strict"
const fs = require("node:fs/promises")
const path = require("node:path")
const { createRegistry } = require("./host/bootstrap.cjs")
const { createServices } = require("./host/services.cjs")
const { runBlueprint } = require("./core/engine.cjs")

async function main() {
  const file = process.argv[2]
  if (!file) throw new Error("用法：npm run cli -- 蓝图文件.json")
  const input = JSON.parse(await fs.readFile(file, "utf8"))
  const abort = new AbortController()
  process.once("SIGINT", () => abort.abort())
  await runBlueprint(input, {
    registry: createRegistry(),
    services: createServices({ root: path.dirname(path.resolve(file)), demo: input.demo === true }),
    signal: abort.signal,
    onEvent: (event) => { if (event.type === "log") process.stdout.write(event.message + "\n") },
  })
}
main().catch((error) => { console.error(error.message); process.exitCode = 1 })
