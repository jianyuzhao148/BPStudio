"use strict"
const { isArrayType, elementType, isGenericType } = require("../sdk/ports.js")

class Registry {
  constructor(plugins) {
    this.types = new Map()
    this.nodes = new Map()
    this.groups = new Map()
    for (const plugin of plugins) {
      for (const type of plugin.types ?? []) {
        if (this.types.has(type.id)) throw new Error("类型已注册：" + type.id)
        this.types.set(type.id, type)
      }
      for (const node of plugin.nodes ?? []) this.addNode(plugin.group, node)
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

  addNode(group, node) {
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
    })
    if (!this.groups.has(group)) this.groups.set(group, [])
    this.groups.get(group).push(node.id)
  }

  inspectNode(typeId, config) {
    const spec = this.nodes.get(typeId)
    if (!spec || typeof spec.inspect !== "function") return null
    return spec.inspect(config)
  }

  catalog() {
    return {
      wireTypes: Object.fromEntries([...this.types].map(([id, type]) => [id, [type.slug, type.label, type.color]])),
      variableTypes: Object.fromEntries([...this.types].filter(([, type]) => type.variable)
        .map(([id, type]) => [id, { label: type.label, ...type.variable }])),
      registry: Object.fromEntries([...this.nodes].map(([id, node]) => {
        const { run, migrations, fileImport, inspect, ...manifest } = node
        return [id, manifest]
      })),
      categories: [...this.groups].flatMap(([group, nodes]) => {
        const visible = nodes.filter((id) => {
          const spec = this.nodes.get(id)
          return !spec.variableAccess && !spec.hidden
        })
        return visible.length ? [[group, visible]] : []
      }),
    }
  }
}

module.exports = { Registry }
