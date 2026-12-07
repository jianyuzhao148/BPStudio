"use strict"
const { asRecord } = require("../sdk/node.cjs")

const SERVICE_PERMISSION_MAP = Object.freeze({
  // File system & artifacts
  readText: "fs",
  writeText: "fs",
  readBinary: "fs",
  writeBinary: "fs",
  readExcel: "fs",
  writeExcel: "fs",
  readXml: "fs",
  writeXml: "fs",
  image: "fs",
  saveImage: "fs",
  file: "fs",
  listDir: "fs",
  syncDir: "fs",
  renameExt: "fs",
  hashManifest: "fs",
  verifyZip: "fs",
  saveArtifact: "fs",
  snapshotWorkspace: "fs",
  diffWorkspace: "fs",
  // UI / offscreen rendering
  renderModel3dFrames: "ui",
  // Network
  http: "network",
  // Local execution & scripts
  exec: "exec",
  runScript: "exec",
  git: "exec",
  // AI runtime
  agents: "ai",
})

const SAFE_EXTERNAL_SERVICE_PROPS = new Set(["demo", "durableArtifacts", "sleep", "now", "pluginConfig"])

function resolvePluginMeta(spec, registry) {
  if (!spec) return null
  if (registry?.nodePlugin?.has(spec.id)) return registry.nodePlugin.get(spec.id)
  if (spec.pluginId && registry?.plugins?.has(spec.pluginId)) return registry.plugins.get(spec.pluginId)
  return null
}

function buildPluginConfig(services, meta) {
  const pluginId = meta?.id
  const defaults = {}
  for (const field of meta?.settings ?? []) {
    if (field?.id && field.default !== undefined) defaults[field.id] = field.default
  }
  const saved = pluginId && asRecord(services?.pluginConfigs?.[pluginId])
    ? services.pluginConfigs[pluginId]
    : {}
  return Object.freeze(structuredClone({ ...defaults, ...saved }))
}

function scopeServicesForNode(services, spec, registry) {
  const meta = resolvePluginMeta(spec, registry)
  const pluginConfig = buildPluginConfig(services, meta)
  if (!services || spec?.pluginSource !== "external") {
    return { services, pluginConfig }
  }
  const declared = new Set(Array.isArray(meta?.permissions) ? meta.permissions : [])
  const pluginLabel = meta?.name || meta?.id || spec.pluginId || spec.id

  const deny = (prop, perm) => {
    throw new Error(
      "权限拦截：外部插件「" + pluginLabel + "」未在 manifest.json 中声明 \""
      + perm + "\" 权限，禁止访问 services." + String(prop)
    )
  }

  const scoped = new Proxy(services, {
    get(target, prop, receiver) {
      if (typeof prop === "symbol" || prop === "then" || prop === "toJSON") {
        return Reflect.get(target, prop, receiver)
      }
      if (prop === "pluginConfigs") {
        throw new Error("权限拦截：外部插件禁止读取全局 pluginConfigs，请使用 ctx.pluginConfig 访问本插件配置")
      }
      if (prop === "pluginConfig") return pluginConfig
      if (SAFE_EXTERNAL_SERVICE_PROPS.has(prop)) {
        const value = Reflect.get(target, prop, receiver)
        return typeof value === "function" ? value.bind(target) : value
      }
      if (!Object.hasOwn(SERVICE_PERMISSION_MAP, prop)) {
        const rawVal = Reflect.get(target, prop, receiver)
        if (rawVal === undefined) return undefined
        const denyUnknown = () => {
          throw new Error("权限拦截：外部插件禁止访问未授权宿主服务 services." + String(prop))
        }
        return typeof rawVal === "function" ? denyUnknown : denyUnknown()
      }
      const requiredPerm = SERVICE_PERMISSION_MAP[prop]
      if (requiredPerm && !declared.has(requiredPerm)) {
        const rawVal = Reflect.get(target, prop, receiver)
        if (typeof rawVal === "function") {
          return () => deny(prop, requiredPerm)
        }
        deny(prop, requiredPerm)
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
    has(target, prop) {
      if (prop === "pluginConfigs") return false
      if (prop === "pluginConfig") return true
      if (typeof prop === "string" && !SAFE_EXTERNAL_SERVICE_PROPS.has(prop) && !Object.hasOwn(SERVICE_PERMISSION_MAP, prop)) {
        return false
      }
      return Reflect.has(target, prop)
    },
    ownKeys(target) {
      return Reflect.ownKeys(target).filter((key) => {
        if (typeof key !== "string") return true
        if (key === "pluginConfigs") return false
        if (SAFE_EXTERNAL_SERVICE_PROPS.has(key)) return true
        if (!Object.hasOwn(SERVICE_PERMISSION_MAP, key)) return false
        const requiredPerm = SERVICE_PERMISSION_MAP[key]
        return !requiredPerm || declared.has(requiredPerm)
      })
    },
  })

  return { services: scoped, pluginConfig }
}

module.exports = {
  SERVICE_PERMISSION_MAP,
  scopeServicesForNode,
  buildPluginConfig,
}
