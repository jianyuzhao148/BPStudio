import { icon, tile, escapeHtml, deleteShortcutLabel } from "./icons"
import { nodeFields } from "./node-fields"
import { countSubgraphCallers } from "./subgraphs"
import type { NodeInstance, PortSide, PortSpec, StudioStore, SubgraphDef, VariableDef } from "./types"

export function inputField(
  store: StudioStore,
  key: string,
  label: string,
  type: string,
  value: unknown,
  multiline = false,
): string {
  const field = multiline
    ? '<textarea id="prop-' + escapeHtml(key) + '" data-config="' + escapeHtml(key) + '" rows="5">' + escapeHtml(value) + '</textarea>'
    : '<input id="prop-' + escapeHtml(key) + '" data-config="' + escapeHtml(key) + '" data-field-type="' + escapeHtml(type)
      + '" value="' + escapeHtml(value) + '">'
  return '<div class="field"><label class="label-line" for="prop-' + escapeHtml(key) + '"><span>' + escapeHtml(label) + '</span>'
    + store.tag(type) + '</label>' + field + '</div>'
}

export function linkedField(store: StudioStore, node: NodeInstance, key: string, label: string, type: string): string {
  const sources = store.edgesAt({ nodeId: node.id, pinId: key, side: "in" })
    .map(({ from }) => store.getNode(from.nodeId))
    .filter((n): n is NodeInstance => Boolean(n))
  if (!sources.length) return ""
  return '<div class="field"><div class="label-line"><span>' + escapeHtml(label) + '</span>' + store.tag(type) + '</div>'
    + sources.map((source) => '<div class="connection">' + icon("link") + '<span>来自 '
      + escapeHtml(store.nodeName(source)) + '</span></div>').join("") + '</div>'
}

export function renderSubgraphBindings(node: NodeInstance): string {
  const bindings = (node.config.bindings ?? {}) as Record<string, { nodeId?: string; input?: string }>
  const custom = node.custom ?? []
  const entries = Object.entries(bindings).filter(([pinId]) => custom.some((port) => port.id === pinId))
  if (!entries.length) return ""
  return '<div class="binding-list">' + entries.map(([pinId, target]) => {
    const port = custom.find((item) => item.id === pinId)
    return '<div class="binding-row"><span>' + escapeHtml(port?.label ?? pinId) + ' → <code>#'
      + escapeHtml(target.nodeId) + "." + escapeHtml(target.input) + '</code></span>'
      + '<button type="button" class="icon-btn" data-remove-port="' + escapeHtml(pinId) + '" title="解除参数绑定" aria-label="解除参数绑定">'
      + icon("close") + '</button></div>'
  }).join("") + '</div>'
}

export function pinTypeOptions(wireTypes: Record<string, [string, ...string[]]>): Array<[string, string]> {
  const scalars: Array<[string, string]> = Object.entries(wireTypes)
    .filter(([type]) => type !== "Exec")
    .map(([type, [, label]]) => [type, (label ?? type) + " (" + type + ")"])
  const arrays: Array<[string, string]> = Object.entries(wireTypes)
    .filter(([type]) => type !== "Exec" && !type.endsWith("[]") && type !== "Any")
    .map(([type, [, label]]) => [type + "[]", (label ?? type) + "列表 (" + type + "[])"])
  const base: Array<[string, string]> = [...scalars, ...arrays, ["Any", "任意类型 (Any)"]]
  const seen = new Set<string>()
  return base.filter(([t]) => {
    if (seen.has(t)) return false
    seen.add(t)
    return true
  })
}

