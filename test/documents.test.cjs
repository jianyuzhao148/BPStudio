"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fsSync = require("node:fs")
const fs = require("node:fs/promises")
const path = require("node:path")
const { randomUUID } = require("node:crypto")
const { createDocuments } = require("../desktop/documents.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { compileBlueprintScript, decompileBlueprintToScript } = require("../sdk/bp-script.cjs")
const { summarizeBlueprintPreview } = require("../sdk/preview.cjs")

const sampleSource = fsSync.readFileSync(path.join(__dirname, "fixtures/variables.bp.js"), "utf8")
const sampleRegistry = createRegistry()
const sample = compileBlueprintScript(sampleSource, sampleRegistry)

test("open, save, restore and save as keep each tab and its disk file separate", async () => {
  const root = await fs.mkdtemp(path.join(process.cwd(), ".documents-test-"))
  const locations = path.join(root, "locations.json")
  const first = path.join(root, "first.bp.js")
  const second = path.join(root, "second.bp.js")
  const copy = path.join(root, "copy.bp.js")
  const rawJson = path.join(root, "not-script.json")
  const tabs = [randomUUID(), randomUUID()]
  const registry = createRegistry()
  const options = {
    file: locations, registry,
    openDialog: async () => ({ filePaths: [first], canceled: false }),
    saveDialog: async () => ({ filePath: copy, canceled: false }),
  }
  try {
    await fs.writeFile(first, sampleSource)
    const other = { ...structuredClone(sample), name: "另一张蓝图" }
    await fs.writeFile(second, decompileBlueprintToScript(other, registry, { includeMeta: true }))
    await fs.writeFile(rawJson, JSON.stringify({ hello: "world" }))
    const files = [first, second, first]
    const documents = createDocuments({ ...options, openDialog: async () => ({ filePaths: [files.shift()], canceled: false }) })
    await assert.rejects(documents.openPath(randomUUID(), rawJson), /蓝图脚本/)
    const a = await documents.open(tabs[0])
    const b = await documents.open(tabs[1])
    assert.equal(a.doc.name, sample.name)
    assert.equal(b.doc.name, other.name)
    assert.equal((await documents.open(randomUUID())).tabId, tabs[0])

    assert.equal(a.doc.locked, undefined)
    a.doc.locked = true
    a.doc.variables[0].defaultValue = "修改默认值"
    await documents.save(tabs[0], a.doc)
    const savedFirstText = await fs.readFile(first, "utf8")
    assert.match(savedFirstText, /^export default workflow\(/)
    assert.equal(compileBlueprintScript(savedFirstText, registry).variables[0].defaultValue, "修改默认值")
    assert.equal(compileBlueprintScript(await fs.readFile(second, "utf8"), registry).name, other.name)

    const reopened = createDocuments(options)
    await reopened.restore()
    assert.equal(reopened.location(tabs[0]).file, first)
    assert.equal(reopened.location(tabs[1]).file, second)
    await fs.writeFile(first, decompileBlueprintToScript({ ...structuredClone(sample), name: "外部修改" }, registry, { includeMeta: true }))
    await assert.rejects(reopened.save(tabs[0], a.doc), /外部改动/)
    assert.equal((await reopened.save(tabs[0], a.doc, true)).file, copy)
    assert.equal(compileBlueprintScript(await fs.readFile(first, "utf8"), registry).name, "外部修改")
    await reopened.forget(tabs[1])
    assert.equal(reopened.location(tabs[1]).file, undefined)
    const savedCopy = await reopened.openPath(randomUUID(), copy)
    assert.equal(savedCopy.doc.locked, true)
  } finally {
    for (const file of [locations, first, second, copy, rawJson]) await fs.rm(file, { force: true })
    await fs.rmdir(root)
  }
})

test("recent blueprints restore from saved locations and stay available after tabs close", async () => {
  const root = await fs.mkdtemp(path.join(process.cwd(), ".documents-test-"))
  const file = path.join(root, "locations.json")
  const first = path.join(root, "first.bp.js")
  const second = path.join(root, "second.bp.js")
  const copy = path.join(root, "copy.bp.js")
  const firstTab = randomUUID()
  const secondTab = randomUUID()
  const options = {
    file, registry: createRegistry(),
    saveDialog: async () => ({ filePath: copy, canceled: false }),
  }
  try {
    await fs.writeFile(file, JSON.stringify({ locations: [[firstTab, { file: first, workspace: root }]], recent: [first] }))
    await Promise.all([first, second].map((filename) => fs.writeFile(filename, sampleSource)))
    const documents = createDocuments(options)
    await documents.restore()
    const [firstEntry] = await documents.recentFiles()
    const firstId = firstEntry.id
    assert.equal(firstEntry.name, "first.bp.js")

    await documents.openPath(secondTab, second)
    const secondId = (await documents.recentFiles())[0].id
    const existing = await documents.openRecent(randomUUID(), firstId)
    assert.equal(existing.tabId, firstTab)
    assert.deepEqual((await documents.recentFiles()).map(({ id }) => id), [firstId, secondId])
    await documents.save(firstTab, existing.doc, true)
    await documents.forget(firstTab)
    await documents.forget(secondTab)

    const reopened = createDocuments(options)
    await reopened.restore()
    assert.deepEqual(reopened.list(), [])
    assert.deepEqual((await reopened.recentFiles()).map(({ name }) => name), ["copy.bp.js", "first.bp.js", "second.bp.js"])
    assert.equal((await reopened.openRecent(randomUUID(), firstId)).file, first)
    await assert.rejects(reopened.openRecent(randomUUID(), path.join(root, "locations.json")), /不在最近文件列表/)
    await fs.unlink(second)
    await assert.rejects(reopened.openRecent(randomUUID(), secondId), /找不到此蓝图/)
    assert.ok((await reopened.recentFiles()).every(({ id }) => id !== secondId))
  } finally {
    for (const filename of [file, first, second, copy]) await fs.rm(filename, { force: true })
    await fs.rmdir(root)
  }
})

test("recent list is capped at ten and prunes missing files before showing them", async () => {
  const root = await fs.mkdtemp(path.join(process.cwd(), ".documents-test-"))
  const file = path.join(root, "locations.json")
  const files = Array.from({ length: 11 }, (_, index) => path.join(root, index + ".bp.js"))
  const options = { file, registry: createRegistry() }
  try {
    await Promise.all(files.map((filename) => fs.writeFile(filename, sampleSource)))
    const documents = createDocuments(options)
    for (const filename of files) await documents.openPath(randomUUID(), filename)
    const recent = (await documents.recentFiles()).map(({ detail }) => detail)
    assert.deepEqual(recent, files.slice(1).reverse())

    await fs.unlink(files[10])
    assert.deepEqual((await documents.recentFiles()).map(({ detail }) => detail), recent.slice(1))
    assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")).recent, recent.slice(1))
  } finally {
    for (const filename of [file, ...files]) await fs.rm(filename, { force: true })
    await fs.rmdir(root)
  }
})

test("recentFiles attaches safe thumbnail preview metadata and ignores corrupt files cleanly", async () => {
  const root = await fs.mkdtemp(path.join(process.cwd(), ".documents-preview-test-"))
  const file = path.join(root, "locations.json")
  const goodFile = path.join(root, "trigger-watch.bp.js")
  const brokenFile = path.join(root, "broken.bp.js")
  const registry = createRegistry()
  const triggerDoc = {
    formatVersion: 1,
    name: "巡检任务",
    locked: true,
    variables: [],
    nodes: [
      { id: "t1", typeId: "trigger.git", version: 1, x: 10, y: 20, config: { repoPath: "/secret/repo", branch: "main" } },
      { id: "t2", typeId: "trigger.cron", version: 1, x: 10, y: 180, config: { mode: "interval", intervalSec: 60 } },
      { id: "n1", typeId: "data.text", version: 1, x: 280, y: 80, config: { value: "SUPER_SECRET_TOKEN" } },
    ],
    edges: [
      { from: { nodeId: "t1", pinId: "done" }, to: { nodeId: "n1", pinId: "in" } },
    ],
  }
  try {
    const direct = summarizeBlueprintPreview(triggerDoc, registry)
    assert.equal(direct.name, "巡检任务")
    assert.equal(direct.locked, true)
    assert.equal(direct.nodeCount, 3)
    assert.deepEqual(direct.triggerKinds.sort(), ["git-branch", "schedule"])
    assert.equal(direct.edges.length, 1)
    assert.equal(direct.edges[0].exec, true)
    assert.ok(!JSON.stringify(direct).includes("SUPER_SECRET_TOKEN"))
    assert.ok(!JSON.stringify(direct).includes("/secret/repo"))

    await fs.writeFile(goodFile, decompileBlueprintToScript(triggerDoc, registry, { includeMeta: true }))
    await fs.writeFile(brokenFile, "workflow(not-valid-script")
    await fs.writeFile(file, JSON.stringify({ locations: [], recent: [goodFile, brokenFile] }))

    const documents = createDocuments({ file, registry })
    await documents.restore()
    const recent = await documents.recentFiles()
    assert.equal(recent.length, 2)
    assert.equal(recent[0].name, "trigger-watch.bp.js")
    assert.equal(typeof recent[0].updatedAt, "number")
    assert.equal(recent[0].preview.name, "巡检任务")
    assert.equal(recent[0].preview.nodeCount, 3)
    assert.equal(recent[0].preview.locked, true)
    assert.equal(recent[1].name, "broken.bp.js")
    assert.equal(recent[1].preview, null)
  } finally {
    for (const filename of [file, goodFile, brokenFile]) await fs.rm(filename, { force: true })
    await fs.rmdir(root)
  }
})
