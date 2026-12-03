"use strict"
const fs = require("node:fs/promises")
const path = require("node:path")
const readline = require("node:readline")
const { createRegistry } = require("./host/bootstrap.cjs")
const { loadExternalPlugins, verifyExternalPlugin } = require("./host/plugin-loader.cjs")
const { createServices } = require("./host/services.cjs")
const { runBlueprint } = require("./core/engine.cjs")

function createCliPauseHandler() {
  if (!process.stdin.isTTY) return undefined
  return (pauseInfo, signal) => new Promise((resolve, reject) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    const onAbort = () => { rl.close(); reject(signal.reason ?? new Error("运行已停止")) }
    signal.addEventListener("abort", onAbort, { once: true })
    process.stdout.write("\n[中断核查] " + pauseInfo.title + "\n")
    if (pauseInfo.note) process.stdout.write("说明：" + pauseInfo.note + "\n")
    if (pauseInfo.dataPreview) process.stdout.write("数据：" + pauseInfo.dataPreview + "\n")
    const prompt = pauseInfo.hasRejectBranch
      ? "按 Enter 通过并继续，输入 r 驳回，Ctrl+C 停止 > "
      : "按 Enter 继续执行，Ctrl+C 停止 > "
    rl.question(prompt, (answer) => {
      signal.removeEventListener("abort", onAbort)
      rl.close()
      resolve({ action: answer.trim().toLowerCase() === "r" ? "reject" : "resume" })
    })
  })
}

async function main() {
  const args = process.argv.slice(2)
  if (args[0] === "verify-plugin") {
    const asJson = args.includes("--json")
    const targets = args.slice(1).filter((arg) => !arg.startsWith("-"))
    if (!targets.length) throw new Error("用法：npm run cli -- verify-plugin <插件目录> [--json]")
    const results = targets.map((dir) => verifyExternalPlugin(path.resolve(dir)))
    const ok = results.every((res) => res.ok)
    if (asJson) {
      process.stdout.write(JSON.stringify({ ok, results }, null, 2) + "\n")
    } else {
      for (const res of results) {
        const title = res.manifest ? (res.manifest.name + " (" + res.manifest.id + " v" + res.manifest.version + ")") : res.pluginDir
        process.stdout.write((res.ok ? "[PASS] " : "[FAIL] ") + title + "\n")
        for (const warn of res.warnings) process.stdout.write("  [WARN] " + warn + "\n")
        for (const err of res.errors) process.stdout.write("  [ERR]  " + err + "\n")
      }
    }
    if (!ok) process.exitCode = 1
    return
  }
  const useCodexCli = args.includes("--codex-cli") || process.env.CODEX_AUTH_MODE === "codex-cli"
  const useAntigravityCli = args.includes("--antigravity-cli") || process.env.GEMINI_AUTH_MODE === "antigravity-cli"
  const pluginDirs = []
  const positional = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === "--plugin-dir" && args[i + 1]) {
      pluginDirs.push(args[++i])
    } else if (arg.startsWith("--plugin-dir=")) {
      pluginDirs.push(arg.slice("--plugin-dir=".length))
    } else if (!arg.startsWith("-")) {
      positional.push(arg)
    }
  }
  if (process.env.BP_STUDIO_PLUGIN_DIRS) {
    pluginDirs.push(...process.env.BP_STUDIO_PLUGIN_DIRS.split(path.delimiter).filter(Boolean))
  }
  const file = positional[0]
  if (!file) throw new Error("用法：npm run cli -- 蓝图文件.json [--codex-cli] [--antigravity-cli] [--plugin-dir <目录>]")
  const input = JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""))
  const external = pluginDirs.length ? loadExternalPlugins(pluginDirs, { target: "cli" }) : { plugins: [], errors: [] }
  for (const err of external.errors) {
    process.stderr.write("[插件告警] " + (err.pluginId || err.dir) + "：" + err.message + "\n")
  }
  const registry = createRegistry(external.plugins, { isolateExternal: true, pluginErrors: external.errors })
  const abort = new AbortController()
  process.once("SIGINT", () => abort.abort())
  const providerOverrides = {}
  if (useCodexCli) providerOverrides.codex = { authMode: "codex-cli" }
  if (useAntigravityCli) providerOverrides.gemini = { authMode: "antigravity-cli" }
  const settings = Object.keys(providerOverrides).length ? { providers: providerOverrides } : undefined
  await runBlueprint(input, {
    registry,
    services: createServices({ root: path.dirname(path.resolve(file)), demo: input.demo === true, settings }),
    signal: abort.signal,
    waitForResume: createCliPauseHandler(),
    onEvent: (event) => { if (event.type === "log") process.stdout.write(event.message + "\n") },
  })
}
main().catch((error) => { console.error(error.message); process.exitCode = 1 })