export function renderSubgraphSignatureSection(
  store: StudioStore,
  sg: SubgraphDef,
  options: { compact?: boolean } = {},
): string {
  const typeOpts = pinTypeOptions(store.wireTypes).map(([value, label]) =>
    '<option value="' + escapeHtml(value) + '">' + escapeHtml(label) + '</option>').join("")
  const renderSide = (side: PortSide, title: string, list: PortSpec[]) =>
    '<section class="sg-pin-section"><div class="label-line"><strong>' + title + '</strong><span class="muted">' + list.length + ' 项</span></div>'
    + (list.length
      ? '<div class="binding-list">' + list.map((p) =>
        '<div class="binding-row">'
        + '<input class="port-label-input" type="text" maxlength="40" value="' + escapeHtml(p.label || p.id)
        + '" title="修改子蓝图引脚名称" aria-label="子蓝图引脚名称 ' + escapeHtml(p.label || p.id)
        + '" data-sg-pin-label="1" data-sg-pin-side="' + side + '" data-sg-id="' + escapeHtml(sg.id)
        + '" data-sg-pin-id="' + escapeHtml(p.id) + '">'
        + store.tag(p.type)
        + '<button type="button" class="icon-btn" data-sg-del-pin="' + side + '" data-sg-id="' + escapeHtml(sg.id)
        + '" data-sg-pin-id="' + escapeHtml(p.id) + '" title="移除引脚" aria-label="移除引脚">' + icon("close") + '</button></div>'
      ).join("") + '</div>'
      : '<p class="hint" style="margin:4px 0 8px">暂无' + title + '。</p>')
    + '<form class="sg-pin-form" data-sg-add-pin="' + side + '" data-sg-id="' + escapeHtml(sg.id) + '">'
    + '<input name="label" placeholder="新' + title + '名称" maxlength="40" required>'
    + '<span class="select-wrap"><select name="type">' + typeOpts + '</select>' + icon("chevron") + '</span>'
    + '<button type="submit" class="button secondary small">添加</button></form></section>'

  const callers = store.doc ? countSubgraphCallers(store.doc, sg.id) : 0
  const actionsHtml = options.compact
    ? ""
    : '<div class="workflow-controls" style="margin-bottom:12px">'
      + '<button type="button" class="button primary small" data-enter-subgraph-id="' + escapeHtml(sg.id) + '">进入画布编辑</button>'
      + '<button type="button" class="button secondary small" data-call-subgraph-id="' + escapeHtml(sg.id) + '">添加到当前画布</button>'
      + '</div>'
  const deleteHtml = options.compact
    ? ""
    : '<button type="button" id="delete-subgraph" data-delete-subgraph="' + escapeHtml(sg.id) + '" class="button secondary variable-delete"'
      + ' title="' + escapeHtml(callers > 0 ? ("当前有 " + callers + " 个节点调用此子蓝图") : ("删除子蓝图（" + deleteShortcutLabel + "）")) + '">删除子蓝图' + (callers > 0 ? "（被调用 " + callers + " 次）" : "") + '</button>'

  return actionsHtml
    + '<div class="field"><label for="subgraph-name" class="label-line"><span>子蓝图名称</span><span class="muted">'
    + (sg.nodes?.length ?? 0) + ' 个节点</span></label>'
    + '<input id="subgraph-name" data-sg-name="' + escapeHtml(sg.id) + '" maxlength="80" value="' + escapeHtml(sg.name) + '"></div>'
    + renderSide("in", "输入引脚", sg.inputs ?? [])
    + renderSide("out", "输出引脚", sg.outputs ?? [])
    + deleteHtml
}

export function renderSubgraphInspectorHtml(store: StudioStore, sg: SubgraphDef): string {
  return '<div class="inspector-head">' + tile({ style: "flow", glyph: "grid" })
    + '<div><h3>' + escapeHtml(sg.name) + '</h3><p class="type-id">子蓝图 · ' + escapeHtml(sg.id) + '</p></div></div>'
    + '<section class="inspector-body">' + renderSubgraphSignatureSection(store, sg, { compact: false }) + '</section>'
}

