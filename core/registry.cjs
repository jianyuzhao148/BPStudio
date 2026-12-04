"use strict"
const { isArrayType, elementType, isGenericType } = require("../sdk/ports.js")
const { SDK_VERSION, isReservedNamespace } = require("../sdk/plugin.cjs")
const { inspectEmbeddedSubgraph } = require("./subgraph-view.cjs")

function normalizePluginMeta(plugin, index) {
  const raw = plugin?.meta ?? {}
  const id = typeof raw.id === "string" && raw.id.trim()
    ? raw.id.trim()
    : (typeof plugin?.id === "string" && plugin.id.trim() ? plugin.id.trim() : "plugin-" + index)
  return {
    id,
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : (plugin?.group || id),
    version: typeof raw.version === "string" && raw.version.trim() ? raw.version.trim() : "0.0.0",
    source: raw.source === "external" ? "external" : "builtin",
    tier: raw.tier || (raw.source === "external" ? "community" : "core"),
    namespace: typeof raw.namespace === "string" ? raw.namespace.trim() : "",
    description: typeof raw.description === "string" ? raw.description.trim() : "",
    author: typeof raw.author === "string" ? raw.author.trim() : "",
    repository: typeof raw.repository === "string" ? raw.repository.trim() : "",
    homepage: typeof raw.homepage === "string" ? raw.homepage.trim() : "",
    permissions: Array.isArray(raw.permissions) ? [...raw.permissions] : [],
    targets: Array.isArray(raw.targets) ? [...raw.targets] : ["desktop", "web", "cli"],
    group: typeof plugin?.group === "string" ? plugin.group : "",
    nodeIds: [],
    typeIds: [],
  }
}

class Registry {
  constructor(plugins = [], options = {}) {
    this.types = new Map()
    this.nodes = new Map()
    this.groups = new Map()
    this.plugins = new Map()
    this.nodePlugin = new Map()
    this.typePlugin = new Map()
    this.pluginErrors = Array.isArray(options.pluginErrors) ? [...options.pluginErrors] : []
    this._pluginSeq = 0
    for (const plugin of plugins) {
      this.registerPlugin(plugin, { isolate: Boolean(options.isolateExternal && plugin?.meta?.source === "external") })
    }
  }

  registerPlugin(plugin, { isolate = false } = {}) {
    const meta = normalizePluginMeta(plugin, ++this._pluginSeq)
    const isExternal = meta.source === "external"
    const addedTypes = []
    const addedNodes = []
    const addedGroups = []
    try {
      if (!plugin || typeof plugin.group !== "string" || !plugin.group.trim()) {
        throw new Error("插件缺少有效的 group 分类名称")
      }
      for (const type of plugin.types ?? []) {
        if (!type || typeof type.id !== "string" || !type.id) throw new Error("插件包含无效类型定义")
        if (isExternal && isReservedNamespace(type.id.toLowerCase())) {
          throw new Error("外部插件不能占用核心保留命名空间类型：" + type.id)
        }
        if (this.types.has(type.id)) throw new Error("类型已注册：" + type.id)
        this.types.set(type.id, type)
        this.typePlugin.set(type.id, meta)
        addedTypes.push(type.id)
        meta.typeIds.push(type.id)
      }
      for (const node of plugin.nodes ?? []) {
        if (isExternal && typeof node?.id === "string" && isReservedNamespace(node.id)) {
          throw new Error("外部插件不能占用核心保留命名空间节点：" + node.id)
        }
        const hadGroup = this.groups.has(plugin.group)
        this.addNode(plugin.group, node, meta)
        addedNodes.push({ group: plugin.group, id: node.id, createdGroup: !hadGroup })
        if (!hadGroup) addedGroups.push(plugin.group)
        meta.nodeIds.push(node.id)
      }
      if (!this.plugins.has(meta.id)) {
        this.plugins.set(meta.id, meta)
      } else {
        const existing = this.plugins.get(meta.id)
        existing.nodeIds = [...new Set([...existing.nodeIds, ...meta.nodeIds])]
        existing.typeIds = [...new Set([...existing.typeIds, ...meta.typeIds])]
      }
      return { ok: true, meta }
    } catch (error) {
      for (const item of addedNodes) {
        this.nodes.delete(item.id)
        this.nodePlugin.delete(item.id)
        const list = this.groups.get(item.group)
        if (list) {
          const idx = list.indexOf(item.id)
          if (idx >= 0) list.splice(idx, 1)
          if (!list.length && item.createdGroup) this.groups.delete(item.group)
        }
      }
      for (const typeId of addedTypes) {
        this.types.delete(typeId)
        this.typePlugin.delete(typeId)
      }
      if (!isolate) throw error
      this.pluginErrors.push({
        pluginId: meta.id,
        name: meta.name,
        dir: plugin?.meta?.dir || "",
        message: error.message,
      })
      return { ok: false, error: error.message }
    }
  }

  hasType(type) {
    if (typeof type !== "string" || !type) return false
    if (this.types.has(type) || isGenericType(type)) return true
    if (isArrayType(type)) {
      const inner = elementType(type)
      return inner !== "Exec" && this.types.has(inner)
    }
    return false
  }

