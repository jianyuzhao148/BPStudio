"use strict"
const { compileBlueprintScript } = require("../sdk/bp-script.cjs")

function normalizeExtension(ext) {
  return String(ext ?? "").trim().toLowerCase().replace(/^\./, "")
}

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
    for (const rawExt of rule.extensions ?? []) {
      const extension = normalizeExtension(rawExt)
      if (extension && !extensions.has(extension)) extensions.set(extension, entry)
    }
  }
  return { extensions, matchJson, fallback }
}

function targetImportRules(spec, excludedFields = new Set()) {
  if (!spec || typeof spec !== "object") return null
  const matchJson = typeof spec.fileImport?.matchJson === "function" ? spec.fileImport.matchJson : null
  const byField = new Map()
  const addExtensions = (fieldId, list) => {
    if (typeof fieldId !== "string" || !fieldId || excludedFields.has(fieldId)) return
    if (!Array.isArray(list) || !list.length) return
    let set = byField.get(fieldId)
    if (!set) {
      set = new Set()
      byField.set(fieldId, set)
    }
    for (const rawExt of list) {
      const ext = normalizeExtension(rawExt)
      if (ext) set.add(ext)
    }
  }
  if (spec.fileImport?.field && Array.isArray(spec.fileImport.extensions)) {
    addExtensions(spec.fileImport.field, spec.fileImport.extensions)
  }
  for (const field of spec.fields ?? []) {
    if (field?.editor === "file" && Array.isArray(field.extensions)) {
      addExtensions(field.id, field.extensions)
    }
  }
  const extensionFields = [...byField.entries()]
    .filter(([, set]) => set.size > 0)
    .map(([field, extensions]) => ({ field, extensions }))
  const fallbackField = spec.fileImport?.fallback === true
    && typeof spec.fileImport.field === "string"
    && spec.fileImport.field
    && !excludedFields.has(spec.fileImport.field)
    ? spec.fileImport.field
    : null
  if (!matchJson && !extensionFields.length && !fallbackField) return null
  return { matchJson, extensionFields, fallbackField }
}

async function matchJsonFile(matchers, payload, name) {
  for (const { typeId, match } of matchers) {
    const node = await match(payload, name)
    if (node) return { ...node, typeId }
  }
}

async function importFiles(files, registry, { openBlueprint, registerFile, target = null }) {
  const result = { projects: [], nodes: [], errors: [] }
  const { extensions, matchJson, fallback } = importRules(registry)
  const targetTypeId = typeof target?.typeId === "string" ? target.typeId : ""
  const excludedFields = new Set(
    Array.isArray(target?.excludedFields)
      ? target.excludedFields.filter((id) => typeof id === "string" && id)
      : []
  )
  const targetSpec = targetTypeId ? registry.nodes.get(targetTypeId) : null
  const targetRules = targetImportRules(targetSpec, excludedFields)
  const assignedFields = new Set()
  const targetConfig = {}
  let appliedMatchJson = false
  let targetName
  let targetCount = 0

  for (const file of files) {
    try {
      if (file.error) throw new Error(file.error)
      const name = file.name
      const lower = name.toLowerCase()
      if (lower.endsWith(".bp.js")) {
        const source = (await file.text()).replace(/^\uFEFF/, "")
        let compiled
        try {
          compiled = compileBlueprintScript(source, registry, { allowMissingPlugins: true })
        } catch (error) {
          throw new Error("蓝图脚本解析失败：" + error.message)
        }
        result.projects.push(await openBlueprint(file, source, compiled))
        continue
      }
      const ending = /\.([^.]+)$/.exec(lower)?.[1] ?? ""
      let jsonRead = false
      let jsonPayload
      const readJsonPayload = async () => {
        if (!jsonRead) {
          jsonRead = true
          const text = (await file.text()).replace(/^\uFEFF/, "")
          try { jsonPayload = JSON.parse(text) } catch {}
        }
        return jsonPayload
      }

      if (targetRules) {
        if (lower.endsWith(".json") && targetRules.matchJson && !appliedMatchJson) {
          const payload = await readJsonPayload()
          const matched = await targetRules.matchJson(payload, name)
          if (matched) {
            appliedMatchJson = true
            if (matched.config && typeof matched.config === "object") {
              Object.assign(targetConfig, matched.config)
            }
            if (typeof matched.name === "string" && matched.name) targetName = matched.name
            targetCount++
            continue
          }
        }
        const matchedExtField = ending
          ? targetRules.extensionFields.find((entry) => !assignedFields.has(entry.field) && entry.extensions.has(ending))
          : null
        if (matchedExtField) {
          const reference = await registerFile(file)
          assignedFields.add(matchedExtField.field)
          targetConfig[matchedExtField.field] = reference
          targetCount++
          continue
        }
        if (targetRules.fallbackField && !assignedFields.has(targetRules.fallbackField)) {
          const reference = await registerFile(file)
          assignedFields.add(targetRules.fallbackField)
          targetConfig[targetRules.fallbackField] = reference
          targetCount++
          continue
        }
      }

      if (lower.endsWith(".json")) {
        const payload = await readJsonPayload()
        const matched = await matchJsonFile(matchJson, payload, name)
        if (matched) {
          result.nodes.push(matched)
          continue
        }
      }
      const rule = (ending ? extensions.get(ending) : null) ?? fallback
      if (!rule) throw new Error("找不到此文件类型的节点")
      const reference = await registerFile(file)
      result.nodes.push({ typeId: rule.typeId, config: { [rule.field]: reference } })
    } catch (error) {
      result.errors.push({ name: file.name, message: error.message })
    }
  }
  if (targetCount > 0 && targetSpec) {
    result.targetUpdate = {
      typeId: targetSpec.id,
      config: targetConfig,
      ...(targetName ? { name: targetName } : {}),
      count: targetCount,
    }
  }
  return result
}

module.exports = { importFiles, targetImportRules }
