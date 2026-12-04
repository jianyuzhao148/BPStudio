"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")
const { spawnSync } = require("node:child_process")
const { discoverWorkspaceSkills } = require("../host/services.cjs")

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
    const cleanFile = path.join(dir, "clean.blueprint.json")
    await fs.writeFile(cleanFile, JSON.stringify({
      formatVersion: 1,
      name: "Clean",
      variables: [],
      nodes: [
        { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {}, custom: [] },
        { id: "log1", typeId: "debug.log", version: 1, x: 240, y: 0, config: { label: "ok" }, custom: [] },
      ],
      edges: [{ from: { nodeId: "start", pinId: "done" }, to: { nodeId: "log1", pinId: "in" } }],
    }, null, 2))

    const cleanRes = invokeCli(["diagnose", cleanFile, "--json", "--strict"])
    assert.equal(cleanRes.status, 0, cleanRes.stderr)
    const cleanJson = JSON.parse(cleanRes.stdout)
    assert.equal(cleanJson.ok, true)
    assert.equal(cleanJson.summary.errors, 0)
    assert.equal(cleanJson.summary.warnings, 0)

    const warnFile = path.join(dir, "warn.blueprint.json")
    await fs.writeFile(warnFile, JSON.stringify({
      formatVersion: 1,
      name: "WarnOnly",
      variables: [],
      nodes: [
        { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {}, custom: [] },
        { id: "agent1", typeId: "ai.agent", version: 1, x: 240, y: 0, config: { prompt: "" }, custom: [] },
      ],
      edges: [{ from: { nodeId: "start", pinId: "done" }, to: { nodeId: "agent1", pinId: "in" } }],
    }, null, 2))

    const warnDefault = invokeCli(["diagnose", warnFile, "--json"])
    assert.equal(warnDefault.status, 0)
    const warnDefaultJson = JSON.parse(warnDefault.stdout)
    assert.equal(warnDefaultJson.ok, true)
    assert.equal(warnDefaultJson.summary.warnings, 1)

    const warnStrict = invokeCli(["diagnose", warnFile, "--json", "--strict"])
    assert.equal(warnStrict.status, 1)
    assert.equal(JSON.parse(warnStrict.stdout).ok, false)

    const errFile = path.join(dir, "err.blueprint.json")
    await fs.writeFile(errFile, JSON.stringify({
      formatVersion: 1,
      name: "NoStart",
      variables: [],
      nodes: [
        { id: "log1", typeId: "debug.log", version: 1, x: 0, y: 0, config: { label: "hi" }, custom: [] },
      ],
      edges: [],
    }, null, 2))

    const errRes = invokeCli(["diagnose", errFile, "--json"])
    assert.equal(errRes.status, 1)
    assert.equal(JSON.parse(errRes.stdout).ok, false)

    const brokenJsonFile = path.join(dir, "broken.blueprint.json")
    await fs.writeFile(brokenJsonFile, "{ invalid json")
    const brokenRes = invokeCli(["diagnose", brokenJsonFile, "--json"])
    assert.equal(brokenRes.status, 1)
    assert.equal(JSON.parse(brokenRes.stdout).issues[0].code, "invalid-json")

    const extCatalog = JSON.parse(invokeCli(["catalog", "--plugin-dir", samplePluginDir, "--json"]).stdout)
    const extNodeId = Object.keys(extCatalog.nodes).find((id) => id.startsWith("arch."))
    const extFile = path.join(dir, "ext.blueprint.json")
    await fs.writeFile(extFile, JSON.stringify({
      formatVersion: 1,
      name: "ExtDoc",
      variables: [],
      nodes: [
        { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {}, custom: [] },
        { id: "ext1", typeId: extNodeId, version: 1, x: 0, y: 120, config: {}, custom: [] },
        { id: "log1", typeId: "debug.log", version: 1, x: 240, y: 0, config: { label: "area" }, custom: [] },
      ],
      edges: [
        { from: { nodeId: "start", pinId: "done" }, to: { nodeId: "log1", pinId: "in" } },
        { from: { nodeId: "ext1", pinId: "summary" }, to: { nodeId: "log1", pinId: "value" } },
      ],
    }, null, 2))

    const missingPluginRes = invokeCli(["diagnose", extFile, "--json"])
    assert.equal(missingPluginRes.status, 1)
    assert.ok(JSON.parse(missingPluginRes.stdout).issues.some((i) => i.code === "missing-plugin"))

    const loadedPluginRes = invokeCli(["diagnose", extFile, "--plugin-dir", samplePluginDir, "--json"])
    assert.equal(loadedPluginRes.status, 0, loadedPluginRes.stdout)
    assert.equal(JSON.parse(loadedPluginRes.stdout).ok, true)
  })
})

test("cli layout outputs to stdout by default, lays out main graph and subgraphs, and writes atomically with --write", async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, "unlaid.blueprint.json")
    const original = {
      formatVersion: 1,
      name: "Unlaid",
      variables: [],
      subgraphs: [
        {
          id: "sg1",
          name: "Sub",
          inputs: [{ id: "text", label: "输入", type: "Text" }],
          outputs: [{ id: "out", label: "输出", type: "Text" }],
          variables: [],
          nodes: [
            { id: "sg_in", typeId: "subgraph.input", version: 1, config: {}, custom: [] },
            { id: "sg_out", typeId: "subgraph.output", version: 1, config: {}, custom: [] },
          ],
          edges: [
            { from: { nodeId: "sg_in", pinId: "done" }, to: { nodeId: "sg_out", pinId: "in" } },
            { from: { nodeId: "sg_in", pinId: "text" }, to: { nodeId: "sg_out", pinId: "out" } },
          ],
        },
      ],
      nodes: [
        { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {}, custom: [] },
        { id: "call", typeId: "flow.subgraph", version: 1, x: 0, y: 0, config: { subgraphId: "sg1" }, custom: [] },
      ],
      edges: [
        { from: { nodeId: "start", pinId: "done" }, to: { nodeId: "call", pinId: "in" } },
      ],
    }
    const rawText = JSON.stringify(original, null, 2)
    await fs.writeFile(file, rawText)

    const previewRes = invokeCli(["layout", file])
    assert.equal(previewRes.status, 0, previewRes.stderr)
    const previewDoc = JSON.parse(previewRes.stdout)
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

    const saved = JSON.parse(await fs.readFile(file, "utf8"))
    assert.ok(saved.nodes.find((n) => n.id === "call").x > saved.nodes.find((n) => n.id === "start").x)
    assert.ok(saved.subgraphs[0].nodes.find((n) => n.id === "sg_out").x > saved.subgraphs[0].nodes.find((n) => n.id === "sg_in").x)

    const entries = await fs.readdir(dir)
    assert.deepEqual(entries, ["unlaid.blueprint.json"], "atomic write should leave no temp files")
  })
})

test("workspace skill discovery loads bp-blueprint-author skill", async () => {
  const skills = await discoverWorkspaceSkills(root)
  const authorSkill = skills.find((s) => s.id === "bp-blueprint-author")
  assert.ok(authorSkill, "bp-blueprint-author skill should be auto-discovered")
  assert.match(authorSkill.content, /npm run cli -- diagnose/)
  assert.match(authorSkill.content, /npm run cli -- layout/)
})