export function renderVariableInspectorHtml(
  store: Pick<StudioStore, "variableTypes" | "tag">,
  variable: VariableDef,
): string {
  const { variableTypes } = store
  const type = variableTypes[variable.type] ?? { label: variable.type, editor: "json", initial: null }
  const value = variable.defaultValue
  const id = ' id="variable-default" data-var-field="defaultValue"'
  let valueControl: string
  if (type.editor === "boolean") {
    valueControl = '<span class="select-wrap"><select' + id + '><option value="true"' + (value ? " selected" : "")
      + '>真</option><option value="false"' + (!value ? " selected" : "") + '>假</option></select>' + icon("chevron") + '</span>'
  } else if (type.editor === "json") {
    valueControl = '<textarea' + id + ' rows="5">' + escapeHtml(JSON.stringify(value ?? null, null, 2)) + '</textarea>'
  } else if (type.editor === "image" || type.editor === "file-ref") {
    const fileVal = value && typeof value === "object" ? (value as { path?: string }).path : ""
    valueControl = '<div class="file-control"><input' + id + ' value="' + escapeHtml(fileVal ?? "")
      + '" placeholder="选择或输入文件路径"><button type="button" class="button secondary" data-var-pick-file="1">选择</button></div>'
  } else {
    valueControl = '<input' + id + (type.editor === "number" ? ' type="number" step="any"' : "") + ' value="' + escapeHtml(value) + '">'
  }
  const typeOptions = Object.entries(variableTypes)
  if (!variableTypes[variable.type]) typeOptions.push([variable.type, type])
  return '<div class="inspector-head">' + tile({ style: "data", glyph: "variable" })
    + '<div><h3>' + escapeHtml(variable.name) + '</h3><p class="type-id">蓝图变量</p></div></div>'
    + '<section class="inspector-body"><div class="field"><label for="variable-name" class="label-line">名称</label>'
    + '<input id="variable-name" data-var-field="name" maxlength="80" value="' + escapeHtml(variable.name) + '"></div>'
    + '<div class="field"><label for="variable-type" class="label-line">类型</label><span class="select-wrap">'
    + '<select id="variable-type" data-var-field="type">' + typeOptions.map(([key, meta]) =>
      '<option value="' + escapeHtml(key) + '"' + (key === variable.type ? " selected" : "") + '>' + escapeHtml(meta.label ?? key) + '</option>'
    ).join("") + '</select>' + icon("chevron") + '</span></div>'
    + '<div class="field"><label for="variable-default" class="label-line"><span>默认值</span>'
    + store.tag(variable.type) + '</label>' + valueControl + '<p class="hint">每次运行从这个值开始。</p></div>'
    + '<button type="button" id="delete-variable" class="button secondary variable-delete" title="' + escapeHtml("删除变量（" + deleteShortcutLabel + "）") + '">删除变量</button></section>'
}

export function fileAuditPreview(store: Pick<StudioStore, "graphAudit">, node: NodeInstance): string {
  const targets = (store.graphAudit()?.[node.id]?.sources ?? []).filter((source) => source.fileTarget)
  if (!targets.length) return ""
  return '<section class="file-audit"><strong>文件操作预览</strong>'
    + targets.map(({ subgraphId, nodeId, fileTarget }) => '<div>'
      + (subgraphId ? '<small>' + escapeHtml(subgraphId + " / " + nodeId) + '</small>' : "")
      + escapeHtml(fileTarget?.description) + '</div>').join("") + '</section>'
}