  accepts(type, value) {
    if (this.types.has(type)) return this.types.get(type).accepts(value)
    if (type === "Any" || type === "T") return value !== undefined
    if (type === "Any[]" || type === "T[]") return Array.isArray(value)
    if (isArrayType(type)) {
      const inner = elementType(type)
      return inner !== "Exec" && this.hasType(inner) && Array.isArray(value)
        && value.every((item) => this.accepts(inner, item))
    }
    return false
  }

  addNode(group, node, pluginMeta = null) {
    if (this.nodes.has(node.id)) throw new Error("节点已注册：" + node.id)
    if (typeof node.run !== "function" || !["pure", "action", "control"].includes(node.mode)) {
      throw new Error("节点缺少有效执行定义：" + node.id)
    }
    for (const side of ["inputs", "outputs"]) {
      const ids = new Set()
      for (const port of node[side] ?? []) {
        if (ids.has(port.id) || typeof port.label !== "string" || !this.hasType(port.type)) {
          throw new Error("无效引脚：" + node.id + "." + port.id)
        }
        ids.add(port.id)
      }
    }
    this.nodes.set(node.id, {
      inputs: [], outputs: [], fields: [], defaults: {}, steps: [], version: 1,
      width: 174, style: "data", glyph: "grid", ...node,
      ...(pluginMeta ? { pluginId: pluginMeta.id, pluginSource: pluginMeta.source } : {}),
    })
    if (pluginMeta) this.nodePlugin.set(node.id, pluginMeta)
    if (!this.groups.has(group)) this.groups.set(group, [])
    this.groups.get(group).push(node.id)
  }

  collectRequiredPlugins(doc) {
    const map = new Map()
    const existingDeclared = Array.isArray(doc?.plugins) ? doc.plugins : []
    const findDeclaredForType = (typeId) => existingDeclared.find((entry) =>
      (Array.isArray(entry?.nodeTypes) && entry.nodeTypes.includes(typeId))
      || (typeof entry?.namespace === "string" && entry.namespace && typeId.startsWith(entry.namespace + "."))
    )
    const addEntry = (meta, nodeTypeId) => {
      if (!meta?.id) return
      let record = map.get(meta.id)
      if (!record) {
        record = {
          id: meta.id,
          name: meta.name || meta.id,
          version: meta.version || "0.0.0",
          ...(meta.namespace ? { namespace: meta.namespace } : {}),
          ...(meta.repository ? { repository: meta.repository } : {}),
          nodeTypes: [],
        }
        map.set(meta.id, record)
      }
      if (nodeTypeId && !record.nodeTypes.includes(nodeTypeId)) record.nodeTypes.push(nodeTypeId)
    }
    const visitNodes = (list) => {
      for (const node of list ?? []) {
        if (typeof node?.typeId !== "string" || !node.typeId) continue
        const meta = this.nodePlugin.get(node.typeId)
        if (meta?.source === "external") {
          addEntry(meta, node.typeId)
        } else if (!this.nodes.has(node.typeId)) {
          const declared = findDeclaredForType(node.typeId)
          if (declared) addEntry(declared, node.typeId)
        }
      }
    }
    visitNodes(doc?.nodes)
    for (const sg of doc?.subgraphs ?? []) visitNodes(sg?.nodes)
    for (const variable of doc?.variables ?? []) {
      const baseType = isArrayType(variable?.type) ? elementType(variable.type) : variable?.type
      const meta = this.typePlugin.get(baseType)
      if (meta?.source === "external") addEntry(meta)
    }
    return [...map.values()]
  }

  inspectNode(typeId, config, context) {
    const spec = this.nodes.get(typeId)
    if (typeof spec?.inspect === "function") return spec.inspect(config)
    return spec?.subgraphRole === "call" ? inspectEmbeddedSubgraph(config?.subgraphId, context?.subgraphs, this.nodes) : null
  }

  catalog() {
    return {
      sdkVersion: SDK_VERSION,
      wireTypes: Object.fromEntries([...this.types].map(([id, type]) => [id, [type.slug, type.label, type.color]])),
      variableTypes: Object.fromEntries([...this.types].filter(([, type]) => type.variable)
        .map(([id, type]) => [id, { label: type.label, ...type.variable }])),
      registry: Object.fromEntries([...this.nodes].map(([id, node]) => {
        const { run, migrations, fileImport, inspect, diagnose, ...manifest } = node
        return [id, manifest]
      })),
      categories: [...this.groups].flatMap(([group, nodes]) => {
        const visible = nodes.filter((id) => {
          const spec = this.nodes.get(id)
          return !spec.variableAccess && !spec.hidden
        })
        return visible.length ? [[group, visible]] : []
      }),
      plugins: [...this.plugins.values()].map((meta) => ({ ...meta, nodeIds: [...meta.nodeIds], typeIds: [...meta.typeIds] })),
      pluginErrors: this.pluginErrors.map((err) => ({ ...err })),
    }
  }
}

module.exports = { Registry }
