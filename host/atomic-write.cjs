"use strict"
const fs = require("node:fs/promises")
const path = require("node:path")
const { randomUUID } = require("node:crypto")

async function atomicWriteFile(filePath, data, { encoding, prefix = ".bpstudio-", signal } = {}) {
  signal?.throwIfAborted()
  const resolved = path.resolve(filePath)
  const dir = path.dirname(resolved)
  await fs.mkdir(dir, { recursive: true })
  const temp = path.join(dir, prefix + randomUUID() + ".tmp")
  let renamed = false
  try {
    const opts = { flag: "wx", ...(signal ? { signal } : {}) }
    if (encoding) opts.encoding = encoding
    await fs.writeFile(temp, data, opts)
    signal?.throwIfAborted()
    await fs.rename(temp, resolved)
    renamed = true
  } finally {
    if (!renamed) await fs.rm(temp, { force: true }).catch(() => {})
  }
}

module.exports = { atomicWriteFile }
