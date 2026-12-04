"use strict"
const { Registry } = require("../core/registry.cjs")
const { ENGINE_VERSION } = require("../sdk/plugin.cjs")
const flow = require("../plugins/flow.cjs")
const { data, literals } = require("../plugins/data.cjs")
const files = require("../plugins/files.cjs")
const agents = require("../plugins/agents.cjs")
const utils = require("../plugins/utils.cjs")
const text = require("../plugins/text.cjs")
const automation = require("../plugins/automation.cjs")
const engineering = require("../plugins/engineering.cjs")
const { plugin: comfy } = require("../plugins/comfy.cjs")
const variables = require("../plugins/variables.cjs")
const spine = require("../plugins/spine.cjs")

function withBuiltinMeta(plugin, id, name, description, tier = "core", permissions = []) {
  return {
    ...plugin,
    meta: {
      id,
      name,
      version: ENGINE_VERSION,
      source: "builtin",
      tier,
      description,
      permissions,
      targets: ["desktop", "web", "cli"],
    },
  }
}

const BUILTIN_PLUGINS = [
  withBuiltinMeta(flow, "builtin.flow", "流程控制", "开始、分支、循环、重试、人工核查与子蓝图调用", "core"),
  withBuiltinMeta(literals, "builtin.literals", "基础常量", "文本、数值、布尔、JSON 等基础数据输入", "core"),
  withBuiltinMeta(utils, "builtin.utils", "调试与工具", "日志输出、时间与基础调试工具", "core"),
  withBuiltinMeta(data, "builtin.data", "数据运算", "数学运算、比较、列表组装与通用数据变换", "core"),
  withBuiltinMeta(text, "builtin.text", "文本与 JSON", "模板插值、JSON 解析与字段提取", "core"),
  withBuiltinMeta(files, "builtin.files", "文件与表格", "文本、图片、Excel、XML 读写与文件引用", "core", ["fs"]),
  withBuiltinMeta(automation, "builtin.automation", "HTTP 与系统工具", "HTTP 请求、目录扫描与本地命令调用", "core", ["network", "fs", "exec"]),
  withBuiltinMeta(engineering, "builtin.engineering", "工程自动化", "目录同步、批量改后缀、哈希清单与差分、压缩包校验与 Git 操作", "core", ["fs", "exec"]),
  withBuiltinMeta(agents, "builtin.agents", "AI Agent", "统一多模型 Agent、Skills 与 MCP 工具调用", "core", ["ai", "network"]),
  withBuiltinMeta(variables, "builtin.variables", "蓝图变量", "蓝图级读写变量节点", "core"),
  withBuiltinMeta(comfy, "official.comfy", "ComfyUI 工作流", "官方示范扩展：ComfyUI 子图参数绑定与本地/云端执行", "official", ["comfy", "network"]),
  withBuiltinMeta(spine, "official.spine", "Spine 4.1 查看器", "官方示范扩展：Spine 4.1 骨骼动画资源预览", "official", ["ui", "fs"]),
]

function createRegistry(extraPlugins = [], options = {}) {
  const registry = new Registry(BUILTIN_PLUGINS, { pluginErrors: options.pluginErrors ?? [] })
  for (const plugin of extraPlugins) {
    const decorated = plugin?.meta
      ? plugin
      : { ...plugin, meta: { id: plugin?.id || plugin?.group || "external", name: plugin?.group || "外部插件", source: "external", tier: "community" } }
    registry.registerPlugin(decorated, { isolate: options.isolateExternal === true })
  }
  return registry
}

module.exports = { createRegistry, BUILTIN_PLUGINS }
