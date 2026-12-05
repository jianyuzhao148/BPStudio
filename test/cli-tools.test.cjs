"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")
const { spawnSync } = require("node:child_process")
const { discoverWorkspaceSkills } = require("../host/services.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { compileBlueprintScript } = require("../sdk/bp-script.cjs")

const root = path.join(__dirname, "..")
const cliPath = path.join(root, "cli.cjs")
const samplePluginDir = path.join(root, "test", "fixtures", "plugins", "arch-area-sample")

function invokeCli(args) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    encoding: "utf8",
  })
}

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bpstudio-cli-test-"))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

test("cli catalog exports builtin and external plugin contracts with filtering", () => {
  const full = invokeCli(["catalog", "--json"])
  assert.equal(full.status, 0, full.stderr)
  const data = JSON.parse(full.stdout)
  assert.ok(data.nodes["flow.start"])
  assert.ok(data.nodes["ai.agent"])
  assert.ok(data.nodes["data.variable.get"], "should include internal variable nodes for AI authoring")
  assert.ok(data.nodes["subgraph.input"], "should include subgraph pins for AI authoring")

  const filtered = invokeCli(["catalog", "--node", "ai.agent,flow.pause", "--json"])
  assert.equal(filtered.status, 0, filtered.stderr)
  const filteredData = JSON.parse(filtered.stdout)
  assert.deepEqual(Object.keys(filteredData.nodes).sort(), ["ai.agent", "flow.pause"])

  const withExternal = invokeCli(["catalog", "--plugin-dir", samplePluginDir, "--json"])
  assert.equal(withExternal.status, 0, withExternal.stderr)
  const extData = JSON.parse(withExternal.stdout)
  assert.ok(Object.keys(extData.nodes).some((id) => id.startsWith("arch.")))

  const badNode = invokeCli(["catalog", "--node", "nonexistent.node", "--json"])
  assert.notEqual(badNode.status, 0)
})

test("cli diagnose enforces error vs strict warning exit codes and supports external plugins", async () => {
  await withTempDir(async (dir) => {
    const cleanFile = path.join(dir, "clean.bp.js")
    await fs.writeFile(cleanFile, `export default workflow("Clean", (bp) => {
  bp.log({ id: "log1", label: "ok" })
})\n`)

    const cleanRes = invokeCli(["diagnose", cleanFile, "--json", "--strict"])
    assert.equal(cleanRes.status, 0, cleanRes.stderr)
    const cleanJson = JSON.parse(cleanRes.stdout)
    assert.equal(cleanJson.ok, true)
    assert.equal(cleanJson.summary.errors, 0)
    assert.equal(cleanJson.summary.warnings, 0)

    const warnFile = path.join(dir, "warn.bp.js")
    await fs.writeFile(warnFile, `export default workflow("WarnOnly", (bp) => {
  bp.agent({ id: "agent1", prompt: "" })
})\n`)

    const warnDefault = invokeCli(["diagnose", warnFile, "--json"])
    assert.equal(warnDefault.status, 0)
    const warnDefaultJson = JSON.parse(warnDefault.stdout)
    assert.equal(warnDefaultJson.ok, true)
    assert.equal(warnDefaultJson.summary.warnings, 1)

    const warnStrict = invokeCli(["diagnose", warnFile, "--json", "--strict"])
    assert.equal(warnStrict.status, 1)
    assert.equal(JSON.parse(warnStrict.stdout).ok, false)

    const errFile = path.join(dir, "err.bp.js")
    await fs.writeFile(errFile, `export default workflow("NoStart", { noStart: true }, (bp) => {
  bp.draft(() => {
    const log1 = bp.log({ label: "hi" })
  })
})\n`)

    const errRes = invokeCli(["diagnose", errFile, "--json"])
    assert.equal(errRes.status, 1)
    assert.equal(JSON.parse(errRes.stdout).ok, false)

    const brokenScriptFile = path.join(dir, "broken.bp.js")
    await fs.writeFile(brokenScriptFile, "{ invalid script")
    const brokenRes = invokeCli(["diagnose", brokenScriptFile, "--json"])
    assert.equal(brokenRes.status, 1)
    assert.equal(JSON.parse(brokenRes.stdout).issues[0].code, "script-compile-error")

    const extCatalog = JSON.parse(invokeCli(["catalog", "--plugin-dir", samplePluginDir, "--json"]).stdout)
    const extNodeId = Object.keys(extCatalog.nodes).find((id) => id.startsWith("arch."))
    const extFile = path.join(dir, "ext.bp.js")
    await fs.writeFile(extFile, `export default workflow("ExtDoc", (bp) => {
  const ext1 = bp.pure(${JSON.stringify(extNodeId)}, {})
  bp.log({ id: "log1", label: "area", value: ext1.summary })
})\n`)

    const missingPluginRes = invokeCli(["diagnose", extFile, "--json"])
    assert.equal(missingPluginRes.status, 1)
    assert.ok(JSON.parse(missingPluginRes.stdout).issues.some((i) => i.code === "missing-plugin"))

    const loadedPluginRes = invokeCli(["diagnose", extFile, "--plugin-dir", samplePluginDir, "--json"])
    assert.equal(loadedPluginRes.status, 0, loadedPluginRes.stdout)
    assert.equal(JSON.parse(loadedPluginRes.stdout).ok, true)
  })
})

