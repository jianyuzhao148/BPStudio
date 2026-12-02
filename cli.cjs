"use strict"
const fs = require("node:fs/promises")
const path = require("node:path")
const readline = require("node:readline")
const { createRegistry } = require("./host/bootstrap.cjs")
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
  const useCodexCli = args.includes("--codex-cli") || process.env.CODEX_AUTH_MODE === "codex-cli"
  const file = args.find((arg) => !arg.startsWith("-"))
  if (!file) throw new Error("用法：npm run cli -- 蓝图文件.json [--codex-cli]")
  const input = JSON.parse(await fs.readFile(file, "utf8"))
  const abort = new AbortController()
  process.once("SIGINT", () => abort.abort())
  const settings = useCodexCli ? { providers: { codex: { authMode: "codex-cli" } } } : undefined
  await runBlueprint(input, {
    registry: createRegistry(),
    services: createServices({ root: path.dirname(path.resolve(file)), demo: input.demo === true, settings }),
    signal: abort.signal,
    waitForResume: createCliPauseHandler(),
    onEvent: (event) => { if (event.type === "log") process.stdout.write(event.message + "\n") },
  })
}
main().catch((error) => { console.error(error.message); process.exitCode = 1 })
