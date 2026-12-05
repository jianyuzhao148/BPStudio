"use strict"
const fs = require("node:fs")
const path = require("node:path")
const {
  SDK_VERSION,
  ENGINE_VERSION,
  validateManifest,
  validatePluginDefinition,
  createPluginSdk,
} = require("../sdk/plugin.cjs")
const { isInsideDir } = require("../sdk/exec-safety.cjs")
const { SERVICE_PERMISSION_MAP } = require("../core/permissions.cjs")

function resolveRealInside(root, target) {
  let realRoot
  try { realRoot = fs.realpathSync(root) } catch { return { ok: false, realRoot: root, realTarget: target } }
  let realTarget
  try { realTarget = fs.realpathSync(target) } catch { realTarget = path.resolve(root, target) }
  return { ok: isInsideDir(realRoot, realTarget), realRoot, realTarget }
}

function resolveDirs(dirs = []) {
  return [...new Set((Array.isArray(dirs) ? dirs : [dirs]).filter((d) => typeof d === "string" && d.trim()).map((d) => path.resolve(d)))]
}

function discoverExternalPlugins(dirs = [], options = {}) {
  const {
    strict = false,
    sdkVersion = SDK_VERSION,
    engineVersion = ENGINE_VERSION,
    target = "desktop",
  } = options
  const discovered = []
  const errors = []
  const seenRoots = new Set()
  const inspectPluginRoot = (pluginRoot, fallbackId) => {
    if (seenRoots.has(pluginRoot)) return
    const manifestPath = path.join(pluginRoot, "manifest.json")
    if (!fs.existsSync(manifestPath)) return
    seenRoots.add(pluginRoot)
    try {
      const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, ""))
      const checked = validateManifest(raw, {
        strict,
        sdkVersion,
        engineVersion,
        fallbackId,
      })
      if (!checked.ok) {
        throw new Error(checked.errors.join("；"))
      }
      const entryFile = path.resolve(pluginRoot, checked.normalized.entry)
      if (!isInsideDir(pluginRoot, entryFile)) {
        throw new Error("插件入口超出插件目录范围")
      }
      if (!fs.existsSync(entryFile)) {
        throw new Error("找不到插件入口文件：" + checked.normalized.entry)
      }
      const realCheck = resolveRealInside(pluginRoot, entryFile)
      if (!realCheck.ok) {
        throw new Error("插件入口符号链接超出插件目录范围")
      }
      const compatibleTarget = !target || checked.normalized.targets.includes(target)
      discovered.push({
        ...checked.normalized,
        dir: realCheck.realRoot,
        entryFile: realCheck.realTarget,
        warnings: checked.warnings,
        compatibleTarget,
      })
    } catch (error) {
      errors.push({ dir: pluginRoot, pluginId: fallbackId, message: error.message })
    }
  }
  for (const dir of resolveDirs(dirs)) {
    if (!fs.existsSync(dir)) continue
    if (fs.existsSync(path.join(dir, "manifest.json"))) {
      inspectPluginRoot(dir, path.basename(dir))
      continue
    }
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      inspectPluginRoot(path.join(dir, entry.name), entry.name)
    }
  }
  return { discovered, errors }
}

function clearPluginRequireCache(pluginRoot) {
  let realRoot = pluginRoot
  try { realRoot = fs.realpathSync(pluginRoot) } catch {}
  for (const key of Object.keys(require.cache)) {
    if (isInsideDir(pluginRoot, key) || isInsideDir(realRoot, key)) delete require.cache[key]
  }
}

function resolveExportedPlugins(mod, sdk) {
  const value = typeof mod === "function"
    ? mod(sdk)
    : (typeof mod?.setup === "function" ? mod.setup(sdk) : mod)
  if (Array.isArray(value)) return value
  if (value?.plugin) return [value.plugin]
  return value ? [value] : []
}

