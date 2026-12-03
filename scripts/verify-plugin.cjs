"use strict"
const path = require("node:path")
const { verifyExternalPlugin } = require("../host/plugin-loader.cjs")

function main() {
  const args = process.argv.slice(2)
  const asJson = args.includes("--json")
  const targets = args.filter((arg) => !arg.startsWith("-"))
  if (!targets.length) {
    console.error("用法：npm run plugin:verify -- <插件目录> [...] [--json]")
    process.exitCode = 1
    return
  }
  const results = targets.map((dir) => verifyExternalPlugin(path.resolve(dir)))
  const allOk = results.every((res) => res.ok)
  if (asJson) {
    process.stdout.write(JSON.stringify({ ok: allOk, results }, null, 2) + "\n")
  } else {
    for (const res of results) {
      const title = res.manifest ? (res.manifest.name + " (" + res.manifest.id + " v" + res.manifest.version + ")") : res.pluginDir
      process.stdout.write((res.ok ? "[PASS] " : "[FAIL] ") + title + "\n")
      if (res.nodeIds.length) process.stdout.write("  节点：" + res.nodeIds.join(", ") + "\n")
      if (res.typeIds.length) process.stdout.write("  类型：" + res.typeIds.join(", ") + "\n")
      for (const warn of res.warnings) process.stdout.write("  [WARN] " + warn + "\n")
      for (const err of res.errors) process.stdout.write("  [ERR]  " + err + "\n")
    }
  }
  if (!allOk) process.exitCode = 1
}

main()
