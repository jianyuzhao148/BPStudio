"use strict"
const nodeSdk = require("./node.cjs")
const portsSdk = require("./ports.js")
const triggersSdk = require("./triggers.cjs")

const SDK_VERSION = "0.2.0"
const ENGINE_VERSION = "0.1.0"

const RESERVED_NAMESPACES = Object.freeze([
  "flow",
  "trigger",
  "data",
  "file",
  "excel",
  "xml",
  "text",
  "json",
  "debug",
  "net",
  "system",
  "code",
  "ai",
  "subgraph",
])

const RESERVED_NAMESPACE_SET = new Set(RESERVED_NAMESPACES)

const PLUGIN_PERMISSIONS = Object.freeze(["fs", "network", "exec", "ai", "ui"])
const PLUGIN_PERMISSION_SET = new Set(PLUGIN_PERMISSIONS)

const PLUGIN_TARGETS = Object.freeze(["desktop", "web", "cli"])
const PLUGIN_TARGET_SET = new Set(PLUGIN_TARGETS)

const PREVIEW_KINDS = new Set(["sandbox-html", "kv", "table", "model-3d", "sprite-anim", "skeleton-2d"])

const ID_PATTERN = /^[a-z][a-z0-9-]{1,48}(?:\.[a-z][a-z0-9-]{1,48})*$/
const NAMESPACE_PATTERN = /^[a-z][a-z0-9-]{1,32}(?:\.[a-z][a-z0-9-]{1,32})*$/
const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/
const VALID_PORT_ID = /^[\w.-]{1,100}$/

function parseSemver(version) {
  if (typeof version !== "string") return null
  const match = SEMVER_PATTERN.exec(version.trim())
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? "",
  }
}

function isValidSemver(version) {
  return parseSemver(version) !== null
}

function compareSemver(a, b) {
  const left = typeof a === "string" ? parseSemver(a) : a
  const right = typeof b === "string" ? parseSemver(b) : b
  if (!left || !right) return 0
  if (left.major !== right.major) return left.major - right.major
  if (left.minor !== right.minor) return left.minor - right.minor
  if (left.patch !== right.patch) return left.patch - right.patch
  if (!left.prerelease && right.prerelease) return 1
  if (left.prerelease && !right.prerelease) return -1
  return left.prerelease.localeCompare(right.prerelease)
}

function satisfiesComparator(ver, token) {
  const clean = token.trim()
  if (!clean || clean === "*") return true
  const caret = /^\^(.+)$/.exec(clean)
  if (caret) {
    const base = parseSemver(caret[1])
    if (!base) return false
    if (compareSemver(ver, base) < 0) return false
    const upper = base.major > 0
      ? { major: base.major + 1, minor: 0, patch: 0, prerelease: "" }
      : base.minor > 0
        ? { major: 0, minor: base.minor + 1, patch: 0, prerelease: "" }
        : { major: 0, minor: 0, patch: base.patch + 1, prerelease: "" }
    return compareSemver(ver, upper) < 0
  }
  const tilde = /^~(.+)$/.exec(clean)
  if (tilde) {
    const base = parseSemver(tilde[1])
    if (!base) return false
    if (compareSemver(ver, base) < 0) return false
    const upper = { major: base.major, minor: base.minor + 1, patch: 0, prerelease: "" }
    return compareSemver(ver, upper) < 0
  }
  const op = /^(>=|<=|>|<|=)?(.+)$/.exec(clean)
  if (!op) return false
  const base = parseSemver(op[2])
  if (!base) return false
  const cmp = compareSemver(ver, base)
  switch (op[1] || "=") {
    case ">=": return cmp >= 0
    case "<=": return cmp <= 0
    case ">": return cmp > 0
    case "<": return cmp < 0
    default: return cmp === 0
  }
}

function satisfiesSemver(version, range) {
  const parsed = parseSemver(version)
  if (!parsed || typeof range !== "string" || !range.trim()) return false
  return range.split("||").some((branch) => {
    const parts = branch.trim().split(/\s+/).filter(Boolean)
    return parts.length > 0 && parts.every((token) => satisfiesComparator(parsed, token))
  })
}

function isReservedNamespace(namespace) {
  if (typeof namespace !== "string" || !namespace) return false
  const root = namespace.split(".")[0]
  return RESERVED_NAMESPACE_SET.has(root)
}