export function propertyFields(store: StudioStore, node: NodeInstance): string {
  const manifest = store.specOf(node)
  if (manifest.missing) {
    const plugin = manifest.missingPlugin
    const repoHtml = plugin?.repository
      ? '<div class="missing-plugin-row"><span>来源仓库</span><code title="' + escapeHtml(plugin.repository) + '">' + escapeHtml(plugin.repository) + '</code></div>'
      : ""
    return '<div class="missing-plugin-card">'
      + '<strong>未安装该节点所属扩展</strong>'
      + '<p class="hint">当前画布已以占位模式保留此节点、参数与所有连线；安装并信任对应扩展后即可恢复完整编辑与运行。</p>'
      + '<div class="missing-plugin-meta">'
      + '<div class="missing-plugin-row"><span>节点标识</span><code>' + escapeHtml(node.typeId) + '</code></div>'
      + (plugin ? '<div class="missing-plugin-row"><span>所需扩展</span><code>' + escapeHtml((plugin.name || plugin.id) + (plugin.version ? " v" + plugin.version : "")) + '</code></div>' : "")
      + repoHtml
      + '</div>'
      + '<div style="margin-top:10px"><button type="button" class="button secondary small" data-open-settings="plugins">打开扩展管理</button></div>'
      + '</div>'
      + '<div class="field" style="margin-top:12px"><div class="label-line"><span>已保留的原始参数（只读）</span></div>'
      + '<pre class="review-pre">' + escapeHtml(JSON.stringify(node.config ?? {}, null, 2)) + '</pre></div>'
      + '<div class="version-row"><span>节点版本</span><code>v' + escapeHtml(node.version ?? 1) + '</code></div>'
  }
  const config: Record<string, unknown> = { ...manifest.defaults, ...node.config }
  let fields = fileAuditPreview(store, node)
  if (manifest.subgraphRole === "input" || manifest.subgraphRole === "output") {
    if (store.activeSubgraph) {
      return renderSubgraphSignatureSection(store, store.activeSubgraph, { compact: true })
    }
  }
  if (manifest.subgraphRole === "call") {
    const subgraphs = store.doc?.subgraphs ?? []
    const currentId = String(config.subgraphId ?? "")
    const targetSg = store.getSubgraph(currentId)
    fields += '<div class="field"><label class="label-line" for="prop-subgraph-select"><span>调用的子蓝图</span></label>'
      + '<span class="select-wrap"><select id="prop-subgraph-select" data-call-subgraph-select="1">'
      + '<option value="">请选择子蓝图…</option>'
      + subgraphs.map((sg) => {
        const blocked = store.blockedSubgraphReason(sg.id)
        const suffix = blocked ? (blocked.includes("递归") ? "（递归冲突）" : "（嵌套超限）") : ""
        return '<option value="' + escapeHtml(sg.id) + '"' + (sg.id === currentId ? " selected" : "")
          + (blocked ? " disabled" : "") + '>' + escapeHtml(sg.name + suffix) + '</option>'
      }).join("")
      + '</select>' + icon("chevron") + '</span></div>'
    if (targetSg) {
      fields += '<div class="workflow-controls" style="margin-bottom:12px">'
        + '<button type="button" class="button primary small" data-enter-subgraph-id="' + escapeHtml(targetSg.id) + '">进入编辑子蓝图</button>'
        + '<button type="button" class="button secondary small" data-edit-subgraph-id="' + escapeHtml(targetSg.id) + '">管理引脚签名</button>'
        + '</div>'
      for (const pin of targetSg.inputs ?? []) {
        const linked = linkedField(store, node, pin.id, pin.label || pin.id, pin.type)
        if (linked) {
          fields += linked
        } else if (pin.type === "Boolean") {
          const val = Boolean(config[pin.id] ?? false)
          fields += '<div class="field"><label class="label-line" for="prop-' + escapeHtml(pin.id) + '"><span>'
            + escapeHtml(pin.label || pin.id) + '</span>' + store.tag(pin.type) + '</label>'
            + '<span class="select-wrap"><select id="prop-' + escapeHtml(pin.id) + '" data-config="' + escapeHtml(pin.id) + '" data-field-type="Boolean">'
            + '<option value="false"' + (!val ? " selected" : "") + '>不成立 (false)</option>'
            + '<option value="true"' + (val ? " selected" : "") + '>成立 (true)</option>'
            + '</select>' + icon("chevron") + '</span></div>'
        } else if (pin.type === "Text" || pin.type === "Number" || pin.type === "Any") {
          fields += inputField(store, pin.id, pin.label || pin.id, pin.type, config[pin.id] ?? "")
        }
      }
    }
    return fields + '<div class="version-row"><span>节点版本</span><code>v' + escapeHtml(node.version ?? 1) + '</code></div>'
  }
  const variable = manifest.variableAccess ? store.getVariable(String(node.config.variableId ?? "")) : undefined
  if (variable) {
    fields += '<div class="field"><div class="label-line"><span>' + escapeHtml(variable.name) + '</span>'
      + store.tag(variable.type) + '</div><button type="button" class="button secondary" data-edit-variable="' + escapeHtml(variable.id) + '">编辑变量</button></div>'
  }
  if (manifest.trigger) {
    const watchItem = (store.activeTab?.watchState?.triggers ?? []).find((t) => t.nodeId === node.id)
    const isWatching = Boolean(store.activeTab?.watchState?.watching)
    fields += '<div class="workflow-controls" style="margin-bottom:10px">'
      + '<button type="button" class="button primary small" data-run-trigger="' + escapeHtml(node.id) + '">' + icon("play") + '手动测试此触发器</button>'
      + '</div>'
    if (isWatching && watchItem) {
      fields += '<p class="trigger-status-note' + (watchItem.state === "error" ? " is-error" : "") + '">'
        + '<strong>' + (watchItem.state === "error" ? "监听异常" : "监听中") + '</strong> · '
        + escapeHtml(watchItem.detail || "等待条件命中")
        + (watchItem.fireCount ? "（已触发 " + watchItem.fireCount + " 次）" : "") + '</p>'
    }
  }
  for (const field of nodeFields(store, node)) {
    const { id, label = id, type = "Text", editor, options, fileTitle } = field
    const linked = linkedField(store, node, id, label, type)
    if (linked) {
      fields += linked
      continue
    }
    if (editor === "agent-profile") {
      const agents = store.settingsSnapshot?.agents ?? []
      const selectedId = config[id] ?? "inline"
      fields += '<div class="field"><label class="label-line" for="prop-' + escapeHtml(id) + '">' + escapeHtml(label) + '</label>'
        + '<div class="inline-manage-row"><span class="select-wrap"><select id="prop-' + escapeHtml(id)
        + '" data-agent-select="' + escapeHtml(id) + '">'
        + agents.map((agent) => '<option value="' + escapeHtml(agent.id) + '"' + (selectedId === agent.id ? " selected" : "") + '>'
          + escapeHtml(agent.name + " (" + agent.provider + ")") + '</option>').join("")
        + '<option value="inline"' + (selectedId === "inline" ? " selected" : "") + '>节点内联配置…</option>'
        + '</select>' + icon("chevron") + '</span>'
        + '<button type="button" class="button secondary small" data-open-settings="agents">管理</button></div></div>'
    } else if (editor === "model-select") {
      const profile = config.agentId && config.agentId !== "inline"
        ? (store.settingsSnapshot?.agents ?? []).find((a) => a.id === config.agentId)
        : null
      const providerId = config.agentId === "inline" ? String(config.provider || "codex") : String(profile?.provider || "codex")
      const models = store.getProviderModels(providerId)
      const val = String(config[id] ?? "").trim()
      const inList = models.some((m) => m.id === val)
      const isCustom = Boolean(val) && !inList
      fields += '<div class="field"><label class="label-line" for="prop-' + escapeHtml(id) + '"><span>' + escapeHtml(label) + '</span>'
        + '<button type="button" class="button secondary small" data-refresh-node-models="' + escapeHtml(providerId) + '">刷新</button></label>'
        + '<span class="select-wrap"><select id="prop-' + escapeHtml(id) + '" data-model-override="' + escapeHtml(id) + '">'
        + '<option value=""' + (!val ? " selected" : "") + '>跟随 Agent / 服务默认</option>'
        + models.map((m) => '<option value="' + escapeHtml(m.id) + '"' + (val === m.id ? " selected" : "") + '>' + escapeHtml(m.label || m.id) + '</option>').join("")
        + '<option value="__custom__"' + (isCustom ? " selected" : "") + '>自定义模型 ID…</option>'
        + '</select>' + icon("chevron") + '</span>'
        + '<input id="prop-' + escapeHtml(id) + '-custom" data-config="' + escapeHtml(id) + '" data-field-type="Text"'
        + ' placeholder="输入自定义模型 ID（如 gpt-6.2-sol）" value="' + escapeHtml(isCustom ? val : "") + '"'
        + (isCustom ? "" : " hidden") + ' style="margin-top:6px"></div>'
    } else if (editor === "skill-picker") {
      const skills = store.settingsSnapshot?.skills ?? []
      const active = new Set(Array.isArray(config[id]) ? (config[id] as string[]) : [])
      fields += '<div class="field"><div class="label-line"><span>' + escapeHtml(label) + '</span>'
        + '<button type="button" class="button secondary small" data-open-settings="skills">管理 Skills</button></div>'
        + (skills.length
          ? '<div class="check-grid">' + skills.map((skill) =>
            '<label class="check-pill"><input type="checkbox" data-array-toggle="' + escapeHtml(id) + '" value="' + escapeHtml(skill.id) + '"'
            + (active.has(skill.id) ? " checked" : "") + '><span>' + escapeHtml(skill.name) + '</span></label>'
          ).join("") + '</div>'
          : '<p class="hint">暂无可用 Skill，点右侧「管理 Skills」添加。</p>') + '</div>'
    } else if (editor === "mcp-picker") {
      const servers = store.settingsSnapshot?.mcpServers ?? []
      const active = new Set(Array.isArray(config[id]) ? (config[id] as string[]) : [])
      fields += '<div class="field"><div class="label-line"><span>' + escapeHtml(label) + '</span>'
        + '<button type="button" class="button secondary small" data-open-settings="mcp">管理 MCP</button></div>'
        + (servers.length
          ? '<div class="check-grid">' + servers.map((server) =>
            '<label class="check-pill"><input type="checkbox" data-array-toggle="' + escapeHtml(id) + '" value="' + escapeHtml(server.id) + '"'
            + (active.has(server.id) ? " checked" : "") + '><span>' + escapeHtml(server.name) + '</span></label>'
          ).join("") + '</div>'
          : '<p class="hint">暂无 MCP 服务，点右侧「管理 MCP」添加。</p>') + '</div>'
    } else if (editor === "subgraph") {
      fields += '<div class="field"><div class="label-line">' + escapeHtml(label) + '</div>'
        + (config.workflowName ? '<p class="hint">' + escapeHtml(config.workflowName) + '</p>' : "")
        + '<div class="workflow-controls"><button type="button" class="button secondary" data-subgraph="import" data-subgraph-field="'
        + escapeHtml(id) + '" data-subgraph-title="' + escapeHtml(fileTitle || "导入 JSON") + '">导入 JSON</button>'
        + (config[id] ? '<button type="button" class="button secondary" data-subgraph="view">查看子图 / 绑定参数</button>' : "")
        + '</div>' + renderSubgraphBindings(node)
        + '<p class="hint">' + escapeHtml(field.hint || "可在子图预览中点击内部节点将参数暴露为输入引脚。") + '</p></div>'
    } else if (editor === "provider-select") {
      const providers = Object.values(store.settingsSnapshot?.providers ?? {})
      const providerOptions: Array<[unknown, string]> = providers.length
        ? providers.map((p): [string, string] => [p.id ?? "", p.label || p.id || ""])
        : (options ?? []).map((opt): [unknown, string] => Array.isArray(opt) ? opt : [opt, opt])
      const currentVal = String(config[id] ?? providerOptions[0]?.[0] ?? "")
      const hasCurrent = providerOptions.some(([value]) => String(value) === currentVal)
      const allOptions = hasCurrent || !currentVal ? providerOptions : [...providerOptions, [currentVal, currentVal]]
      fields += '<div class="field"><label class="label-line" for="prop-' + escapeHtml(id) + '">' + escapeHtml(label) + '</label>'
        + '<span class="select-wrap"><select id="prop-' + escapeHtml(id) + '" data-config="' + escapeHtml(id) + '" data-field-type="' + escapeHtml(type) + '">'
        + allOptions.map(([value, title]) => '<option value="' + escapeHtml(value) + '"' + (String(value) === currentVal ? " selected" : "")
          + '>' + escapeHtml(title) + '</option>').join("") + '</select>' + icon("chevron") + '</span></div>'
    } else if (editor === "select") {
      fields += '<div class="field"><label class="label-line" for="prop-' + escapeHtml(id) + '">' + escapeHtml(label) + '</label>'
        + '<span class="select-wrap"><select id="prop-' + escapeHtml(id) + '" data-config="' + escapeHtml(id) + '" data-field-type="' + escapeHtml(type) + '">'
        + (options ?? []).map((entry) => {
          const [value, title] = Array.isArray(entry) ? entry : [entry, entry]
          return '<option value="' + escapeHtml(value) + '"' + (String(config[id]) === String(value) ? " selected" : "")
            + '>' + escapeHtml(title) + '</option>'
        }).join("") + '</select>' + icon("chevron") + '</span></div>'
    } else if (editor === "checkbox" || editor === "boolean") {
      fields += '<div class="field"><label class="check-pill" for="prop-' + escapeHtml(id) + '">'
        + '<input id="prop-' + escapeHtml(id) + '" type="checkbox" data-config="' + escapeHtml(id) + '" data-field-type="Boolean"'
        + (config[id] ? " checked" : "") + '><span>' + escapeHtml(label) + '</span></label></div>'
    } else if (editor === "number") {
      fields += '<div class="field"><label class="label-line" for="prop-' + escapeHtml(id) + '"><span>' + escapeHtml(label) + '</span>'
        + store.tag(type) + '</label><input id="prop-' + escapeHtml(id) + '" type="number" step="any" data-config="' + escapeHtml(id)
        + '" data-field-type="Number" value="' + escapeHtml(config[id] ?? "") + '"></div>'
    } else if (editor === "code" || editor === "json") {
      const rawVal = typeof config[id] === "string" ? config[id] : (config[id] === undefined ? "" : JSON.stringify(config[id], null, 2))
      fields += '<div class="field"><label class="label-line" for="prop-' + escapeHtml(id) + '"><span>' + escapeHtml(label) + '</span>'
        + store.tag(type) + '</label><textarea id="prop-' + escapeHtml(id) + '" class="field-code" data-config="' + escapeHtml(id)
        + '" data-field-type="' + escapeHtml(type) + '" data-field-editor="' + escapeHtml(editor) + '" rows="6" spellcheck="false">'
        + escapeHtml(rawVal) + '</textarea></div>'
    } else if (editor === "linked") {
      fields += '<div class="field"><div class="label-line">' + escapeHtml(label) + store.tag(type) + '</div>'
        + '<p class="hint">' + (field.multiple ? "可按顺序接入多个输出。" : "连接画布上的兼容引脚。") + '</p></div>'
    } else if (editor === "file") {
      fields += '<div class="field"><label class="label-line" for="prop-' + escapeHtml(id) + '">' + escapeHtml(label) + store.tag(type) + '</label>'
        + '<div class="file-control"><input id="prop-' + escapeHtml(id) + '" data-config="' + escapeHtml(id) + '" value="' + escapeHtml(config[id])
        + '"><button type="button" class="button secondary" data-pick-file="' + escapeHtml(id) + '">选择</button></div></div>'
    } else {
      fields += inputField(store, id, label, type, config[id], editor === "textarea")
    }
  }
  if (!fields) fields = '<p class="empty">此节点使用画布上的引脚连接。</p>'
  const breakpointToggle = manifest.mode !== "pure" && !manifest.entry
    ? '<label class="breakpoint-toggle"><input type="checkbox" data-toggle-breakpoint="1"'
      + (node.breakpoint ? " checked" : "") + '><span>执行到达前中断（断点 · F9）</span></label>'
    : ""
  const canCollapse = !manifest.missing && !manifest.entry && !manifest.variableAccess
    && manifest.subgraphRole !== "input" && manifest.subgraphRole !== "output"
  const collapseAction = canCollapse
    ? '<div class="workflow-controls" style="margin-top:10px"><button type="button" class="button secondary small" data-collapse-selected="1">折叠为子蓝图 (Ctrl+G)</button></div>'
    : ""
  return fields + breakpointToggle + collapseAction + '<div class="version-row"><span>节点版本</span><code>v' + escapeHtml(node.version ?? 1) + '</code></div>'
}

