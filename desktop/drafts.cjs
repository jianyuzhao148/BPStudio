"use strict"
const fs = require("node:fs/promises")
const path = require("node:path")
const { randomUUID } = require("node:crypto")

async function atomicWrite(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const temporary = path.join(path.dirname(file), ".drafts-" + randomUUID() + ".tmp")
  try {
    await fs.writeFile(temporary, text, { encoding: "utf8", flag: "wx" })
    await fs.rename(temporary, file)
  } finally {
    await fs.rm(temporary, { force: true })
  }
}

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
    writes = writes.then(() => atomicWrite(file, text)).catch((error) => {
      console.warn("无法保存会话草稿：", error.message)
    })
    return writes.then(() => true)
  }

  return { load, save }
}

module.exports = { createDraftStore }