function validateManifest(raw, options = {}) {
  const {
    strict = false,
    sdkVersion = SDK_VERSION,
    engineVersion = ENGINE_VERSION,
    fallbackId = "",
  } = options
  const errors = []
  const warnings = []
  if (!nodeSdk.asRecord(raw)) {
    return { ok: false, errors: ["manifest.json 必须是 JSON 对象"], warnings, normalized: null }
  }
  if (typeof raw.entry !== "string" || !raw.entry.trim()) {
    errors.push("manifest.json 缺少有效的 entry 字段")
  }
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : (!strict ? fallbackId : "")
  if (!id) {
    errors.push("manifest.json 缺少有效的 id 字段")
  } else if (strict && !ID_PATTERN.test(id)) {
    errors.push("插件 id 格式无效（需小写字母开头，仅含 a-z、0-9、-、.）：" + id)
  }

  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : (!strict ? (id || "未命名扩展") : "")
  if (!name) errors.push("manifest.json 缺少有效的 name 字段")

  let version = typeof raw.version === "string" ? raw.version.trim() : ""
  if (!version) {
    if (strict) errors.push("manifest.json 缺少有效的 SemVer version 字段（如 1.0.0）")
    else {
      version = "0.0.0"
      warnings.push("manifest.json 未声明 version，已按 0.0.0 处理")
    }
  } else if (!isValidSemver(version)) {
    errors.push("插件 version 不是有效的 SemVer 版本号：" + version)
  }

  const declaredNamespace = typeof raw.namespace === "string" ? raw.namespace.trim() : ""
  let namespace = declaredNamespace
  if (declaredNamespace) {
    if (!NAMESPACE_PATTERN.test(declaredNamespace)) {
      errors.push("插件 namespace 格式无效：" + declaredNamespace)
    } else if (isReservedNamespace(declaredNamespace)) {
      errors.push("插件 namespace 不能占用核心保留命名空间：" + declaredNamespace)
    }
  } else if (strict) {
    namespace = id
    if (!namespace || !NAMESPACE_PATTERN.test(namespace)) {
      errors.push("严格校验要求声明合法的 namespace 字段")
    } else if (isReservedNamespace(namespace)) {
      errors.push("插件默认命名空间不能占用核心保留命名空间：" + namespace)
    } else {
      warnings.push("未显式声明 namespace，默认使用插件 id：" + namespace)
    }
  }

  const declaredSdkRange = typeof raw.sdkVersion === "string" ? raw.sdkVersion.trim() : ""
  if (declaredSdkRange) {
    if (!satisfiesSemver(sdkVersion, declaredSdkRange)) {
      errors.push("插件要求 SDK " + declaredSdkRange + "，当前 SDK 为 " + sdkVersion)
    }
  } else if (strict) {
    warnings.push("建议在 manifest.json 中声明 sdkVersion（例如 \"^" + sdkVersion + "\"）")
  }

  const engineRange = typeof raw.engines?.bpStudio === "string" ? raw.engines.bpStudio.trim() : ""
  if (engineRange && !satisfiesSemver(engineVersion, engineRange)) {
    errors.push("插件要求 BP Studio " + engineRange + "，当前版本为 " + engineVersion)
  }

  let permissions = []
  if (raw.permissions !== undefined) {
    if (!Array.isArray(raw.permissions)) {
      errors.push("manifest.json 的 permissions 必须是数组")
    } else {
      for (const perm of raw.permissions) {
        if (typeof perm !== "string" || !PLUGIN_PERMISSION_SET.has(perm)) {
          errors.push("未知权限声明：" + String(perm) + "（允许：" + PLUGIN_PERMISSIONS.join(", ") + "）")
        }
      }
      permissions = [...new Set(raw.permissions.filter((p) => PLUGIN_PERMISSION_SET.has(p)))]
    }
  } else if (strict) {
    warnings.push("建议在 manifest.json 中显式声明 permissions 数组（无额外权限可填 []）")
  }

  let targets = ["desktop", "cli"]
  if (raw.targets !== undefined) {
    if (!Array.isArray(raw.targets) || !raw.targets.length) {
      errors.push("manifest.json 的 targets 必须是非空数组")
    } else {
      for (const target of raw.targets) {
        if (typeof target !== "string" || !PLUGIN_TARGET_SET.has(target)) {
          errors.push("未知运行目标：" + String(target) + "（允许：" + PLUGIN_TARGETS.join(", ") + "）")
        }
      }
      targets = [...new Set(raw.targets.filter((t) => PLUGIN_TARGET_SET.has(t)))]
    }
  }

  const repository = typeof raw.repository === "string"
    ? raw.repository.trim()
    : (typeof raw.repository?.url === "string" ? raw.repository.url.trim() : "")
  if (repository && !/^https?:\/\//i.test(repository)) {
    errors.push("repository 必须是 http:// 或 https:// 地址")
  } else if (strict && !repository) {
    warnings.push("建议在 manifest.json 中声明 repository，便于缺失插件时引导用户安装")
  }

  const homepage = typeof raw.homepage === "string" ? raw.homepage.trim() : ""
  if (homepage && !/^https?:\/\//i.test(homepage)) {
    errors.push("homepage 必须是 http:// 或 https:// 地址")
  }

  const normalized = {
    manifestVersion: Number.isInteger(raw.manifestVersion) ? raw.manifestVersion : 1,
    id: id || "unknown",
    name: name || id || "未命名扩展",
    version,
    description: typeof raw.description === "string" ? raw.description.trim() : "",
    author: typeof raw.author === "string" ? raw.author.trim() : "",
    license: typeof raw.license === "string" ? raw.license.trim() : "",
    entry: typeof raw.entry === "string" ? raw.entry.trim() : "",
    namespace: namespace || "",
    namespaceEnforced: Boolean(declaredNamespace || strict),
    sdkVersion: declaredSdkRange,
    engineRange,
    permissions,
    targets,
    repository,
    homepage,
  }
  return { ok: errors.length === 0, errors, warnings, normalized }
}

