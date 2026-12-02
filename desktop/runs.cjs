"use strict"
const fs = require("node:fs/promises")
const path = require("node:path")
const { randomUUID } = require("node:crypto")

const MAX_RUNS = 30

async function atomicWrite(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const temporary = path.join(path.dirname(file), ".runs-" + randomUUID() + ".tmp")
  try {
    await fs.writeFile(temporary, text, { encoding: "utf8", flag: "wx" })
    await fs.rename(temporary, file)
  } finally {
    await fs.rm(temporary, { force: true })
  }
}

function createRunHistoryStore({ file }) {
  let entries = []
  let writes = Promise.resolve()

  async function restore() {
    try {
      const parsed = JSON.parse(await fs.readFile(file, "utf8"))
      entries = Array.isArray(parsed) ? parsed.slice(0, MAX_RUNS) : []
    } catch (error) {
      if (error.code !== "ENOENT") console.warn("无法读取运行历史：", error.message)
      entries = []
    }
  }

  function list() {
    return entries.slice()
  }

  function record(entry) {
    if (!entry || typeof entry !== "object") return Promise.resolve(list())
    entries = [entry, ...entries.filter((item) => item.runId !== entry.runId)].slice(0, MAX_RUNS)
    const text = JSON.stringify(entries, null, 2)
    writes = writes.then(() => atomicWrite(file, text)).catch((error) => {
      console.warn("无法保存运行历史：", error.message)
    })
    return writes.then(() => list())
  }

  return { restore, list, record }
}

module.exports = { createRunHistoryStore }