function loadExternalPlugins(dirs = [], options = {}) {
  const {
    strict = false,
    sdkVersion = SDK_VERSION,
    engineVersion = ENGINE_VERSION,
    target = "desktop",
    trustPolicy = null,
    reload = false,
  } = options
  const { discovered, errors } = discoverExternalPlugins(dirs, { strict, sdkVersion, engineVersion, target })
  const loaded = []
  const entries = []
  const sdk = createPluginSdk()
  const allowExternal = trustPolicy ? Boolean(trustPolicy.allowExternal) : true
  const trustedIds = new Set(Array.isArray(trustPolicy?.trustedIds) ? trustPolicy.trustedIds : [])
  const disabledIds = new Set(Array.isArray(trustPolicy?.disabledIds) ? trustPolicy.disabledIds : [])

  for (const item of discovered) {
    if (!item.compatibleTarget) {
      entries.push({ ...item, status: "incompatible-target", error: "当前运行端（" + target + "）不在插件 targets 范围内" })
      continue
    }
    if (trustPolicy && disabledIds.has(item.id)) {
      entries.push({ ...item, status: "disabled", error: "" })
      continue
    }
    if (trustPolicy && !allowExternal && !trustedIds.has(item.id)) {
      entries.push({ ...item, status: "untrusted", error: "" })
      continue
    }
    try {
      const audit = auditPluginSource(item.dir, item)
      if (audit.errors.length) throw new Error(audit.errors.join("；"))
      if (reload) clearPluginRequireCache(item.dir)
      const mod = require(item.entryFile)
      const rawPlugins = resolveExportedPlugins(mod, sdk)
      if (!rawPlugins.length) throw new Error("插件入口未导出任何有效插件对象")
      const accepted = []
      const nodeIds = []
      const typeIds = []
      for (const plugin of rawPlugins) {
        const checked = validatePluginDefinition(plugin, item, { strict, allowReserved: false })
        if (!checked.ok) throw new Error(checked.errors.join("；"))
        const meta = {
          id: item.id,
          name: item.name,
          version: item.version,
          source: "external",
          tier: "community",
          namespace: item.namespace,
          description: item.description,
          author: item.author,
          repository: item.repository,
          homepage: item.homepage,
          permissions: [...item.permissions],
          targets: [...item.targets],
          dir: item.dir,
        }
        accepted.push({ ...plugin, meta })
        for (const n of plugin.nodes ?? []) nodeIds.push(n.id)
        for (const t of plugin.types ?? []) typeIds.push(t.id)
      }
      loaded.push(...accepted)
      entries.push({ ...item, status: "loaded", nodeIds, typeIds, error: "" })
    } catch (error) {
      errors.push({ dir: item.dir, pluginId: item.id, name: item.name, message: error.message })
      entries.push({ ...item, status: "error", nodeIds: [], typeIds: [], error: error.message })
    }
  }
  return { plugins: loaded, errors, entries }
}

