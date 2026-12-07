"use strict"
const fs = require("node:fs/promises")
const path = require("node:path")
const { randomUUID } = require("node:crypto")
const { importFiles } = require("../host/file-import.cjs")

function importLocalFiles(tabId, selections, registry, documents, options = {}) {
  documents.location(tabId)
  const files = selections.map(({ filename, name }) => {
    if (typeof filename !== "string" || !path.isAbsolute(filename)) {
      return { name, error: "无法读取此文件，请从系统文件管理器拖入" }
    }
    return { name: path.basename(filename), filename, text: () => fs.readFile(filename, "utf8") }
  })
  return importFiles(files, registry, {
    openBlueprint: (file, text, payload) => documents.openPath(randomUUID(), file.filename, text, payload),
    registerFile: (file) => documents.registerFile(tabId, file.filename),
    target: options?.target ?? null,
  })
}

module.exports = { importLocalFiles }