const AUDIT_TIERS = new Set(["side-effect", "cost", "gate", "pure"])
const RESERVED_SCRIPT_METHODS = new Set([
  "node", "pure", "call", "draft", "wire", "branch", "onTrigger",
  "forEach", "forRange", "parallel", "retry", "transform", "break",
])
const VALID_SCRIPT_ALIAS = /^[A-Za-z_$][A-Za-z0-9_$]{0,48}$/

function validateAuditContract(audit, nodeId) {
  if (audit === undefined || audit === null) return []
  const errors = []
  if (!nodeSdk.asRecord(audit)) return ["节点 " + nodeId + " 的 audit 必须是对象"]
  if (typeof audit.tier !== "string" || !AUDIT_TIERS.has(audit.tier)) {
    errors.push("节点 " + nodeId + " 的 audit.tier 无效（允许：" + [...AUDIT_TIERS].join(", ") + "）")
  }
  if (typeof audit.label !== "string" || !audit.label.trim()) {
    errors.push("节点 " + nodeId + " 的 audit.label 必须是非空字符串")
  }
  if (audit.inlineable !== undefined && typeof audit.inlineable !== "boolean") {
    errors.push("节点 " + nodeId + " 的 audit.inlineable 必须是布尔值")
  }
  if (audit.byConfig !== undefined) {
    if (!nodeSdk.asRecord(audit.byConfig) || typeof audit.byConfig.field !== "string" || !audit.byConfig.field.trim()
        || !nodeSdk.asRecord(audit.byConfig.map)) {
      errors.push("节点 " + nodeId + " 的 audit.byConfig 必须包含 field 字符串与 map 对象")
    } else {
      for (const [k, entry] of Object.entries(audit.byConfig.map)) {
        if (!nodeSdk.asRecord(entry)) {
          errors.push("节点 " + nodeId + " 的 audit.byConfig.map[" + k + "] 必须是对象")
          continue
        }
        if (entry.tier !== undefined && !AUDIT_TIERS.has(entry.tier)) {
          errors.push("节点 " + nodeId + " 的 audit.byConfig.map[" + k + "].tier 无效：" + String(entry.tier))
        }
        if (entry.label !== undefined && (typeof entry.label !== "string" || !entry.label.trim())) {
          errors.push("节点 " + nodeId + " 的 audit.byConfig.map[" + k + "].label 必须是非空字符串")
        }
        if (entry.inlineable !== undefined && typeof entry.inlineable !== "boolean") {
          errors.push("节点 " + nodeId + " 的 audit.byConfig.map[" + k + "].inlineable 必须是布尔值")
        }
      }
    }
  }
  return errors
}

