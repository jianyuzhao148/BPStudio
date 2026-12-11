"use strict"
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { spawnSync } = require("node:child_process")

const root = path.resolve(__dirname, "..")
const isWin = process.platform === "win32"
const binName = isWin ? "bp.exe" : "bp"

function parseArgs(argv) {
  const opts = {
    dir: "",
    debug: false,
    noBuild: false,
    printMcp: true,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--dir" && argv[i + 1]) {
      opts.dir = path.resolve(argv[++i])
    } else if (a === "--debug") {
      opts.debug = true
    } else if (a === "--no-build") {
      opts.noBuild = true
    } else if (a === "--quiet-mcp") {
      opts.printMcp = false
    }
  }
  return opts
}

function defaultInstallDir() {
  if (isWin) {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")
    return path.join(localAppData, "BP Studio", "bin")
  }
  return path.join(os.homedir(), ".local", "bin")
}

function findCargoEnv() {
  const env = { ...process.env }
  const candidates = [
    env.CARGO_HOME && path.join(env.CARGO_HOME, "bin", isWin ? "cargo.exe" : "cargo"),
    path.join(os.homedir(), ".cargo", "bin", isWin ? "cargo.exe" : "cargo"),
    isWin ? "E:\\Rust\\.cargo\\bin\\cargo.exe" : null,
  ].filter(Boolean)

  for (const cand of candidates) {
    if (fs.existsSync(cand)) {
      const binDir = path.dirname(cand)
      const cargoHome = path.dirname(binDir)
      const rustupHome = path.join(path.dirname(cargoHome), ".rustup")
      env.CARGO_HOME = env.CARGO_HOME || cargoHome
      if (!env.RUSTUP_HOME && fs.existsSync(rustupHome)) env.RUSTUP_HOME = rustupHome
      env.PATH = `${binDir}${path.delimiter}${env.PATH || ""}`
      return { cargo: cand, env }
    }
  }
  return { cargo: "cargo", env }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const profile = opts.debug ? "debug" : "release"
  const builtPath = path.join(root, "target", profile, binName)

  if (!opts.noBuild) {
    const { cargo, env } = findCargoEnv()
    const cargoArgs = ["build", "-p", "bp-cli"]
    if (!opts.debug) cargoArgs.push("--release")
    console.log(`[install-cli] 正在编译纯 Rust CLI (${profile})...`)
    const res = spawnSync(cargo, cargoArgs, { cwd: root, env, stdio: "inherit" })
    if (res.status !== 0) {
      console.error("[install-cli] cargo build 失败，请确认已安装 Rust 工具链。")
      process.exit(res.status || 1)
    }
  }

  if (!fs.existsSync(builtPath)) {
    console.error(`[install-cli] 未找到编译产物：${builtPath}`)
    process.exit(1)
  }

  const installDir = opts.dir || defaultInstallDir()
  fs.mkdirSync(installDir, { recursive: true })
  const targetPath = path.join(installDir, binName)
  fs.copyFileSync(builtPath, targetPath)
  if (!isWin) {
    fs.chmodSync(targetPath, 0o755)
  }

  const sizeMb = (fs.statSync(targetPath).size / (1024 * 1024)).toFixed(2)
  console.log(`[OK] 已安装纯 Rust CLI：${targetPath} (${sizeMb} MB)`)

  const inPath = (process.env.PATH || "")
    .split(path.delimiter)
    .some((p) => path.resolve(p || ".") === path.resolve(installDir))
  if (!inPath) {
    if (isWin) {
      console.log(`\n提示：请将以下目录加入系统/用户 PATH 以便在任意仓库直接执行 \`bp\`：`)
      console.log(`  ${installDir}`)
      console.log(`PowerShell 一键写入用户 PATH：`)
      console.log(
        `  [Environment]::SetEnvironmentVariable("Path", [Environment]::GetEnvironmentVariable("Path","User") + ";${installDir}", "User")`
      )
    } else {
      console.log(`\n提示：请确保 ${installDir} 已加入 PATH：`)
      console.log(`  export PATH="${installDir}:$PATH"`)
    }
  }

  if (opts.printMcp) {
    const mcpSnippet = {
      mcpServers: {
        "bp-studio": {
          command: targetPath,
          args: ["mcp"],
        },
      },
    }
    console.log("\n外部 AI 客户端（Antigravity / Claude Code / Codex / Cursor）MCP 配置示例：")
    console.log(JSON.stringify(mcpSnippet, null, 2))
  }
}

main()
