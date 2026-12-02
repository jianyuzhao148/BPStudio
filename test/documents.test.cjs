"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const path = require("node:path")
const { randomUUID } = require("node:crypto")
const { createDocuments } = require("../desktop/documents.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const sample = require("../examples/variables.blueprint.json")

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
  } finally {
    for (const file of [locations, first, second, copy]) await fs.rm(file, { force: true })
    await fs.rmdir(root)
  }
})
