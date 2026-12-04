"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const path = require("node:path")
const { randomUUID } = require("node:crypto")
const { createDocuments } = require("../desktop/documents.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const sample = require("./fixtures/variables.blueprint.json")

test("open, save, restore and save as keep each tab and its disk file separate", async () => {
  const root = await fs.mkdtemp(path.join(process.cwd(), ".documents-test-"))
  const locations = path.join(root, "locations.json")
  const first = path.join(root, "first.blueprint.json")
  const second = path.join(root, "second.blueprint.json")
  const copy = path.join(root, "copy.blueprint.json")
  const tabs = [randomUUID(), randomUUID()]
  const options = {
    file: locations, registry: createRegistry(),
    openDialog: async () => ({ filePaths: [first], canceled: false }),
    saveDialog: async () => ({ filePath: copy, canceled: false }),
  }
  try {
    await fs.writeFile(first, JSON.stringify(sample))
    const other = { ...sample, name: "另一张蓝图" }
    await fs.writeFile(second, JSON.stringify(other))
    const files = [first, second, first]
    const documents = createDocuments({ ...options, openDialog: async () => ({ filePaths: [files.shift()], canceled: false }) })
    const a = await documents.open(tabs[0])
    const b = await documents.open(tabs[1])
    assert.equal(a.doc.name, sample.name)
    assert.equal(b.doc.name, other.name)
    assert.equal((await documents.open(randomUUID())).tabId, tabs[0])

    assert.equal(a.doc.locked, undefined)
    a.doc.locked = true
    a.doc.variables[0].defaultValue = "修改默认值"
    await documents.save(tabs[0], a.doc)
    assert.equal(JSON.parse(await fs.readFile(first, "utf8")).variables[0].defaultValue, "修改默认值")
    assert.equal(JSON.parse(await fs.readFile(second, "utf8")).name, other.name)

    const reopened = createDocuments(options)
    await reopened.restore()
    assert.equal(reopened.location(tabs[0]).file, first)
    assert.equal(reopened.location(tabs[1]).file, second)
    await fs.writeFile(first, JSON.stringify({ ...sample, name: "外部修改" }))
    await assert.rejects(reopened.save(tabs[0], a.doc), /外部改动/)
    assert.equal((await reopened.save(tabs[0], a.doc, true)).file, copy)
    assert.equal(JSON.parse(await fs.readFile(first, "utf8")).name, "外部修改")
    await reopened.forget(tabs[1])
    assert.equal(reopened.location(tabs[1]).file, undefined)
    const savedCopy = await reopened.openPath(randomUUID(), copy)
    assert.equal(savedCopy.doc.locked, true)
  } finally {
    for (const file of [locations, first, second, copy]) await fs.rm(file, { force: true })
    await fs.rmdir(root)
  }
})

test("recent blueprints migrate from saved locations and stay available after tabs close", async () => {
  const root = await fs.mkdtemp(path.join(process.cwd(), ".documents-test-"))
  const file = path.join(root, "locations.json")
  const first = path.join(root, "first.blueprint.json")
  const second = path.join(root, "second.blueprint.json")
  const copy = path.join(root, "copy.blueprint.json")
  const firstTab = randomUUID()
  const secondTab = randomUUID()
  const options = {
    file, registry: createRegistry(),
    saveDialog: async () => ({ filePath: copy, canceled: false }),
  }
  try {
    await fs.writeFile(file, JSON.stringify([[firstTab, { file: first, workspace: root }]]))
    await Promise.all([first, second].map((filename) => fs.writeFile(filename, JSON.stringify(sample))))
    const documents = createDocuments(options)
    await documents.restore()
    const [firstEntry] = await documents.recentFiles()
    const firstId = firstEntry.id
    assert.equal(firstEntry.name, "first.blueprint.json")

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
    assert.deepEqual((await reopened.recentFiles()).map(({ name }) => name), ["copy.blueprint.json", "first.blueprint.json", "second.blueprint.json"])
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
  const files = Array.from({ length: 11 }, (_, index) => path.join(root, index + ".blueprint.json"))
  const options = { file, registry: createRegistry() }
  try {
    await Promise.all(files.map((filename) => fs.writeFile(filename, JSON.stringify(sample))))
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