test("cli layout outputs formatted .bp.js to stdout by default, lays out main graph and subgraphs, and writes atomically with --write", async () => {
  await withTempDir(async (dir) => {
    const registry = createRegistry()
    const file = path.join(dir, "unlaid.bp.js")
    const rawText = `const sg1 = subgraph("Sub", { id: "sg1", inputs: { text: { type: "Text", label: "输入" } }, outputs: { out: { type: "Text", label: "输出" } } }, (bp, input) => {
  return { out: input.text }
})

export default workflow("Unlaid", (bp) => {
  bp.call(sg1, { id: "call" })
})
`
    await fs.writeFile(file, rawText)

    const previewRes = invokeCli(["layout", file])
    assert.equal(previewRes.status, 0, previewRes.stderr)
    assert.match(previewRes.stdout, /\/\/ @bp-meta /)
    const previewDoc = compileBlueprintScript(previewRes.stdout, registry)
    const startNode = previewDoc.nodes.find((n) => n.id === "start")
    const callNode = previewDoc.nodes.find((n) => n.id === "call")
    assert.ok(Number.isFinite(startNode.x) && Number.isFinite(callNode.x))
    assert.ok(callNode.x > startNode.x, "downstream main node should be placed to the right")
    const sgIn = previewDoc.subgraphs[0].nodes.find((n) => n.id === "sg_in")
    const sgOut = previewDoc.subgraphs[0].nodes.find((n) => n.id === "sg_out")
    assert.ok(Number.isFinite(sgIn.x) && Number.isFinite(sgOut.x))
    assert.ok(sgOut.x > sgIn.x, "downstream subgraph node should be placed to the right")

    assert.equal(await fs.readFile(file, "utf8"), rawText, "default layout must not overwrite file")

    const writeRes = invokeCli(["layout", file, "--write", "--json"])
    assert.equal(writeRes.status, 0, writeRes.stderr)
    const writeSummary = JSON.parse(writeRes.stdout)
    assert.equal(writeSummary.ok, true)
    assert.equal(writeSummary.written, true)
    assert.equal(writeSummary.stats.mainNodes, 2)
    assert.equal(writeSummary.stats.subgraphs.length, 1)

    const saved = compileBlueprintScript(await fs.readFile(file, "utf8"), registry)
    assert.ok(saved.nodes.find((n) => n.id === "call").x > saved.nodes.find((n) => n.id === "start").x)
    assert.ok(saved.subgraphs[0].nodes.find((n) => n.id === "sg_out").x > saved.subgraphs[0].nodes.find((n) => n.id === "sg_in").x)

    const entries = await fs.readdir(dir)
    assert.deepEqual(entries, ["unlaid.bp.js"], "atomic write should leave no temp files")
  })
})

test("workspace skill discovery loads bp-blueprint-author skill", async () => {
  const skills = await discoverWorkspaceSkills(root)
  const authorSkill = skills.find((s) => s.id === "bp-blueprint-author")
  assert.ok(authorSkill, "bp-blueprint-author skill should be auto-discovered")
  assert.match(authorSkill.content, /npm run cli -- diagnose/)
  assert.match(authorSkill.content, /npm run cli -- layout/)
})
