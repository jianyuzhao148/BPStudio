"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")
const { randomUUID } = require("node:crypto")
const { createRegistry } = require("../host/bootstrap.cjs")
const { createDocuments } = require("../desktop/documents.cjs")

test("documents.revealInFileManager highlights saved file, falls back to directory, and reports unsaved tabs", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bpstudio-reveal-"))
  try {
    const bpFile = path.join(dir, "sample.blueprint.json")
    const doc = {
      formatVersion: 1,
      name: "示例蓝图",
      variables: [],
      nodes: [{ id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {}, custom: [] }],
      edges: [],
    }
    await fs.writeFile(bpFile, JSON.stringify(doc, null, 2), "utf8")

    const documents = createDocuments({
      file: path.join(dir, "locations.json"),
      registry: createRegistry(),
      openDialog: async () => ({ canceled: true }),
      saveDialog: async () => ({ canceled: true }),
    })

    // 1. Unsaved tab without file or workspace
    const unsavedTabId = randomUUID()
    const unsavedRes = await documents.revealInFileManager(unsavedTabId, {
      showItemInFolder() { throw new Error("should not call") },
      openPath: async () => { throw new Error("should not call") },
    })
    assert.equal(unsavedRes.ok, false)
    assert.match(unsavedRes.message, /尚未保存/)

    // 2. Opened blueprint file -> calls showItemInFolder with canonical path
    const tabId = randomUUID()
    const opened = await documents.openPath(tabId, bpFile)
    let shownPath = null
    const fileRes = await documents.revealInFileManager(opened.tabId, {
      showItemInFolder(target) { shownPath = target },
      openPath: async () => "",
    })
    assert.equal(fileRes.ok, true)
    assert.equal(fileRes.kind, "file")
    assert.equal(shownPath, opened.file)

    // 3. File deleted externally while parent/workspace directory still exists -> falls back to openPath
    await fs.rm(bpFile)
    let openedDir = null
    const dirRes = await documents.revealInFileManager(opened.tabId, {
      showItemInFolder() { throw new Error("file is gone") },
      openPath: async (target) => { openedDir = target; return "" },
    })
    assert.equal(dirRes.ok, true)
    assert.equal(dirRes.kind, "directory")
    assert.equal(openedDir, opened.workspace)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
