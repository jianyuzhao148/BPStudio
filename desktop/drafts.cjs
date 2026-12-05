"use strict"
const fs = require("node:fs/promises")
const { atomicWriteFile } = require("../host/atomic-write.cjs")

function createDraftStore({ file }) {
  let writes = Promise.resolve()

  async function load() {
    try {
      const parsed = JSON.parse(await fs.readFile(file, "utf8"))
      return parsed && typeof parsed === "object" ? parsed : null
    } catch (error) {
      if (error.code !== "ENOENT") console.warn("无法读取会话草稿：", error.message)
      return null
    }
  }

  function save(payload) {
    if (!payload || typeof payload !== "object" || !Array.isArray(payload.tabs)) {
      throw new Error("会话草稿格式无效")
    }
    const text = JSON.stringify(payload)
    writes = writes.then(() => atomicWriteFile(file, text, { prefix: ".drafts-" })).catch((error) => {
      console.warn("无法保存会话草稿：", error.message)
    })
    return writes.then(() => true)
  }

  return { load, save }
}

module.exports = { createDraftStore }
