"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")
const { execFileSync, spawnSync } = require("node:child_process")
const { runBlueprint } = require("../core/engine.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { createServices } = require("../host/services.cjs")
const { runJsInSandbox, runPythonScript } = require("../host/script-runner.cjs")
const { captureWorkspaceSnapshot, diffWorkspaceSnapshot } = require("../host/workspace-diff.cjs")

const node = (id, typeId, config = {}, custom = []) => ({ id, typeId, version: 1, x: 0, y: 0, config, custom })
const edge = (from, fromPin, to, toPin) => ({ from: { nodeId: from, pinId: fromPin }, to: { nodeId: to, pinId: toPin } })

function detectPythonBin() {
  for (const bin of ["python", "python3"]) {
    const res = spawnSync(bin, ["-V"], { encoding: "utf8", windowsHide: true })
    if (res.status === 0) return bin
  }
  return null
}

function hasGit() {
  const res = spawnSync("git", ["--version"], { encoding: "utf8", windowsHide: true })
  return res.status === 0
}

test("runJsInSandbox transforms data safely, isolates globals, enforces timeout, and rejects Promises", () => {
  const out = runJsInSandbox({
    input: { items: [1, 2, 3, 4] },
    inputs: { factor: 10 },
    code: `
      log("processing", input.items.length)
      const scaled = input.items.filter(n => n % 2 === 0).map(n => n * inputs.factor)
      return { scaled, sum: scaled.reduce((a, b) => a + b, 0) }
    `,
    timeoutMs: 2000,
  })
  assert.deepEqual(out.result, { scaled: [20, 40], sum: 60 })
  assert.deepEqual(out.json, { scaled: [20, 40], sum: 60 })
  assert.match(out.text, /"sum": 60/)
  assert.equal(out.stdout, "processing 4")

  // Sandbox blocks require, process, and dynamic codegen
  const isolation = runJsInSandbox({
    code: 'return { req: typeof require, proc: typeof process }',
  })
  assert.deepEqual(isolation.result, { req: "undefined", proc: "undefined" })

  assert.throws(
    () => runJsInSandbox({ code: 'return Function("return 1")()' }),
    /code generation|EvalError/i
  )

  // Blocks host-realm prototype/constructor escapes (no host functions or objects leak into vm)
  for (const escapeSnippet of [
    'return log.constructor("return process")()',
    'return console.log.constructor("return process")()',
    'return input.constructor.constructor("return process")()',
    'return inputs.constructor.constructor("return process")()',
  ]) {
    assert.throws(
      () => runJsInSandbox({ input: { a: 1 }, inputs: { b: 2 }, code: escapeSnippet }),
      /code generation|EvalError|not a function|Cannot read/i,
      "JS sandbox must block host-realm escape: " + escapeSnippet
    )
  }

  // Enforces timeout on infinite loops
  assert.throws(
    () => runJsInSandbox({ code: "while (true) {}", timeoutMs: 120 }),
    /timed out/i
  )

  // Rejects async Promise returns
  assert.throws(
    () => runJsInSandbox({ code: "return Promise.resolve(42)" }),
    /不支持返回 Promise/
  )
})

test("code.script runs JS with dynamic inputs, emits log trace, routes errors, and supports Python mode", async () => {
  const registry = createRegistry()
  const services = createServices({ demo: true })
  const traces = []
  const nodeEvents = []

  await runBlueprint({
    formatVersion: 1,
    name: "script-js",
    variables: [],
    nodes: [
      node("start", "flow.start"),
      node("src", "data.text", { text: '{"scores":[3, 7, 5]}' }),
      node("parse", "json.parse"),
      node("mult", "data.number", { value: 2 }),
      node("script", "code.script", {
        language: "javascript",
        code: `
          log("items=" + input.scores.length)
          return { total: input.scores.reduce((a, b) => a + b, 0) * inputs.factor }
        `,
        timeoutMs: 3000,
      }, [{ id: "factor", label: "倍率", type: "Number" }]),
    ],
    edges: [
      edge("start", "done", "script", "in"),
      edge("src", "text", "parse", "text"),
      edge("parse", "document", "script", "input"),
      edge("mult", "value", "script", "factor"),
    ],
  }, {
    registry,
    services,
    captureInputs: true,
    onEvent: (e) => {
      if (e.type === "node-trace") traces.push(e)
      if (e.type === "node") nodeEvents.push(e)
    },
  })

  const snap = nodeEvents.filter((e) => e.nodeId === "script" && e.state.replaySnapshot).pop().state.replaySnapshot
  const outputs = snap.outputValues
  assert.deepEqual(outputs.result, { total: 30 })
  assert.deepEqual(outputs.json, { total: 30 })
  assert.equal(outputs.stdout, "items=3")
  assert.ok(traces.some((t) => t.nodeId === "script" && t.entry.detail.includes("items=3")))

  // Failure routing when script throws
  const failLogs = []
  await runBlueprint({
    formatVersion: 1,
    name: "script-fail",
    variables: [],
    nodes: [
      node("start", "flow.start"),
      node("script", "code.script", {
        language: "javascript",
        code: 'throw new Error("bad-payload")',
      }),
      node("onFail", "debug.log", { label: "script-err" }),
    ],
    edges: [
      edge("start", "done", "script", "in"),
      edge("script", "failed", "onFail", "in"),
      edge("script", "error", "onFail", "value"),
    ],
  }, {
    registry,
    services,
    onEvent: (e) => { if (e.type === "log") failLogs.push(e.message) },
  })
  assert.ok(failLogs.some((m) => m.includes("script-err") && m.includes("bad-payload")))

  // Non-standard pythonBin is rejected by whitelist; missing standard python version produces ENOENT
  await assert.rejects(
    () => runPythonScript({ code: "RESULT = 1", pythonBin: "__nonexistent_python_bin_bpstudio__" }),
    /安全限制/
  )
  await assert.rejects(
    () => runPythonScript({ code: "RESULT = 1", pythonBin: "sh" }),
    /安全限制/
  )
  await assert.rejects(
    () => runPythonScript({ code: "RESULT = 1", pythonBin: "python3.999" }),
    /找不到 Python 可执行文件/
  )

  // Python static diagnostics & high-risk confirmation pause gate
  const { diagnoseDocument } = require("../core/diagnostics.cjs")
  const riskyPyDoc = {
    formatVersion: 1,
    name: "risky-py",
    variables: [],
    nodes: [
      node("start", "flow.start"),
      node("py", "code.script", { language: "python", code: "import subprocess\nsubprocess.run(['echo', 'hi'])\nRESULT = 1" }),
      node("onFail", "debug.log", { label: "py-blocked" }),
    ],
    edges: [
      edge("start", "done", "py", "in"),
      edge("py", "failed", "onFail", "in"),
      edge("py", "error", "onFail", "value"),
    ],
  }
  const pyIssues = diagnoseDocument(riskyPyDoc, registry)
  assert.ok(pyIssues.some((w) => w.nodeId === "py" && w.code === "script-high-risk"))

  let pyPause = null
  const pyFailLogs = []
  await runBlueprint(riskyPyDoc, {
    registry,
    services: createServices({ root: process.cwd() }),
    waitForResume(info) {
      pyPause = info
      return { action: "reject", comment: "拒绝高危 Python" }
    },
    onEvent: (e) => { if (e.type === "log") pyFailLogs.push(e.message) },
  })
  assert.ok(pyPause, "high-risk Python script must pause for human approval")
  assert.match(pyPause.title, /安全确认/)
  assert.match(pyPause.note, /Python|subprocess/i)
  assert.ok(pyFailLogs.some((m) => m.includes("py-blocked") && m.includes("拒绝高危 Python")))

  // Real Python execution if Python is installed on this machine
  const pyBin = detectPythonBin()
  if (pyBin) {
    const pyOut = await runPythonScript({
      code: [
        "log('py-start')",
        "print('py-print')",
        "RESULT = {'doubled': [x * INPUTS['k'] for x in INPUT['nums']]}",
      ].join("\n"),
      input: { nums: [2, 5] },
      inputs: { k: 3 },
      pythonBin: pyBin,
      timeoutMs: 10000,
    })
    assert.deepEqual(pyOut.result, { doubled: [6, 15] })
    assert.match(pyOut.stdout, /py-start/)
    assert.match(pyOut.stdout, /py-print/)
  }
})

test("workspace-diff tracks Git and non-Git changes and auto-skips huge non-Git directories", async () => {
  // 1. Non-Git directory tracking + maxFiles guard
  const fsDir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-diff-fs-"))
  try {
    await fs.writeFile(path.join(fsDir, "keep.txt"), "hello\n", "utf8")
    await fs.writeFile(path.join(fsDir, "remove.txt"), "bye\n", "utf8")

    const before = await captureWorkspaceSnapshot(fsDir)
    assert.equal(before.mode, "fs")

    await fs.writeFile(path.join(fsDir, "keep.txt"), "hello world!\n", "utf8")
    await fs.writeFile(path.join(fsDir, "added.txt"), "new\n", "utf8")
    await fs.unlink(path.join(fsDir, "remove.txt"))

    const diff = await diffWorkspaceSnapshot(before)
    assert.equal(diff.mode, "fs")
    assert.equal(diff.skipped, false)
    assert.deepEqual(diff.changes, [
      { kind: "create", path: "added.txt" },
      { kind: "update", path: "keep.txt" },
      { kind: "delete", path: "remove.txt" },
    ])

    // Large directory guard
    for (let i = 0; i < 6; i++) {
      await fs.writeFile(path.join(fsDir, "extra-" + i + ".txt"), "x", "utf8")
    }
    const skippedSnap = await captureWorkspaceSnapshot(fsDir, { maxFiles: 4 })
    assert.equal(skippedSnap.mode, "skipped")
    const skippedDiff = await diffWorkspaceSnapshot(skippedSnap)
    assert.equal(skippedDiff.skipped, true)
    assert.match(skippedDiff.reason, /超过 4/)
  } finally {
    await fs.rm(fsDir, { recursive: true, force: true })
  }

  // 2. Git directory tracking with unified diff
  if (!hasGit()) return
  const gitDir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-diff-git-"))
  try {
    execFileSync("git", ["init"], { cwd: gitDir, stdio: "ignore" })
    execFileSync("git", ["config", "user.email", "test@bpstudio.local"], { cwd: gitDir, stdio: "ignore" })
    execFileSync("git", ["config", "user.name", "BP Test"], { cwd: gitDir, stdio: "ignore" })
    await fs.writeFile(path.join(gitDir, "app.txt"), "line1\nline2\n", "utf8")
    await fs.writeFile(path.join(gitDir, "old.txt"), "remove me\n", "utf8")
    execFileSync("git", ["add", "."], { cwd: gitDir, stdio: "ignore" })
    execFileSync("git", ["commit", "-m", "init"], { cwd: gitDir, stdio: "ignore" })

    const beforeGit = await captureWorkspaceSnapshot(gitDir)
    assert.equal(beforeGit.mode, "git")

    await fs.writeFile(path.join(gitDir, "app.txt"), "line1\nline2-edited\n", "utf8")
    await fs.writeFile(path.join(gitDir, "created.txt"), "brand new\n", "utf8")
    await fs.unlink(path.join(gitDir, "old.txt"))

    const gitDiff = await diffWorkspaceSnapshot(beforeGit)
    assert.equal(gitDiff.mode, "git")
    assert.equal(gitDiff.skipped, false)
    assert.deepEqual(gitDiff.changes, [
      { kind: "update", path: "app.txt" },
      { kind: "create", path: "created.txt" },
      { kind: "delete", path: "old.txt" },
    ])
    assert.match(gitDiff.diffText, /-line2/)
    assert.match(gitDiff.diffText, /\+line2-edited/)
  } finally {
    await fs.rm(gitDir, { recursive: true, force: true })
  }
})

test("system.exec and ai.agent emit workspace file-change Diff traces (including on failure) and respect toggle", async () => {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-node-diff-"))
  try {
    if (hasGit()) {
      execFileSync("git", ["init"], { cwd: workDir, stdio: "ignore" })
      execFileSync("git", ["config", "user.email", "test@bpstudio.local"], { cwd: workDir, stdio: "ignore" })
      execFileSync("git", ["config", "user.name", "BP Test"], { cwd: workDir, stdio: "ignore" })
    }
    await fs.writeFile(path.join(workDir, "target.txt"), "before\n", "utf8")
    if (hasGit()) {
      execFileSync("git", ["add", "."], { cwd: workDir, stdio: "ignore" })
      execFileSync("git", ["commit", "-m", "init"], { cwd: workDir, stdio: "ignore" })
    }

    const registry = createRegistry()
    const services = createServices({
      root: workDir,
      agents: {
        resolvePlan: () => ({ agentName: "MockAgent", providerId: "codex", skillIds: [], mcpServerIds: [] }),
        async run() {
          await fs.writeFile(path.join(workDir, "target.txt"), "after-agent\n", "utf8")
          await fs.writeFile(path.join(workDir, "agent-new.txt"), "created\n", "utf8")
          return { response: "done", json: null, trace: { agentName: "MockAgent", turns: 1, toolCalls: [] } }
        },
      },
    })

    // 1. ai.agent emits kind:"file" trace when trackFileChanges is enabled (default true)
    const agentTraces = []
    await runBlueprint({
      formatVersion: 1,
      name: "agent-diff",
      variables: [],
      nodes: [
        node("start", "flow.start"),
        node("ai", "ai.agent", { prompt: "edit files" }),
      ],
      edges: [edge("start", "done", "ai", "in")],
    }, {
      registry,
      services,
      onEvent: (e) => { if (e.type === "node-trace") agentTraces.push(e) },
    })

    const fileTrace = agentTraces.find((t) => t.nodeId === "ai" && t.entry.kind === "file")
    assert.ok(fileTrace, "ai.agent should emit a kind:file diff trace")
    assert.ok(fileTrace.entry.data.changes.some((c) => c.path === "target.txt"))
    assert.ok(fileTrace.entry.data.changes.some((c) => c.path === "agent-new.txt"))
    if (hasGit()) assert.match(fileTrace.entry.detail, /\+after-agent/)

    // 2. system.exec emits kind:"file" even when command exits non-zero (routed to failed)
    const execTraces = []
    await runBlueprint({
      formatVersion: 1,
      name: "exec-fail-diff",
      variables: [],
      nodes: [
        node("start", "flow.start"),
        node("cmd", "system.exec", {
          command: process.execPath,
          args: '-e "require(\'fs\').writeFileSync(\'exec-partial.txt\', \'partial\'); process.exit(2)"',
          trackFileChanges: true,
        }),
        node("err", "debug.log", { label: "failed" }),
      ],
      edges: [
        edge("start", "done", "cmd", "in"),
        edge("cmd", "failed", "err", "in"),
      ],
    }, {
      registry,
      services,
      onEvent: (e) => { if (e.type === "node-trace") execTraces.push(e) },
    })
    const execFileTrace = execTraces.find((t) => t.nodeId === "cmd" && t.entry.kind === "file")
    assert.ok(execFileTrace, "system.exec should still emit file diff trace when exiting non-zero")
    assert.ok(execFileTrace.entry.data.changes.some((c) => c.path === "exec-partial.txt"))

    // 3. Respects trackFileChanges: false
    const disabledTraces = []
    await runBlueprint({
      formatVersion: 1,
      name: "exec-diff-off",
      variables: [],
      nodes: [
        node("start", "flow.start"),
        node("cmd", "system.exec", {
          command: process.execPath,
          args: '-e "require(\'fs\').writeFileSync(\'silent.txt\', \'quiet\')"',
          trackFileChanges: false,
        }),
      ],
      edges: [edge("start", "done", "cmd", "in")],
    }, {
      registry,
      services,
      onEvent: (e) => { if (e.type === "node-trace") disabledTraces.push(e) },
    })
    assert.equal(disabledTraces.some((t) => t.entry.kind === "file"), false)
  } finally {
    await fs.rm(workDir, { recursive: true, force: true })
  }
})