function collectSourceFiles(rootDir, maxFiles = 100) {
  const files = []
  const stack = [rootDir]
  while (stack.length && files.length < maxFiles) {
    const current = stack.pop()
    let entries
    try { entries = fs.readdirSync(current, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git") continue
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (/\.(?:c|m)?js$/i.test(entry.name)) files.push(full)
    }
  }
  return files
}

function auditPluginSource(pluginRoot, manifest) {
  const errors = []
  const warnings = []
  const perms = new Set(manifest?.permissions ?? [])
  const targetsWeb = Array.isArray(manifest?.targets) && manifest.targets.includes("web")
  for (const file of collectSourceFiles(pluginRoot)) {
    let stat
    try { stat = fs.statSync(file) } catch { continue }
    if (stat.size > 512 * 1024) continue
    const code = fs.readFileSync(file, "utf8")
    const rel = path.relative(pluginRoot, file)
    if (/\beval\s*\(|\bnew\s+Function\s*\(/.test(code)) {
      errors.push(rel + "：检测到 eval 或 new Function 动态执行代码")
    }
    if (/require\(\s*["']electron["']\s*\)|from\s+["']electron["']/.test(code)) {
      errors.push(rel + "：外部插件禁止直接导入 electron 主进程 API")
    }
    if (targetsWeb && /(?:require\(\s*["']node:|from\s+["']node:)/.test(code)) {
      errors.push(rel + '：manifest.targets 包含 "web"，禁止导入 node:* 内置模块')
    }
    if (/require\(\s*["'](?:node:)?child_process["']\s*\)|from\s+["'](?:node:)?child_process["']/.test(code) && !perms.has("exec")) {
      errors.push(rel + '：使用了 child_process，但 manifest.permissions 未声明 "exec"')
    }
    const servicePropsByPerm = { exec: [], ai: [], network: [], fs: [] }
    for (const [svcProp, perm] of Object.entries(SERVICE_PERMISSION_MAP)) {
      if (servicePropsByPerm[perm]) servicePropsByPerm[perm].push(svcProp)
    }
    const usesServicePerm = (perm) => {
      const props = servicePropsByPerm[perm]
      if (!props?.length) return false
      return new RegExp("\\bctx\\.services\\.(?:" + props.join("|") + ")\\b").test(code)
    }
    if (usesServicePerm("exec") && !perms.has("exec")) {
      errors.push(rel + '：调用了本地命令/脚本服务，但 manifest.permissions 未声明 "exec"')
    }
    if (usesServicePerm("ai") && !perms.has("ai")) {
      errors.push(rel + '：调用了 AI Agent 服务，但 manifest.permissions 未声明 "ai"')
    }
    if (usesServicePerm("network") && !perms.has("network")) {
      warnings.push(rel + '：调用了 HTTP 网络服务，建议在 manifest.permissions 中声明 "network"')
    }
    if (usesServicePerm("fs") && !perms.has("fs")) {
      warnings.push(rel + '：调用了文件读写服务，建议在 manifest.permissions 中声明 "fs"')
    }
    if (/require\(\s*["'](?:node:)?fs(?:\/promises)?["']\s*\)|from\s+["'](?:node:)?fs(?:\/promises)?["']/.test(code) && !perms.has("fs")) {
      warnings.push(rel + '：使用了文件系统模块，建议在 manifest.permissions 中声明 "fs"')
    }
    if (/(?:require\(\s*["'](?:node:)?https?["']\s*\)|\bfetch\s*\()/.test(code) && !perms.has("network")) {
      warnings.push(rel + '：包含网络请求，建议在 manifest.permissions 中声明 "network"')
    }
    if (/\bprocess\.env\b/.test(code)) {
      warnings.push(rel + "：读取了 process.env，请确保不会收集或外传用户环境变量")
    }
  }
  return { errors, warnings }
}

function verifyExternalPlugin(pluginDir, options = {}) {
  const { createRegistry } = require("./bootstrap.cjs")
  const root = path.resolve(pluginDir)
  const manifestPath = path.join(root, "manifest.json")
  const errors = []
  const warnings = []
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    return { ok: false, pluginDir: root, manifest: null, nodeIds: [], typeIds: [], errors: ["插件目录不存在：" + root], warnings }
  }
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, pluginDir: root, manifest: null, nodeIds: [], typeIds: [], errors: ["插件目录缺少 manifest.json"], warnings }
  }
  let rawManifest
  try {
    rawManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, ""))
  } catch (error) {
    return { ok: false, pluginDir: root, manifest: null, nodeIds: [], typeIds: [], errors: ["manifest.json 解析失败：" + error.message], warnings }
  }
  const checkedManifest = validateManifest(rawManifest, {
    strict: true,
    sdkVersion: options.sdkVersion ?? SDK_VERSION,
    engineVersion: options.engineVersion ?? ENGINE_VERSION,
  })
  errors.push(...checkedManifest.errors)
  warnings.push(...checkedManifest.warnings)
  const manifest = checkedManifest.normalized
  if (!manifest?.entry) {
    return { ok: false, pluginDir: root, manifest, nodeIds: [], typeIds: [], errors, warnings }
  }
  const entryFile = path.resolve(root, manifest.entry)
  if (!isInsideDir(root, entryFile)) {
    errors.push("插件入口超出插件目录范围：" + manifest.entry)
    return { ok: false, pluginDir: root, manifest, nodeIds: [], typeIds: [], errors, warnings }
  }
  if (!fs.existsSync(entryFile)) {
    errors.push("找不到插件入口文件：" + manifest.entry)
    return { ok: false, pluginDir: root, manifest, nodeIds: [], typeIds: [], errors, warnings }
  }
  const realCheck = resolveRealInside(root, entryFile)
  if (!realCheck.ok) {
    errors.push("插件入口符号链接超出插件目录范围：" + manifest.entry)
    return { ok: false, pluginDir: root, manifest, nodeIds: [], typeIds: [], errors, warnings }
  }
  const audit = auditPluginSource(realCheck.realRoot, manifest)
  errors.push(...audit.errors)
  warnings.push(...audit.warnings)
  if (audit.errors.length) {
    return { ok: false, pluginDir: realCheck.realRoot, manifest, nodeIds: [], typeIds: [], errors, warnings }
  }

  let loadedPlugins = []
  const nodeIds = []
  const typeIds = []
  try {
    clearPluginRequireCache(realCheck.realRoot)
    const mod = require(realCheck.realTarget)
    const rawPlugins = resolveExportedPlugins(mod, createPluginSdk())
    if (!rawPlugins.length) {
      errors.push("插件入口未导出任何插件定义")
    } else {
      for (const plugin of rawPlugins) {
        const checkedDef = validatePluginDefinition(plugin, manifest, { strict: true, allowReserved: false })
        errors.push(...checkedDef.errors)
        warnings.push(...checkedDef.warnings)
        const meta = { ...manifest, source: "external", tier: "community", dir: root }
        loadedPlugins.push({ ...plugin, meta })
        for (const n of plugin.nodes ?? []) nodeIds.push(n.id)
        for (const t of plugin.types ?? []) typeIds.push(t.id)
      }
    }
  } catch (error) {
    errors.push("加载插件入口失败：" + error.message)
  }

  if (loadedPlugins.length && errors.length === 0) {
    try {
      const reg = createRegistry(loadedPlugins, { isolateExternal: false })
      structuredClone(reg.catalog())
    } catch (error) {
      errors.push("注册表装配校验失败：" + error.message)
    }
  }
  return {
    ok: errors.length === 0,
    pluginDir: root,
    manifest,
    nodeIds,
    typeIds,
    errors,
    warnings,
  }
}

module.exports = {
  discoverExternalPlugins,
  loadExternalPlugins,
  auditPluginSource,
  verifyExternalPlugin,
}