function validateScriptContract(script, nodeId, { allowReserved = false } = {}) {
  if (script === undefined || script === null) return []
  const errors = []
  if (!nodeSdk.asRecord(script)) return ["节点 " + nodeId + " 的 script 必须是对象"]
  const checkAlias = (alias, fieldName) => {
    if (typeof alias !== "string" || !VALID_SCRIPT_ALIAS.test(alias)) {
      errors.push("节点 " + nodeId + " 的 script." + fieldName + " 必须是合法 JS 标识符：" + String(alias))
      return
    }
    if (!allowReserved && RESERVED_SCRIPT_METHODS.has(alias)) {
      errors.push("节点 " + nodeId + " 的 script." + fieldName + " 不能占用保留脚本方法名：" + alias)
    }
  }
  if (script.alias !== undefined) checkAlias(script.alias, "alias")
  if (script.aliases !== undefined) {
    if (!Array.isArray(script.aliases)) {
      errors.push("节点 " + nodeId + " 的 script.aliases 必须是字符串数组")
    } else {
      for (const item of script.aliases) checkAlias(item, "aliases")
    }
  }
  if (script.defaultOutput !== undefined && (typeof script.defaultOutput !== "string" || !VALID_PORT_ID.test(script.defaultOutput))) {
    errors.push("节点 " + nodeId + " 的 script.defaultOutput 必须是有效引脚 ID")
  }
  if (script.paramAliases !== undefined) {
    if (!nodeSdk.asRecord(script.paramAliases)) {
      errors.push("节点 " + nodeId + " 的 script.paramAliases 必须是键值映射对象")
    } else {
      for (const [k, v] of Object.entries(script.paramAliases)) {
        if (!VALID_SCRIPT_ALIAS.test(k) || typeof v !== "string" || !VALID_PORT_ID.test(v)) {
          errors.push("节点 " + nodeId + " 的 script.paramAliases 映射无效：" + k + " -> " + String(v))
        }
      }
    }
  }
  if (script.aliasPresets !== undefined) {
    if (!nodeSdk.asRecord(script.aliasPresets)) {
      errors.push("节点 " + nodeId + " 的 script.aliasPresets 必须是映射对象")
    } else {
      const declaredAliases = new Set([
        ...(typeof script.alias === "string" ? [script.alias] : []),
        ...(Array.isArray(script.aliases) ? script.aliases : []),
      ])
      for (const [aliasKey, preset] of Object.entries(script.aliasPresets)) {
        if (!VALID_SCRIPT_ALIAS.test(aliasKey) || !nodeSdk.asRecord(preset)) {
          errors.push("节点 " + nodeId + " 的 script.aliasPresets[" + aliasKey + "] 无效")
        } else if (declaredAliases.size && !declaredAliases.has(aliasKey)) {
          errors.push("节点 " + nodeId + " 的 script.aliasPresets 引用了未声明的别名：" + aliasKey)
        }
      }
    }
  }
  return errors
}

function validateTriggerContract(trigger, nodeId) {
  if (trigger === undefined || trigger === null) return []
  const errors = []
  if (!nodeSdk.asRecord(trigger) || typeof trigger.kind !== "string" || !trigger.kind.trim()) {
    return ["节点 " + nodeId + " 的 trigger 必须包含非空 kind 字段"]
  }
  if (trigger.queue !== undefined && !["all", "coalesce"].includes(trigger.queue)) {
    errors.push("节点 " + nodeId + " 的 trigger.queue 无效（允许：all, coalesce）")
  }
  if (trigger.concurrency !== undefined && !triggersSdk.TRIGGER_CONCURRENCY_MODES.includes(trigger.concurrency)) {
    errors.push("节点 " + nodeId + " 的 trigger.concurrency 无效（允许：" + triggersSdk.TRIGGER_CONCURRENCY_MODES.join(", ") + "）")
  }
  if (trigger.maxConcurrency !== undefined) {
    const n = Number(trigger.maxConcurrency)
    if (!Number.isInteger(n) || n < 1 || n > triggersSdk.MAX_TRIGGER_CONCURRENCY) {
      errors.push("节点 " + nodeId + " 的 trigger.maxConcurrency 需为 1~" + triggersSdk.MAX_TRIGGER_CONCURRENCY + " 的整数")
    }
  }
  if (trigger.groupKeyField !== undefined && (typeof trigger.groupKeyField !== "string" || !trigger.groupKeyField.trim())) {
    errors.push("节点 " + nodeId + " 的 trigger.groupKeyField 必须是非空字符串")
  }
  return errors
}

function validatePreviewContract(preview, nodeId) {
  if (preview === undefined || preview === null) return []
  const errors = []
  if (!nodeSdk.asRecord(preview) || typeof preview.kind !== "string" || !PREVIEW_KINDS.has(preview.kind)) {
    errors.push("节点 " + nodeId + " 的 preview.kind 无效（支持：" + [...PREVIEW_KINDS].join(", ") + "）")
    return errors
  }
  if (preview.height !== undefined && (!Number.isFinite(preview.height) || preview.height < 40 || preview.height > 640)) {
    errors.push("节点 " + nodeId + " 的 preview.height 需在 40~640 之间")
  }
  return errors
}

function validateSettingsSchema(settings) {
  if (settings === undefined) return []
  const errors = []
  if (!Array.isArray(settings)) {
    return ["插件 settings 必须是字段定义数组"]
  }
  const seen = new Set()
  for (const item of settings) {
    if (!nodeSdk.asRecord(item) || !VALID_PORT_ID.test(item.id) || seen.has(item.id)) {
      errors.push("插件配置项声明无效或重复：" + String(item?.id ?? "?"))
      continue
    }
    seen.add(item.id)
    if (typeof item.label !== "string" || !item.label.trim()) {
      errors.push("插件配置项缺少 label：" + item.id)
    }
    if (item.secret !== undefined && typeof item.secret !== "boolean") {
      errors.push("插件配置项 secret 必须是布尔值：" + item.id)
    }
  }
  return errors
}

