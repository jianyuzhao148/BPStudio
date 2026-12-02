"use strict"
const { asRecord, own } = require("../sdk/node.cjs")

function importRules(registry) {
  const extensions = new Map()
  const matchJson = []
  let fallback
  for (const spec of registry.nodes.values()) {
    const rule = spec.fileImport
    if (!rule) continue
    const entry = { typeId: spec.id, field: rule.field }
    if (rule.fallback && !fallback) fallback = entry
    if (rule.matchJson) matchJson.push({ typeId: spec.id, match: rule.matchJson })
    for (const extension of rule.extensions ?? []) {
      if (!extensions.has(extension)) extensions.set(extension, entry)
    }
  }
  return { extensions, matchJson, fallback }
}

function matchJsonFile(matchers, payload, name) {
  for (const { typeId, match } of matchers) {
    const node = match(payload, name)
    if (node) return { ...node, typeId }
  }
}

async function importFiles(files, registry, { openBlueprint, registerFile }) {
  const result = { projects: [], nodes: [], errors: [] }
  const { extensions, matchJson, fallback } = importRules(registry)
  for (const file of files) {
    try {
      if (file.error) throw new Error(file.error)
      const name = file.name
      const lower = name.toLowerCase()
      const blueprintName = lower.endsWith(".blueprint.json")
      if (lower.endsWith(".json")) {
        const text = (await file.text()).replace(/^\uFEFF/, "")
        let payload
        try { payload = JSON.parse(text) }
        catch (error) { if (blueprintName) throw new Error("蓝图 JSON 格式错误：" + error.message) }
        if (blueprintName || (asRecord(payload) && own(payload, "formatVersion") && (own(payload, "nodes") || own(payload, "edges")))) {
          result.projects.push(await openBlueprint(file, text, payload))
          continue
        }
        const matched = matchJsonFile(matchJson, payload, name)
        if (matched) {
          result.nodes.push(matched)
          continue
        }
      }
      const ending = /\.([^.]+)$/.exec(lower)?.[1]
      const rule = extensions.get(ending) ?? fallback
      if (!rule) throw new Error("找不到此文件类型的节点")
      const reference = await registerFile(file)
      result.nodes.push({ typeId: rule.typeId, config: { [rule.field]: reference } })
    } catch (error) {
      result.errors.push({ name: file.name, message: error.message })
    }
  }
  return result
}

module.exports = { importFiles }