export function interfaceFields(store: StudioStore, node: NodeInstance): string {
  const customInIds = new Set((node.custom ?? []).map((port) => port.id))
  const customOutIds = new Set((node.customOutputs ?? []).map((port) => port.id))
  const sides: Array<[string, PortSide]> = [["输入", "in"], ["输出", "out"]]
  const sections = sides.map(([label, side]) => {
    const ports = store.pins(node, side)
    if (!ports.length) return ""
    return '<section class="port-group"><h4>' + label + '</h4>' + ports.map((port) => {
      const isCustomIn = side === "in" && customInIds.has(port.id)
      const isCustomOut = side === "out" && customOutIds.has(port.id)
      const isCustom = isCustomIn || isCustomOut
      const defaultLabel = port.defaultLabel
      const renamed = store.isPinRenamed(node, side, port.id)
      return '<div class="port-list-row">'
        + '<input class="port-label-input" type="text" maxlength="40" value="' + escapeHtml(port.label)
        + '" placeholder="' + escapeHtml(defaultLabel || port.label)
        + '" title="' + escapeHtml(isCustom ? "修改自定义引脚名称" : ("修改引脚显示名（默认：" + defaultLabel + "，清空恢复默认）"))
        + '" aria-label="引脚名称 ' + escapeHtml(port.label)
        + '" data-pin-label="1" data-pin-side="' + side + '" data-pin-id="' + escapeHtml(port.id) + '">'
        + store.tag(port.type)
        + '<span class="port-multiplicity">' + (port.multiple ? "多线" : "单线") + '</span>'
        + (renamed ? '<button type="button" class="icon-btn" title="恢复默认名称（' + escapeHtml(defaultLabel) + '）" aria-label="恢复默认名称 ' + escapeHtml(defaultLabel)
          + '" data-reset-pin-side="' + side + '" data-reset-pin-id="' + escapeHtml(port.id) + '">' + icon("undo") + '</button>' : "")
        + (isCustomIn ? '<button type="button" class="icon-btn" title="移除引脚" aria-label="移除 ' + escapeHtml(port.label)
          + '" data-remove-port="' + escapeHtml(port.id) + '">' + icon("close") + '</button>' : "")
        + (isCustomOut ? '<button type="button" class="icon-btn" title="移除输出引脚" aria-label="移除 ' + escapeHtml(port.label)
          + '" data-remove-output-port="' + escapeHtml(port.id) + '">' + icon("close") + '</button>' : "")
        + '</div>'
    }).join("") + '</section>'
  }).join("")

  const spec = store.specOf(node)
  const typeChoices = pinTypeOptions(store.wireTypes)
  const typeOptsHtml = typeChoices.map(([type, label]) => '<option value="' + escapeHtml(type) + '">' + escapeHtml(label) + '</option>').join("")
  let forms = ""
  if (spec.dynamicInputs) {
    forms += '<form class="port-form" data-port-side="in"><h4>自定义输入引脚</h4><div class="port-form-fields">'
      + '<input name="label" maxlength="24" placeholder="引脚名称" required aria-label="引脚名称">'
      + '<span class="select-wrap"><select name="type" aria-label="引脚类型">' + typeOptsHtml + '</select>' + icon("chevron") + '</span></div>'
      + '<label class="port-multiple-option"><input type="checkbox" name="multiple">允许多条连线</label>'
      + '<button class="button secondary" type="submit">' + icon("plus") + '添加输入引脚</button></form>'
  }
  if (spec.dynamicOutputs) {
    forms += '<form class="port-form" data-port-side="out"><h4>自定义输出引脚</h4><div class="port-form-fields">'
      + '<input name="label" maxlength="24" placeholder="字段名（对应返回对象键）" required aria-label="输出引脚名称">'
      + '<span class="select-wrap"><select name="type" aria-label="输出引脚类型">' + typeOptsHtml + '</select>' + icon("chevron") + '</span></div>'
      + '<button class="button secondary" type="submit">' + icon("plus") + '添加输出引脚</button></form>'
  }
  return sections + forms
}