function validateProbesSchema(probes) {
  if (probes === undefined) return []
  const errors = []
  if (!Array.isArray(probes)) {
    return ["插件 probes 必须是探测项数组"]
  }
  const seen = new Set()
  for (const item of probes) {
    if (!nodeSdk.asRecord(item) || !VALID_PORT_ID.test(item.id) || seen.has(item.id)) {
      errors.push("插件探测项声明无效或重复：" + String(item?.id ?? "?"))
      continue
    }
    seen.add(item.id)
    if (typeof item.label !== "string" || !item.label.trim()) {
      errors.push("插件探测项缺少 label：" + item.id)
    }
    if (typeof item.run !== "function") {
      errors.push("插件探测项缺少 run 函数：" + item.id)
    }
  }
  return errors
}

function validatePluginDefinition(plugin, manifest, options = {}) {
  const { strict = false, allowReserved = false } = options
  const errors = []
  const warnings = []
  if (!nodeSdk.asRecord(plugin) || typeof plugin.group !== "string" || !plugin.group.trim() || !Array.isArray(plugin.nodes)) {
    return { ok: false, errors: ["插件导出必须包含 group（字符串）与 nodes（数组）"], warnings }
  }
  errors.push(...validateSettingsSchema(plugin.settings))
  errors.push(...validateProbesSchema(plugin.probes))
  if (plugin.triggers !== undefined) {
    if (!nodeSdk.asRecord(plugin.triggers)) {
      errors.push("插件 triggers 必须是触发器驱动映射对象")
    } else {
      for (const [kind, handler] of Object.entries(plugin.triggers)) {
        if (!VALID_PORT_ID.test(kind) || typeof handler !== "function") {
          errors.push("插件触发器驱动无效：" + String(kind))
        }
      }
    }
  }
  const ns = manifest?.namespace || ""
  const enforceNs = Boolean(ns && (manifest?.namespaceEnforced || strict))
  const seenTypes = new Set()
  for (const type of plugin.types ?? []) {
    if (!nodeSdk.asRecord(type) || typeof type.id !== "string" || !type.id.trim()) {
      errors.push("插件声明了缺少 id 的自定义类型")
      continue
    }
    if (seenTypes.has(type.id)) errors.push("插件重复声明类型：" + type.id)
    seenTypes.add(type.id)
    if (typeof type.label !== "string" || !type.label.trim()) errors.push("自定义类型缺少 label：" + type.id)
    if (typeof type.slug !== "string" || !/^[a-z0-9-]+$/.test(type.slug)) errors.push("自定义类型 slug 格式无效：" + type.id)
    if (typeof type.color !== "string" || !/^#[a-f0-9]{6}$/i.test(type.color)) errors.push("自定义类型 color 需为 6 位十六进制色值：" + type.id)
    if (typeof type.accepts !== "function") errors.push("自定义类型缺少 accepts(value) 校验函数：" + type.id)
    if (type.editable !== undefined && typeof type.editable !== "boolean") errors.push("自定义类型 editable 必须是布尔值：" + type.id)
    if (type.preview !== undefined && typeof type.preview !== "function") errors.push("自定义类型 preview 必须是函数：" + type.id)
    if (!allowReserved && isReservedNamespace(type.id.toLowerCase())) {
      errors.push("自定义类型不能占用核心保留命名空间：" + type.id)
    }
    if (strict && ns && !type.id.startsWith(ns + ".")) {
      warnings.push("建议自定义类型使用命名空间前缀（" + ns + "." + type.id + "）以避免跨插件冲突")
    }
  }
  const seenNodes = new Set()
  for (const node of plugin.nodes) {
    if (!nodeSdk.asRecord(node) || typeof node.id !== "string" || !node.id.trim()) {
      errors.push("插件包含缺少 id 的节点定义")
      continue
    }
    if (seenNodes.has(node.id)) errors.push("插件重复声明节点：" + node.id)
    seenNodes.add(node.id)
    if (!VALID_PORT_ID.test(node.id)) errors.push("节点 id 格式无效：" + node.id)
    if (!allowReserved && isReservedNamespace(node.id)) {
      errors.push("外部插件节点不能使用核心保留命名空间：" + node.id)
    }
    if (enforceNs && !node.id.startsWith(ns + ".")) {
      errors.push("节点 " + node.id + " 必须以插件命名空间 \"" + ns + ".\" 开头")
    }
    if (typeof node.label !== "string" || !node.label.trim()) errors.push("节点缺少 label：" + node.id)
    if (typeof node.run !== "function" || !["pure", "action", "control"].includes(node.mode)) {
      errors.push("节点缺少有效 mode 或 run 函数：" + node.id)
    }
    if (node.diagnose !== undefined && typeof node.diagnose !== "function") {
      errors.push("节点 diagnose 必须是函数：" + node.id)
    }
    if (node.color !== undefined && (typeof node.color !== "string" || !/^#[a-f0-9]{6}$/i.test(node.color))) {
      errors.push("节点 color 需为 6 位十六进制色值：" + node.id)
    }
    for (const side of ["inputs", "outputs"]) {
      const pinIds = new Set()
      for (const port of node[side] ?? []) {
        if (!nodeSdk.asRecord(port) || !VALID_PORT_ID.test(port.id) || pinIds.has(port.id) || typeof port.label !== "string" || typeof port.type !== "string" || !port.type) {
          errors.push("节点引脚声明无效：" + node.id + "." + String(port?.id ?? "?"))
        }
        pinIds.add(port?.id)
      }
    }
    errors.push(...validatePreviewContract(node.preview, node.id))
    errors.push(...validateAuditContract(node.audit, node.id))
    errors.push(...validateScriptContract(node.script, node.id, { allowReserved }))
    errors.push(...validateTriggerContract(node.trigger, node.id))
  }
  return { ok: errors.length === 0, errors, warnings }
}

function definePlugin(spec) {
  if (!nodeSdk.asRecord(spec)) throw new Error("definePlugin 需要传入插件定义对象")
  return {
    types: [],
    nodes: [],
    settings: [],
    ...spec,
  }
}

function createPluginSdk() {
  return Object.freeze({
    sdkVersion: SDK_VERSION,
    engineVersion: ENGINE_VERSION,
    ...nodeSdk,
    resolvePorts: portsSdk.resolvePorts,
    inferTypeBindings: portsSdk.inferTypeBindings,
    formatSummary: portsSdk.formatSummary,
    triggerConcurrencyDefaults: triggersSdk.triggerConcurrencyDefaults,
    triggerConcurrencyFields: triggersSdk.triggerConcurrencyFields,
    definePlugin,
  })
}

function sanitizeOutputPreview(raw) {
  if (!nodeSdk.asRecord(raw) || typeof raw.kind !== "string") return null
  if (raw.kind === "sandbox-html") {
    const html = typeof raw.html === "string" ? raw.html : ""
    if (!html || html.length > 128 * 1024) return null
    const height = Number.isFinite(raw.height) ? Math.min(520, Math.max(60, Math.round(raw.height))) : 160
    return {
      kind: "sandbox-html",
      title: typeof raw.title === "string" ? raw.title.slice(0, 80) : "",
      html,
      height,
    }
  }
  if (raw.kind === "kv" && Array.isArray(raw.items)) {
    const items = raw.items.slice(0, 24)
      .filter((item) => nodeSdk.asRecord(item) && item.label !== undefined)
      .map((item) => ({
        label: String(item.label).slice(0, 60),
        value: String(item.value ?? "").slice(0, 240),
      }))
    if (!items.length) return null
    return { kind: "kv", title: typeof raw.title === "string" ? raw.title.slice(0, 80) : "", items }
  }
  if (raw.kind === "table" && Array.isArray(raw.columns) && Array.isArray(raw.rows)) {
    const columns = raw.columns.slice(0, 12).map((col) => String(col).slice(0, 40))
    const rows = raw.rows.slice(0, 40).map((row) =>
      Array.isArray(row)
        ? row.slice(0, columns.length).map((cell) => String(cell ?? "").slice(0, 120))
        : columns.map((col) => String(row?.[col] ?? "").slice(0, 120))
    )
    if (!columns.length) return null
    return { kind: "table", title: typeof raw.title === "string" ? raw.title.slice(0, 80) : "", columns, rows }
  }
  if (raw.kind === "model-3d") {
    const modelPath = typeof raw.modelPath === "string" ? raw.modelPath.trim() : ""
    if (!modelPath || modelPath.length > 2048) return null
    const rawAnims = Array.isArray(raw.animations) ? raw.animations : []
    const animations = rawAnims.slice(0, 128)
      .map((entry) => {
        if (typeof entry === "string" && entry.trim()) {
          const clean = entry.trim()
          const base = clean.split(/[\\/]/).pop() || clean
          const name = base.replace(/\.[^.]+$/, "") || base
          return { name: name.slice(0, 80), path: clean.slice(0, 2048) }
        }
        if (nodeSdk.asRecord(entry) && typeof entry.path === "string" && entry.path.trim()) {
          const clean = entry.path.trim()
          const base = clean.split(/[\\/]/).pop() || clean
          const fallbackName = base.replace(/\.[^.]+$/, "") || base
          const name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : fallbackName
          return { name: name.slice(0, 80), path: clean.slice(0, 2048) }
        }
        return null
      })
      .filter(Boolean)
    const height = Number.isFinite(raw.height) ? Math.min(640, Math.max(140, Math.round(raw.height))) : 280
    const outlineWidth = Number.isFinite(Number(raw.outlineWidth)) ? Math.min(6, Math.max(0, Number(raw.outlineWidth))) : 2.2
    const outlineColor = typeof raw.outlineColor === "string" && /^#[0-9a-f]{3,6}$/i.test(raw.outlineColor.trim())
      ? raw.outlineColor.trim()
      : "#24191e"
    const props = (Array.isArray(raw.props) ? raw.props : [])
      .slice(0, 4)
      .map((entry) => {
        if (!nodeSdk.asRecord(entry) || typeof entry.path !== "string" || !entry.path.trim() || entry.path.trim().length > 2048) return null
        const vec3 = (arr) => (Array.isArray(arr) && arr.length >= 3 ? arr.slice(0, 3).map((v) => (Number.isFinite(Number(v)) ? Number(v) : 0)) : [0, 0, 0])
        return {
          path: entry.path.trim(),
          bone: typeof entry.bone === "string" && entry.bone.trim() ? entry.bone.trim().slice(0, 40) : "righthand",
          grip: typeof entry.grip === "string" && entry.grip.trim() ? entry.grip.trim().slice(0, 20) : "bottom",
          scale: Number.isFinite(Number(entry.scale)) ? Math.min(4, Math.max(0.05, Number(entry.scale))) : 0.68,
          offset: vec3(entry.offset),
          rotation: vec3(entry.rotation),
        }
      })
      .filter(Boolean)
    return {
      kind: "model-3d",
      title: typeof raw.title === "string" ? raw.title.slice(0, 80) : "",
      modelPath,
      animations,
      props,
      defaultAnimation: typeof raw.defaultAnimation === "string" ? raw.defaultAnimation.slice(0, 80) : "",
      showSkeleton: raw.showSkeleton === true,
      showOutline: raw.showOutline === true,
      outlineWidth,
      outlineColor,
      height,
    }
  }
  if (raw.kind === "sprite-anim") {
    const rawPaths = Array.isArray(raw.atlasPaths) ? raw.atlasPaths : []
    const atlasPaths = rawPaths
      .filter((p) => typeof p === "string" && p.trim() && p.trim().length <= 2048)
      .slice(0, 64)
      .map((p) => p.trim())
    const atlasPath = (typeof raw.atlasPath === "string" ? raw.atlasPath.trim() : "") || atlasPaths[0] || ""
    if (!atlasPath || atlasPath.length > 2048) return null
    if (!atlasPaths.length) atlasPaths.push(atlasPath)
    const rawAnims = Array.isArray(raw.animations) ? raw.animations : []
    const animations = rawAnims.slice(0, 256)
      .map((anim) => {
        if (!nodeSdk.asRecord(anim)) return null
        const name = typeof anim.name === "string" && anim.name.trim() ? anim.name.trim().slice(0, 80) : ""
        if (!name) return null
        const rawFrames = Array.isArray(anim.frames) ? anim.frames : []
        const frames = rawFrames.slice(0, 360)
          .filter((f) => nodeSdk.asRecord(f) && Number.isFinite(f.x) && Number.isFinite(f.y) && Number.isFinite(f.w) && Number.isFinite(f.h))
          .map((f) => ({
            name: typeof f.name === "string" ? f.name.slice(0, 80) : "",
            time: Number.isFinite(f.time) ? Math.max(0, Number(f.time)) : 0,
            page: Number.isFinite(f.page) ? Math.min(atlasPaths.length - 1, Math.max(0, Math.round(Number(f.page)))) : 0,
            x: Math.max(0, Math.round(Number(f.x))),
            y: Math.max(0, Math.round(Number(f.y))),
            w: Math.max(1, Math.round(Number(f.w))),
            h: Math.max(1, Math.round(Number(f.h))),
            origW: Number.isFinite(f.origW) ? Math.max(1, Math.round(Number(f.origW))) : Math.max(1, Math.round(Number(f.w))),
            origH: Number.isFinite(f.origH) ? Math.max(1, Math.round(Number(f.origH))) : Math.max(1, Math.round(Number(f.h))),
            offsetX: Number.isFinite(f.offsetX) ? Math.round(Number(f.offsetX)) : 0,
            offsetY: Number.isFinite(f.offsetY) ? Math.round(Number(f.offsetY)) : 0,
          }))
        if (!frames.length) return null
        const rawEvents = Array.isArray(anim.events) ? anim.events : []
        const events = rawEvents.slice(0, 128)
          .filter((ev) => nodeSdk.asRecord(ev) && typeof ev.name === "string" && ev.name.trim())
          .map((ev) => ({
            name: ev.name.trim().slice(0, 80),
            time: Number.isFinite(ev.time) ? Math.max(0, Number(ev.time)) : 0,
            ...(Number.isFinite(ev.int) ? { int: Math.trunc(Number(ev.int)) } : {}),
            ...(Number.isFinite(ev.float) ? { float: Number(ev.float) } : {}),
            ...(typeof ev.string === "string" && ev.string !== "" ? { string: ev.string.slice(0, 160) } : {}),
          }))
          .sort((a, b) => a.time - b.time)
        const fps = Number.isFinite(anim.fps) ? Math.min(60, Math.max(1, Number(anim.fps))) : 16
        const duration = Number.isFinite(anim.duration) && anim.duration > 0
          ? Number(anim.duration)
          : frames.length / fps
        return { name, fps, duration, frames, events }
      })
      .filter(Boolean)
    if (!animations.length) return null
    const height = Number.isFinite(raw.height) ? Math.min(640, Math.max(140, Math.round(raw.height))) : 280
    return {
      kind: "sprite-anim",
      title: typeof raw.title === "string" ? raw.title.slice(0, 80) : "",
      atlasPath,
      atlasPaths,
      atlasWidth: Number.isFinite(raw.atlasWidth) ? Math.max(1, Math.round(Number(raw.atlasWidth))) : 0,
      atlasHeight: Number.isFinite(raw.atlasHeight) ? Math.max(1, Math.round(Number(raw.atlasHeight))) : 0,
      frameWidth: Number.isFinite(raw.frameWidth) ? Math.max(1, Math.round(Number(raw.frameWidth))) : 256,
      frameHeight: Number.isFinite(raw.frameHeight) ? Math.max(1, Math.round(Number(raw.frameHeight))) : 256,
      anchorX: Number.isFinite(raw.anchorX) ? Math.round(Number(raw.anchorX)) : 128,
      anchorY: Number.isFinite(raw.anchorY) ? Math.round(Number(raw.anchorY)) : 0,
      animations,
      defaultAnimation: typeof raw.defaultAnimation === "string" ? raw.defaultAnimation.slice(0, 80) : "",
      height,
    }
  }
  if (raw.kind === "skeleton-2d") {
    const skeletonPath = typeof raw.skeletonPath === "string" ? raw.skeletonPath.trim() : ""
    const atlasTextPath = typeof raw.atlasTextPath === "string" ? raw.atlasTextPath.trim() : ""
    if (!skeletonPath || skeletonPath.length > 2048 || !atlasTextPath || atlasTextPath.length > 2048) return null
    const rawPaths = Array.isArray(raw.atlasPaths) ? raw.atlasPaths : []
    const atlasPaths = rawPaths
      .filter((p) => typeof p === "string" && p.trim() && p.trim().length <= 2048)
      .slice(0, 64)
      .map((p) => p.trim())
    const atlasPath = (typeof raw.atlasPath === "string" ? raw.atlasPath.trim() : "") || atlasPaths[0] || ""
    if (!atlasPath || atlasPath.length > 2048) return null
    if (!atlasPaths.length) atlasPaths.push(atlasPath)
    const height = Number.isFinite(raw.height) ? Math.min(640, Math.max(160, Math.round(raw.height))) : 340
    return {
      kind: "skeleton-2d",
      title: typeof raw.title === "string" ? raw.title.slice(0, 80) : "",
      skeletonPath,
      atlasTextPath,
      atlasPath,
      atlasPaths,
      defaultAnimation: typeof raw.defaultAnimation === "string" ? raw.defaultAnimation.slice(0, 80) : "",
      defaultSkin: typeof raw.defaultSkin === "string" ? raw.defaultSkin.slice(0, 80) : "",
      height,
    }
  }
  return null
}

module.exports = {
  SDK_VERSION,
  ENGINE_VERSION,
  RESERVED_NAMESPACES,
  AUDIT_TIERS,
  RESERVED_SCRIPT_METHODS,
  PLUGIN_PERMISSIONS,
  PLUGIN_TARGETS,
  isValidSemver,
  compareSemver,
  satisfiesSemver,
  isReservedNamespace,
  validateManifest,
  validatePreviewContract,
  validateAuditContract,
  validateScriptContract,
  validatePluginDefinition,
  definePlugin,
  createPluginSdk,
  sanitizeOutputPreview,
}
