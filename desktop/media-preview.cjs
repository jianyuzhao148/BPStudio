"use strict"
const fs = require("node:fs/promises")
const path = require("node:path")
const { isInsideDir } = require("../sdk/exec-safety.cjs")

function registeredFileByName(filePath, importedFiles) {
  if (filePath === "." || filePath === ".." || /[\\/:]/.test(filePath)) return null
  const names = importedFiles.filter((file) => path.basename(file) === filePath)
  return names.length === 1 ? names[0] : null
}

async function readPreviewBytes(filePath, { workspace, importedFiles = [] }, artifactRoot, maxMb, allowRegisteredNames = false) {
  if (typeof filePath !== "string" || !filePath.trim()) return null
  const absolute = path.isAbsolute(filePath)
  const base = workspace ? await fs.realpath(workspace).catch(() => null) : null
  const resolvedArtifactRoot = artifactRoot
    ? await fs.realpath(artifactRoot).catch(() => path.resolve(artifactRoot))
    : null
  const requested = absolute ? filePath : base && path.resolve(base, filePath)
  let target = requested && await fs.realpath(requested).catch(() => null)
  const registered = !target && !absolute && allowRegisteredNames && registeredFileByName(filePath, importedFiles)
  if (registered) {
    const resolved = await fs.realpath(registered).catch(() => null)
    if (resolved === registered) target = resolved
  }
  if (!target) return null
  const inWorkspace = base && isInsideDir(base, target)
  const fileGranted = absolute && (importedFiles.includes(target) || (resolvedArtifactRoot && isInsideDir(resolvedArtifactRoot, target)))
  if (!inWorkspace && !fileGranted && target !== registered) return null
  const stat = await fs.stat(target).catch(() => null)
  if (!stat?.isFile() || stat.size > maxMb * 1024 * 1024) return null
  return { target, bytes: await fs.readFile(target) }
}

module.exports = { readPreviewBytes }
