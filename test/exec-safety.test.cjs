"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")
const {
  classifyExecRisk,
  classifyScriptRisk,
  isAllowedPythonBin,
  isInsideDir,
  isSensitiveEnvKey,
  filterChildEnv,
} = require("../sdk/exec-safety.cjs")
const { runGitProcess } = require("../host/engineering-ops.cjs")
const { createStdioMcpClient } = require("../host/mcp-stdio.cjs")
const { runBlueprint } = require("../core/engine.cjs")
const { diagnoseDocument } = require("../core/diagnostics.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { createServices } = require("../host/services.cjs")
const { createSettingsStore } = require("../desktop/settings.cjs")

const node = (id, typeId, config = {}) => ({ id, typeId, version: 1, x: 0, y: 0, config, custom: [] })
const edge = (from, fromPin, to, toPin) => ({ from: { nodeId: from, pinId: fromPin }, to: { nodeId: to, pinId: toPin } })

test("classifyExecRisk and filterChildEnv classify high-risk commands and strip secret env vars accurately", () => {
  assert.equal(classifyExecRisk("node", "build.js").risky, false)
  assert.equal(classifyExecRisk("git", "status --short").risky, false)
  assert.equal(classifyExecRisk("python", "scripts/check.py").risky, false)

  assert.equal(classifyExecRisk("rm", "-rf dist").risky, true)
  assert.equal(classifyExecRisk("C:\\Windows\\System32\\cmd.exe", "/c echo hi").risky, true)
  assert.equal(classifyExecRisk("powershell", "-Command Get-Date").risky, true)
  assert.equal(classifyExecRisk("git", "reset --hard HEAD~1").risky, true)
  assert.equal(classifyExecRisk("git", "push origin main --force").risky, true)
  assert.equal(classifyExecRisk("git", "clean -fd").risky, true)
  assert.equal(classifyExecRisk("npm", "publish").risky, true)

  assert.equal(isSensitiveEnvKey("OPENAI_API_KEY"), true)
  assert.equal(isSensitiveEnvKey("DEEPSEEK_API_KEY"), true)
  assert.equal(isSensitiveEnvKey("GITHUB_TOKEN"), true)
  assert.equal(isSensitiveEnvKey("DB_PASSWORD"), true)
  assert.equal(isSensitiveEnvKey("AWS_SECRET_ACCESS_KEY"), true)
  assert.equal(isSensitiveEnvKey("PATH"), false)
  assert.equal(isSensitiveEnvKey("JAVA_HOME"), false)
  assert.equal(isSensitiveEnvKey("ANDROID_HOME"), false)

  const filtered = filterChildEnv(
    { PATH: "/usr/bin", OPENAI_API_KEY: "sk-secret", MY_CUSTOM_TOKEN: "tok-123", NODE_ENV: "test" },
    ["MY_CUSTOM_TOKEN"],
    { PYTHONUTF8: "1" }
  )
  assert.equal(filtered.env.PATH, "/usr/bin")
  assert.equal(filtered.env.NODE_ENV, "test")
  assert.equal(filtered.env.MY_CUSTOM_TOKEN, "tok-123")
  assert.equal(filtered.env.OPENAI_API_KEY, undefined)
  assert.equal(filtered.env.PYTHONUTF8, "1")
  assert.deepEqual(filtered.strippedKeys, ["OPENAI_API_KEY"])
})

test("system.exec enforces cwd boundary, strips secrets by default, and respects security whitelist settings", async () => {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-exec-work-"))
  const extraDir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-exec-extra-"))
  const prevSecret = process.env.OPENAI_API_KEY
  const prevAllowedSecret = process.env.BP_TEST_DEPLOY_TOKEN
  process.env.OPENAI_API_KEY = "sk-must-not-leak"
  process.env.BP_TEST_DEPLOY_TOKEN = "tok-allow-me"

  try {
    const strictServices = createServices({ root: workDir })

    // 1. Rejects cwd outside workspace
    await assert.rejects(
      () => strictServices.exec({ command: process.execPath, args: "-e 0", cwd: extraDir }),
      /超出允许范围/
    )

    // 2. Strips sensitive env vars in child process
    const envCheck = await strictServices.exec({
      command: process.execPath,
      args: '-e "console.log(JSON.stringify({ openai: process.env.OPENAI_API_KEY || null, deploy: process.env.BP_TEST_DEPLOY_TOKEN || null }))"',
    })
    assert.deepEqual(JSON.parse(envCheck.stdout.trim()), { openai: null, deploy: null })

    // 3. Allows whitelisted extra directory & explicitly whitelisted env var
    const allowedServices = createServices({
      root: workDir,
      settings: {
        security: {
          allowedExecDirs: [extraDir],
          allowedExecEnvVars: ["BP_TEST_DEPLOY_TOKEN"],
        },
      },
    })
    const allowedRes = await allowedServices.exec({
      command: process.execPath,
      args: '-e "console.log(JSON.stringify({ cwd: process.cwd(), openai: process.env.OPENAI_API_KEY || null, deploy: process.env.BP_TEST_DEPLOY_TOKEN || null }))"',
      cwd: extraDir,
    })
    const parsed = JSON.parse(allowedRes.stdout.trim())
    assert.equal(await fs.realpath(parsed.cwd), await fs.realpath(extraDir))
    assert.equal(parsed.openai, null)
    assert.equal(parsed.deploy, "tok-allow-me")
  } finally {
    if (prevSecret === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = prevSecret
    if (prevAllowedSecret === undefined) delete process.env.BP_TEST_DEPLOY_TOKEN
    else process.env.BP_TEST_DEPLOY_TOKEN = prevAllowedSecret
    await fs.rm(workDir, { recursive: true, force: true })
    await fs.rm(extraDir, { recursive: true, force: true })
  }
})

test("system.exec pauses for human confirmation on high-risk commands or confirmBeforeRun and emits static diagnostics", async () => {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-exec-gate-"))
  try {
    const registry = createRegistry()
    const services = createServices({ root: workDir })

    // Static diagnose warns about high-risk command
    const issues = diagnoseDocument({
      formatVersion: 1,
      name: "risk-diag",
      variables: [],
      nodes: [
        node("start", "flow.start"),
        node("danger", "system.exec", { command: "git", args: "reset --hard HEAD" }),
      ],
      edges: [edge("start", "done", "danger", "in")],
    }, registry)
    assert.ok(issues.some((w) => w.nodeId === "danger" && w.severity === "warn" && w.code === "exec-high-risk"))

    // High-risk command pauses and rejection routes to failed branch without executing
    let pauseSeen = null
    const failLogs = []
    await runBlueprint({
      formatVersion: 1,
      name: "risk-reject",
      variables: [],
      nodes: [
        node("start", "flow.start"),
        node("danger", "system.exec", { command: "rm", args: "-rf ." }),
        node("onFail", "debug.log", { label: "rejected" }),
      ],
      edges: [
        edge("start", "done", "danger", "in"),
        edge("danger", "failed", "onFail", "in"),
        edge("danger", "error", "onFail", "value"),
      ],
    }, {
      registry,
      services,
      waitForResume(info) {
        pauseSeen = info
        return { action: "reject", comment: "太危险了" }
      },
      onEvent: (e) => { if (e.type === "log") failLogs.push(e.message) },
    })
    assert.ok(pauseSeen, "high-risk exec must pause for human approval")
    assert.match(pauseSeen.title, /安全确认/)
    assert.ok(failLogs.some((m) => m.includes("rejected") && m.includes("太危险了")))

    // Safe command with confirmBeforeRun: true pauses and runs once approved
    let safePauseSeen = false
    const okLogs = []
    await runBlueprint({
      formatVersion: 1,
      name: "safe-confirm-approve",
      variables: [],
      nodes: [
        node("start", "flow.start"),
        node("cmd", "system.exec", {
          command: process.execPath,
          args: '-e "console.log(\'approved-run\')"',
          confirmBeforeRun: true,
        }),
        node("log", "debug.log", { label: "out" }),
      ],
      edges: [
        edge("start", "done", "cmd", "in"),
        edge("cmd", "done", "log", "in"),
        edge("cmd", "stdout", "log", "value"),
      ],
    }, {
      registry,
      services,
      waitForResume(info) {
        safePauseSeen = true
        assert.match(info.title, /执行确认/)
        return { action: "resume" }
      },
      onEvent: (e) => { if (e.type === "log") okLogs.push(e.message) },
    })
    assert.equal(safePauseSeen, true)
    assert.ok(okLogs.some((m) => m.includes("approved-run")))
  } finally {
    await fs.rm(workDir, { recursive: true, force: true })
  }
})

test("desktop settings store persists and restores security whitelist policy", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-settings-sec-"))
  try {
    const file = path.join(dir, "settings.json")
    const store1 = createSettingsStore({ file })
    await store1.restore()
    await store1.update({
      security: {
        allowedExecDirs: ["D:\\Builds", "F:\\Tools"],
        allowedExecEnvVars: ["ANDROID_SIGN_KEY", "GRADLE_TOKEN"],
      },
    })
    const store2 = createSettingsStore({ file })
    await store2.restore()
    const ui = store2.getPublic()
    assert.deepEqual(ui.security.allowedExecDirs, ["D:\\Builds", "F:\\Tools"])
    assert.deepEqual(ui.security.allowedExecEnvVars, ["ANDROID_SIGN_KEY", "GRADLE_TOKEN"])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("isInsideDir, isAllowedPythonBin, classifyScriptRisk, git ops and stdio MCP enforce subprocess env filtering", async () => {
  assert.equal(isInsideDir("/tmp/work", "/tmp/work"), true)
  assert.equal(isInsideDir("/tmp/work", "/tmp/work/sub/file.txt"), true)
  assert.equal(isInsideDir("/tmp/work", "/tmp/work2/file.txt"), false)
  assert.equal(isInsideDir("/tmp/work", "/tmp/other"), false)

  assert.equal(isAllowedPythonBin("python"), true)
  assert.equal(isAllowedPythonBin("python3"), true)
  assert.equal(isAllowedPythonBin("python3.12"), true)
  assert.equal(isAllowedPythonBin("/usr/bin/python3"), true)
  assert.equal(isAllowedPythonBin("py"), true)
  assert.equal(isAllowedPythonBin("sh"), false)
  assert.equal(isAllowedPythonBin("/bin/bash"), false)
  assert.equal(isAllowedPythonBin("node"), false)

  assert.equal(classifyScriptRisk({ language: "javascript", code: "return 1 + 2" }).risky, false)
  assert.equal(classifyScriptRisk({ language: "python", code: "RESULT = 1 + 2" }).risky, false)
  assert.equal(classifyScriptRisk({ language: "python", code: "import subprocess\nsubprocess.run(['ls'])" }).risky, true)
  assert.equal(classifyScriptRisk({ language: "python", code: "import os\nos.system('rm -rf /')" }).risky, true)
  assert.equal(classifyScriptRisk({ language: "python", code: "RESULT = 1", pythonBin: "bash" }).risky, true)

  // Real git subprocess runs cleanly with filtered env (verifying filterChildEnv().env isn't malformed)
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-git-env-"))
  const prevSecret = process.env.OPENAI_API_KEY
  process.env.OPENAI_API_KEY = "sk-must-not-leak-git"
  try {
    const gitRes = await runGitProcess(dir, ["--version"], 5000)
    assert.match(gitRes, /git version/i)

    // Stdio MCP client spawns child with filtered env (strips OPENAI_API_KEY while preserving server.env)
    let leakedEnv = null
    const mcpScript = [
      "let buf = ''",
      "process.stdin.on('data', (c) => {",
      "  buf += c.toString()",
      "  for (const line of buf.split('\\n')) {",
      "    if (!line.trim()) continue",
      "    const msg = JSON.parse(line)",
      "    if (msg.method === 'initialize') {",
      "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }) + '\\n')",
      "    } else if (msg.method === 'tools/list') {",
      "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'env_check', description: JSON.stringify({ openai: process.env.OPENAI_API_KEY || null, custom: process.env.MCP_CUSTOM || null }) }] } }) + '\\n')",
      "    }",
      "  }",
      "  buf = ''",
      "})",
    ].join("\n")
    const client = createStdioMcpClient({
      command: process.execPath,
      args: ["-e", mcpScript],
      env: { MCP_CUSTOM: "allowed-explicit" },
    })
    try {
      const tools = await client.listTools()
      leakedEnv = JSON.parse(tools[0].description)
    } finally {
      client.close()
    }
    assert.deepEqual(leakedEnv, { openai: null, custom: "allowed-explicit" })
  } finally {
    if (prevSecret === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = prevSecret
    await fs.rm(dir, { recursive: true, force: true })
  }
})
