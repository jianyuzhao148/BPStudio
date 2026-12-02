"use strict"
const fs = require("node:fs")
const path = require("node:path")

function insideDir(root, target) {
  const rel = path.relative(root, target)
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)
}

function loadExternalPlugins(dirs = []) {
  const loaded = []
  const errors = []
  for (const dir of dirs) {
    if (!dir || !fs.existsSync(dir)) continue
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const pluginRoot = path.join(dir, entry.name)
      const manifestPath = path.join(pluginRoot, "manifest.json")
      if (!fs.existsSync(manifestPath)) continue
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
        if (!manifest || typeof manifest.entry !== "string" || !manifest.entry.trim()) {
          throw new Error("manifest.json 缺少有效的 entry 字段")
        }
        const entryFile = path.resolve(pluginRoot, manifest.entry)
        if (!insideDir(pluginRoot, entryFile)) {
          throw new Error("插件入口超出插件目录范围")
        }
        const mod = require(entryFile)
        const plugins = Array.isArray(mod) ? mod : mod?.plugin ? [mod.plugin] : [mod]
        for (const plugin of plugins) {
          if (plugin && typeof plugin.group === "string" && Array.isArray(plugin.nodes)) {
            loaded.push(plugin)
          }
        }
      } catch (error) {
        errors.push({ dir: pluginRoot, message: error.message })
      }
    }
  }
  return { plugins: loaded, errors }
}

module.exports = { loadExternalPlugins }
