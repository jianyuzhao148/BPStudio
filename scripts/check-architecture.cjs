"use strict"

const assert = require("node:assert/strict")
const path = require("node:path")
const { execFileSync } = require("node:child_process")
const root = path.resolve(__dirname, "..")

function run(command, args, capture = false, env = {}) {
  console.log("\n>", command, ...args)
  return execFileSync(command, args, {
    cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"],
    env: { ...process.env, ...env },
  })
}

const verticalLibrary = /^(?:three(?:[@/]|$)|@mediapipe\/|@esotericsoftware\/spine-)/

function checkDependencies(metadata, manifest) {
  const core = metadata.packages.find(pkg => pkg.name === "bp-core")
  assert(core, "找不到 bp-core")
  // Cargo reports the original package name even for aliases and target-specific dependencies.
  const gui = /^(?:tauri|wry|tao|webview2|egui|eframe|gpui|qt|bp-studio|bp-cli)(?:-|$)/
  for (const dep of core.dependencies) {
    assert(!gui.test(dep.name), "bp-core 禁止依赖 " + dep.name)
  }
  for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    for (const [name, spec] of Object.entries(manifest[section] ?? {})) {
      for (const id of [name, spec.replace(/^npm:/, "")]) {
        assert(!verticalLibrary.test(id),
          "请将行业依赖移至插件目录 " + name)
      }
    }
  }
}

function checkHostInputs(inputs) {
  for (const input of inputs) {
    const file = path.relative(root, path.resolve(root, input)).split(path.sep).join("/")
    const packages = file.split("node_modules/").slice(1)
    const hostPath = /^(?:renderer\/|tauri\/|node_modules\/)/.test(file)
    assert(hostPath && !packages.some(pkg => verticalLibrary.test(pkg)),
      "宿主前端引用了边界外的模块 " + file)
  }
}

async function main() {
  run(process.execPath, ["--test", "scripts/check-architecture.test.cjs"])
  const metadata = JSON.parse(run("cargo", ["metadata", "--locked", "--format-version", "1", "--no-deps"], true))
  checkDependencies(metadata, require("../package.json"))
  run(process.execPath, [path.join(root, "node_modules/typescript/bin/tsc"), "--noEmit"])
  const { buildTauriFrontend } = require("./build-tauri.cjs")
  checkHostInputs(await buildTauriFrontend())
  run("cargo", ["test", "--locked", "--workspace"])
  const output = run("cargo", ["build", "--locked", "--workspace", "--message-format=json"], true)
  let warnings = 0
  for (const line of output.trim().split("\n")) {
    const item = JSON.parse(line)
    if (item.reason === "compiler-message") {
      console.error(item.message.rendered)
      if (item.message.level === "warning") warnings++
    }
  }
  assert.equal(warnings, 0, "工作区构建产生告警")
  const bp = path.join(metadata.target_directory, "debug", process.platform === "win32" ? "bp.exe" : "bp")
  run(process.execPath, ["scripts/verify-ui-bridge.cjs"], false, { BP_VERIFY_BINARY: bp })
  console.log("\n[PASS] 架构检查通过")
}

module.exports = { checkDependencies, checkHostInputs }
if (require.main === module) {
  main().catch(error => {
    if (error.stdout) console.error(error.stdout)
    console.error(error.message)
    process.exitCode = 1
  })
}
