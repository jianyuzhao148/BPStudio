"use strict"
import { $, icon, tile, escapeHtml, formatDuration, phaseLabels } from "./icons.js"
import { nodeFields, readControl } from "./node-fields.js"
import { createEmptySubgraph, removeSubgraphPin, deleteSubgraph, countSubgraphCallers, wouldCreateCycle } from "./subgraphs.js"

export function createInspector(store, canvas, dialogs, callbacks) {
  const inspector = $("inspector")
  const catalog = $("catalog")
  const { registry, wireTypes, variableTypes, categories, portsSdk } = store

  function showLibrary(mode) {
    store.libraryTab = mode
    $("show-nodes").setAttribute("aria-selected", String(mode === "nodes"))
    $("show-variables").setAttribute("aria-selected", String(mode === "variables"))
    $("show-subgraphs")?.setAttribute("aria-selected", String(mode === "subgraphs"))
    $("catalog-search").hidden = $("catalog-hint").hidden = catalog.hidden = mode !== "nodes"
    $("variables-panel").hidden = mode !== "variables"
    if ($("subgraphs-panel")) $("subgraphs-panel").hidden = mode !== "subgraphs"
  }

  function renderCatalog() {
    const search = $("search").value.trim().toLowerCase()
    catalog.innerHTML = categories.map(([category, keys]) => {
      const matching = keys.filter((key) => (registry[key].label + " " + key + " " + category).toLowerCase().includes(search))
      if (!matching.length) return ""
      return '<details open><summary>' + icon("chevron") + escapeHtml(category) + '</summary><div class="catalog-list">'
        + matching.map((key) => {
          const def = registry[key]
          return '<button type="button" class="catalog-item" data-add="' + escapeHtml(key) + '" draggable="true">'
            + tile(def) + '<span>' + escapeHtml(def.label) + '</span><span class="add">' + icon("plus") + '</span></button>'
        }).join("") + '</div></details>'
    }).join("") || '<p class="empty">没有匹配的节点。</p>'
  }

  function renderVariableList() {
    $("variable-list").innerHTML = (store.graph.variables ?? []).map((variable) => '<button type="button" draggable="true" class="variable-row" data-variable="'
      + escapeHtml(variable.id) + '" aria-pressed="' + (variable.id === store.selectedVariable) + '"><i class="variable-dot '
      + store.wireClass(variable.type) + '"></i><span class="variable-label">' + escapeHtml(variable.name)
      + '</span>' + store.tag(variable.type) + '</button>').join("") || '<p class="variable-hint">还没有变量。</p>'
    const available = Boolean(store.getVariable(store.selectedVariable))
    $("get-variable").disabled = $("set-variable").disabled = !available
  }

  function renderSubgraphList() {
    const list = $("subgraph-list")
    if (!list) return
    const subgraphs = store.doc?.subgraphs ?? []
    const activeSgId = store.activeSubgraph?.id ?? ""
    list.innerHTML = subgraphs.map((sg) => {
      const inCount = (sg.inputs ?? []).length
      const outCount = (sg.outputs ?? []).length
      const isEditing = sg.id === activeSgId
      return '<button type="button" draggable="true" class="variable-row subgraph-row' + (isEditing ? " active-scope" : "")
        + '" data-subgraph-item="' + escapeHtml(sg.id) + '" aria-pressed="' + (sg.id === store.selectedSubgraph) + '"'
        + ' title="单击管理引脚，双击进入画布编辑，拖到画布添加调用">'
        + '<span class="subgraph-badge">' + icon("grid") + '</span>'
        + '<span class="variable-label">' + escapeHtml(sg.name) + '</span>'
        + '<span class="muted subgraph-meta">' + inCount + '入/' + outCount + '出</span></button>'
    }).join("") || '<p class="variable-hint">还没有子蓝图。点右上角 + 新建，或在画布框选节点按 Ctrl+G 折叠。</p>'
    const available = Boolean(store.getSubgraph(store.selectedSubgraph))
    if ($("call-subgraph")) $("call-subgraph").disabled = !available
    if ($("enter-subgraph")) $("enter-subgraph").disabled = !available
  }

  function editVariable(id) {
    store.selectedVariable = id
    store.selectedSubgraph = null
    store.setSelection([])
    store.selectedEdge = -1
    canvas.resetConnection()
    if (window.matchMedia("(max-width: 970px)").matches) {
      document.body.classList.remove("library-open")
      document.body.classList.add("inspector-open")
    }
    callbacks.render()
  }

  function editSubgraph(id) {
    if (!store.getSubgraph(id)) return
    store.selectedSubgraph = id
    store.selectedVariable = null
    store.setSelection([])
    store.selectedEdge = -1
    canvas.resetConnection()
    if (window.matchMedia("(max-width: 970px)").matches) {
      document.body.classList.remove("library-open")
      document.body.classList.add("inspector-open")
    }
    callbacks.render()
  }

  function inputField(key, label, type, value, multiline = false) {
    const field = multiline
      ? '<textarea id="prop-' + escapeHtml(key) + '" data-config="' + escapeHtml(key) + '" rows="5">' + escapeHtml(value) + '</textarea>'
      : '<input id="prop-' + escapeHtml(key) + '" data-config="' + escapeHtml(key) + '" data-field-type="' + escapeHtml(type)
        + '" value="' + escapeHtml(value) + '">'
    return '<div class="field"><label class="label-line" for="prop-' + escapeHtml(key) + '"><span>' + escapeHtml(label) + '</span>'
      + store.tag(type) + '</label>' + field + '</div>'
  }

  function linkedField(node, key, label, type) {
    const sources = store.edgesAt({ nodeId: node.id, pinId: key, side: "in" }).map(({ from }) => store.getNode(from.nodeId)).filter(Boolean)
    if (!sources.length) return ""
    return '<div class="field"><div class="label-line"><span>' + escapeHtml(label) + '</span>' + store.tag(type) + '</div>'
      + sources.map((source) => '<div class="connection">' + icon("link") + '<span>来自 '
        + escapeHtml(store.nodeName(source)) + '</span></div>').join("") + '</div>'
  }

  function renderSubgraphBindings(node) {
    const bindings = node.config.bindings ?? {}
    const entries = Object.entries(bindings).filter(([pinId]) => node.custom.some((port) => port.id === pinId))
    if (!entries.length) return ""
    return '<div class="binding-list">' + entries.map(([pinId, target]) => {
      const port = node.custom.find((item) => item.id === pinId)
      return '<div class="binding-row"><span>' + escapeHtml(port?.label ?? pinId) + ' → <code>#'
        + escapeHtml(target.nodeId) + "." + escapeHtml(target.input) + '</code></span>'
        + '<button type="button" class="icon-btn" data-remove-port="' + escapeHtml(pinId) + '" title="解除参数绑定" aria-label="解除参数绑定">'
        + icon("close") + '</button></div>'
    }).join("") + '</div>'
  }

  function propertyFields(node) {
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
    const config = { ...manifest.defaults, ...node.config }
    let fields = ""
    if (manifest.subgraphRole === "input" || manifest.subgraphRole === "output") {
      if (store.activeSubgraph) {
        return renderSubgraphSignatureSection(store.activeSubgraph, { compact: true })
      }
    }
    if (manifest.subgraphRole === "call") {
      const subgraphs = store.doc?.subgraphs ?? []
      const currentId = String(config.subgraphId ?? "")
      const targetSg = store.getSubgraph(currentId)
      const activeScopeId = store.activeSubgraph?.id ?? null
      fields += '<div class="field"><label class="label-line" for="prop-subgraph-select"><span>调用的子蓝图</span></label>'
        + '<span class="select-wrap"><select id="prop-subgraph-select" data-call-subgraph-select="1">'
        + '<option value="">请选择子蓝图…</option>'
        + subgraphs.map((sg) => {
          const cyclic = wouldCreateCycle(store.doc, activeScopeId, sg.id)
          return '<option value="' + escapeHtml(sg.id) + '"' + (sg.id === currentId ? " selected" : "")
            + (cyclic ? " disabled" : "") + '>' + escapeHtml(sg.name + (cyclic ? "（递归冲突）" : "")) + '</option>'
        }).join("")
        + '</select>' + icon("chevron") + '</span></div>'
      if (targetSg) {
        fields += '<div class="workflow-controls" style="margin-bottom:12px">'
          + '<button type="button" class="button primary small" data-enter-subgraph-id="' + escapeHtml(targetSg.id) + '">进入编辑子蓝图</button>'
          + '<button type="button" class="button secondary small" data-edit-subgraph-id="' + escapeHtml(targetSg.id) + '">管理引脚签名</button>'
          + '</div>'
        for (const pin of targetSg.inputs ?? []) {
          const linked = linkedField(node, pin.id, pin.label || pin.id, pin.type)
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
            fields += inputField(pin.id, pin.label || pin.id, pin.type, config[pin.id] ?? "")
          }
        }
      }
      return fields + '<div class="version-row"><span>节点版本</span><code>v' + escapeHtml(node.version ?? 1) + '</code></div>'
    }
    const variable = manifest.variableAccess && store.getVariable(node.config.variableId)
    if (variable) {
      fields += '<div class="field"><div class="label-line"><span>' + escapeHtml(variable.name) + '</span>'
        + store.tag(variable.type) + '</div><button type="button" class="button secondary" data-edit-variable="' + escapeHtml(variable.id) + '">编辑变量</button></div>'
    }
    for (const field of nodeFields(store, node)) {
      const { id, label, type, editor, options, fileTitle } = field
      const linked = linkedField(node, id, label, type)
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
        const providerId = config.agentId === "inline" ? (config.provider || "codex") : (profile?.provider || "codex")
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
        const active = new Set(Array.isArray(config[id]) ? config[id] : [])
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
        const active = new Set(Array.isArray(config[id]) ? config[id] : [])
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
          + '<p class="hint">可在子图预览中点击内部节点将参数暴露为输入引脚；执行器地址请在「服务设置」配置。</p></div>'
      } else if (editor === "select") {
        fields += '<div class="field"><label class="label-line" for="prop-' + escapeHtml(id) + '">' + escapeHtml(label) + '</label>'
          + '<span class="select-wrap"><select id="prop-' + escapeHtml(id) + '" data-config="' + escapeHtml(id) + '" data-field-type="' + escapeHtml(type) + '">'
          + options.map(([value, title]) => '<option value="' + escapeHtml(value) + '"' + (String(config[id]) === String(value) ? " selected" : "")
            + '>' + escapeHtml(title) + '</option>').join("") + '</select>' + icon("chevron") + '</span></div>'
      } else if (editor === "linked") {
        fields += '<div class="field"><div class="label-line">' + escapeHtml(label) + store.tag(type) + '</div>'
          + '<p class="hint">' + (field.multiple ? "可按顺序接入多个输出。" : "连接画布上的兼容引脚。") + '</p></div>'
      } else if (editor === "file") {
        fields += '<div class="field"><label class="label-line" for="prop-' + escapeHtml(id) + '">' + escapeHtml(label) + store.tag(type) + '</label>'
          + '<div class="file-control"><input id="prop-' + escapeHtml(id) + '" data-config="' + escapeHtml(id) + '" value="' + escapeHtml(config[id])
          + '"><button type="button" class="button secondary" data-pick-file="' + escapeHtml(id) + '">选择</button></div></div>'
      } else {
        fields += inputField(id, label, type, config[id], editor === "textarea")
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
    return fields + breakpointToggle + collapseAction + '<div class="version-row"><span>节点版本</span><code>v' + node.version + '</code></div>'
  }

  function interfaceFields(node) {
    const bindings = store.getBindings()
    const customIds = new Set(node.custom.map((port) => port.id))
    const sections = [["输入", "in"], ["输出", "out"]].map(([label, side]) => {
      const ports = store.pins(node, side, bindings)
      if (!ports.length) return ""
      return '<section class="port-group"><h4>' + label + '</h4>' + ports.map((port) => {
        const isCustom = side === "in" && customIds.has(port.id)
        const defaultLabel = store.defaultPinLabel(node, side, port.id, bindings)
        const renamed = store.isPinRenamed(node, side, port.id)
        return '<div class="port-list-row">'
          + '<input class="port-label-input" type="text" maxlength="40" value="' + escapeHtml(port.label)
          + '" placeholder="' + escapeHtml(defaultLabel || port.label)
          + '" title="' + escapeHtml(isCustom ? "修改自定义引脚名称" : ("修改引脚显示名（默认：" + defaultLabel + "，清空恢复默认）"))
          + '" aria-label="引脚名称 ' + escapeHtml(port.label)
          + '" data-pin-label="1" data-pin-side="' + side + '" data-pin-id="' + escapeHtml(port.id) + '">'
          + store.tag(port.type)
          + '<span class="port-multiplicity">' + (store.acceptsMultiple(port, side) ? "多线" : "单线") + '</span>'
          + (renamed ? '<button type="button" class="icon-btn" title="恢复默认名称（' + escapeHtml(defaultLabel) + '）" aria-label="恢复默认名称 ' + escapeHtml(defaultLabel)
            + '" data-reset-pin-side="' + side + '" data-reset-pin-id="' + escapeHtml(port.id) + '">' + icon("undo") + '</button>' : "")
          + (isCustom ? '<button type="button" class="icon-btn" title="移除引脚" aria-label="移除 ' + escapeHtml(port.label)
            + '" data-remove-port="' + escapeHtml(port.id) + '">' + icon("close") + '</button>' : "")
          + '</div>'
      }).join("") + '</section>'
    }).join("")
    if (!store.specOf(node).dynamicInputs) return sections
    const typeChoices = [...Object.keys(wireTypes).filter((type) => type !== "Exec"), "Any"]
    return sections + '<form class="port-form"><h4>自定义输入引脚</h4><div class="port-form-fields">'
      + '<input name="label" maxlength="24" placeholder="引脚名称" required aria-label="引脚名称">'
      + '<span class="select-wrap"><select name="type" aria-label="引脚类型">'
      + typeChoices.map((type) => '<option value="' + escapeHtml(type) + '">' + escapeHtml(type) + '</option>').join("")
      + '</select>' + icon("chevron") + '</span></div>'
      + '<label class="port-multiple-option"><input type="checkbox" name="multiple">允许多条连线</label>'
      + '<button class="button secondary" type="submit">' + icon("plus") + '添加引脚</button></form>'
  }

  function pinTypeOptions() {
    const base = Object.entries(wireTypes)
      .filter(([type]) => type !== "Exec")
      .map(([type, [, label]]) => [type, label + " (" + type + ")"])
    base.push(["Text[]", "文本列表 (Text[])"], ["Number[]", "数值列表 (Number[])"], ["Any", "任意类型 (Any)"])
    const seen = new Set()
    return base.filter(([t]) => {
      if (seen.has(t)) return false
      seen.add(t)
      return true
    })
  }

  function renderSubgraphSignatureSection(sg, options = {}) {
    const typeOpts = pinTypeOptions().map(([value, label]) =>
      '<option value="' + escapeHtml(value) + '">' + escapeHtml(label) + '</option>').join("")
    const renderSide = (side, title, list) =>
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

    const callers = countSubgraphCallers(store.doc, sg.id)
    const actionsHtml = options.compact
      ? ""
      : '<div class="workflow-controls" style="margin-bottom:12px">'
        + '<button type="button" class="button primary small" data-enter-subgraph-id="' + escapeHtml(sg.id) + '">进入画布编辑</button>'
        + '<button type="button" class="button secondary small" data-call-subgraph-id="' + escapeHtml(sg.id) + '">添加到当前画布</button>'
        + '</div>'
    const deleteHtml = options.compact
      ? ""
      : '<button type="button" id="delete-subgraph" data-delete-subgraph="' + escapeHtml(sg.id) + '" class="button secondary variable-delete"'
        + (callers > 0 ? ' title="当前有 ' + callers + ' 个节点调用此子蓝图"' : "") + '>删除子蓝图' + (callers > 0 ? "（被调用 " + callers + " 次）" : "") + '</button>'

    return actionsHtml
      + '<div class="field"><label for="subgraph-name" class="label-line"><span>子蓝图名称</span><span class="muted">'
      + (sg.nodes?.length ?? 0) + ' 个节点</span></label>'
      + '<input id="subgraph-name" data-sg-name="' + escapeHtml(sg.id) + '" maxlength="80" value="' + escapeHtml(sg.name) + '"></div>'
      + renderSide("in", "输入引脚", sg.inputs ?? [])
      + renderSide("out", "输出引脚", sg.outputs ?? [])
      + deleteHtml
  }

  function renderSubgraphInspector(sg) {
    inspector.innerHTML = '<div class="inspector-head">' + tile({ style: "flow", glyph: "grid" })
      + '<div><h3>' + escapeHtml(sg.name) + '</h3><p class="type-id">子蓝图 · ' + escapeHtml(sg.id) + '</p></div></div>'
      + '<section class="inspector-body">' + renderSubgraphSignatureSection(sg, { compact: false }) + '</section>'
  }

  function renderVariableInspector(variable) {
    const type = variableTypes[variable.type]
    const value = variable.defaultValue
    const id = ' id="variable-default" data-var-field="defaultValue"'
    let valueControl
    if (type.editor === "boolean") {
      valueControl = '<span class="select-wrap"><select' + id + '><option value="true"' + (value ? " selected" : "")
        + '>真</option><option value="false"' + (!value ? " selected" : "") + '>假</option></select>' + icon("chevron") + '</span>'
    } else if (type.editor === "json") {
      valueControl = '<textarea' + id + ' rows="5">' + escapeHtml(JSON.stringify(value, null, 2)) + '</textarea>'
    } else if (type.editor === "image" || type.editor === "file-ref") {
      valueControl = '<div class="file-control"><input' + id + ' value="' + escapeHtml(value?.path ?? "")
        + '" placeholder="选择或输入文件路径"><button type="button" class="button secondary" data-var-pick-file="1">选择</button></div>'
    } else {
      valueControl = '<input' + id + (type.editor === "number" ? ' type="number" step="any"' : "") + ' value="' + escapeHtml(value) + '">'
    }
    inspector.innerHTML = '<div class="inspector-head">' + tile({ style: "data", glyph: "variable" })
      + '<div><h3>' + escapeHtml(variable.name) + '</h3><p class="type-id">蓝图变量</p></div></div>'
      + '<section class="inspector-body"><div class="field"><label for="variable-name" class="label-line">名称</label>'
      + '<input id="variable-name" data-var-field="name" maxlength="80" value="' + escapeHtml(variable.name) + '"></div>'
      + '<div class="field"><label for="variable-type" class="label-line">类型</label><span class="select-wrap">'
      + '<select id="variable-type" data-var-field="type">' + Object.entries(variableTypes).map(([key, meta]) =>
        '<option value="' + escapeHtml(key) + '"' + (key === variable.type ? " selected" : "") + '>' + escapeHtml(meta.label) + '</option>'
      ).join("") + '</select>' + icon("chevron") + '</span></div>'
      + '<div class="field"><label for="variable-default" class="label-line"><span>默认值</span>'
      + store.tag(variable.type) + '</label>' + valueControl + '<p class="hint">每次运行从这个值开始。</p></div>'
      + '<button type="button" id="delete-variable" class="button secondary variable-delete">删除变量</button></section>'
  }

  function formatLoopLabel(entry) {
    const base = "第 " + entry.visit + " 次"
    if (!entry.loopPath?.length) return base
    return base + " · 循环 [" + entry.loopPath.map((step) => step.index).join("/") + "]"
  }

  function progressFields(node) {
    const def = store.specOf(node)
    const record = store.nodeRun(node.id)
    const current = store.getNodeActivation(node.id)
    const steps = current?.steps ?? def.steps.map(({ label }) => ({ label, phase: "idle" }))
    const phase = current?.phase ?? "idle"
    const status = phaseLabels[phase]
    const total = def.steps.length
    const complete = current?.complete ?? 0
    const count = complete + " / " + steps.length + " 步"
    const glyphByPhase = { completed: "check", failed: "close", stopped: "stop" }
    const rail = total
      ? '<div class="progress-rail" role="progressbar" aria-valuemin="0" aria-valuemax="' + total + '" aria-valuenow="' + complete
        + '"><span style="--progress:' + 100 * complete / total + '%"></span></div>'
      : ""
    const iterationSelect = record && record.history.length > 1
      ? '<div class="field progress-iterations"><label class="label-line" for="progress-iteration"><span>执行轨迹</span>'
        + '<span class="muted">共 ' + record.history.length + ' 次</span></label><span class="select-wrap"><select id="progress-iteration">'
        + record.history.map((entry) => '<option value="' + escapeHtml(entry.activationId) + '"'
          + (entry.activationId === current?.activationId ? " selected" : "") + '>'
          + escapeHtml(formatLoopLabel(entry) + " · " + phaseLabels[entry.phase]) + '</option>').join("")
        + '</select>' + icon("chevron") + '</span></div>'
      : ""
    const outputs = current?.outputs && Object.keys(current.outputs).length
      ? '<div class="progress-outputs"><h4>输出数据预览</h4>' + Object.entries(current.outputs).map(([key, preview]) =>
        '<div class="output-row"><span>' + escapeHtml(key) + '</span><code title="' + escapeHtml(preview) + '">'
        + escapeHtml(preview) + '</code></div>').join("") + '</div>'
      : ""
    return '<section class="progress-summary phase-' + phase + '">'
      + '<div class="progress-summary-title"><strong>执行进度</strong><span class="progress-state">' + status + '</span></div>'
      + rail + '<div class="progress-meta"><span>' + count + '</span>'
      + (current?.visit > 1 ? '<span>第 ' + current.visit + ' 次执行</span>' : "")
      + (current?.elapsed !== undefined ? '<span>' + formatDuration(current.elapsed) + '</span>' : "") + '</div></section>'
      + iterationSelect
      + outputs
      + '<ol class="progress-steps" aria-label="执行步骤">' + steps.map((step, index) => {
        const stepGlyph = glyphByPhase[step.phase]
        const isActive = step.phase === "running"
        return '<li class="progress-step phase-' + step.phase + '"' + (isActive ? ' aria-current="step"' : "") + '>'
          + '<span class="step-marker" aria-hidden="true">' + (stepGlyph ? icon(stepGlyph) : index + 1) + '</span>'
          + '<div class="step-content"><div class="step-heading"><strong>' + escapeHtml(step.label) + '</strong>'
          + '<span class="step-status">' + phaseLabels[step.phase] + '</span></div>'
          + (step.detail ? '<p>' + escapeHtml(step.detail) + '</p>' : "") + '</div></li>'
      }).join("") + '</ol>'
  }

  function renderInspector() {
    const subgraph = store.getSubgraph(store.selectedSubgraph)
    if (subgraph) {
      $("inspector-title").textContent = "子蓝图签名"
      renderSubgraphInspector(subgraph)
      return
    }
    const variable = store.getVariable(store.selectedVariable)
    $("inspector-title").textContent = variable ? "变量属性" : "节点属性"
    if (variable) {
      renderVariableInspector(variable)
      return
    }
    const node = store.getNode(store.selected)
    if (!node) {
      inspector.innerHTML = '<div class="inspector-body"><p class="empty">选择画布上的节点查看属性。</p></div>'
      return
    }
    const def = store.specOf(node)
    const tabs = [["properties", "属性"], ["interface", "引脚"], ["progress", "进度"]]
    const fields = { properties: propertyFields, interface: interfaceFields, progress: progressFields }
    inspector.innerHTML = '<div class="inspector-head">' + tile(def) + '<div><h3>' + escapeHtml(store.nodeName(node)) + '</h3><p class="type-id">'
      + escapeHtml(node.typeId) + '</p></div></div><div class="tabs" role="tablist" aria-label="节点设置">'
      + tabs.map(([id, label]) => '<button id="tab-' + id + '" type="button" role="tab" data-tab="' + id + '" aria-selected="'
        + (store.inspectorTab === id) + '">' + label + '</button>').join("")
      + '</div><section class="inspector-body" role="tabpanel" aria-labelledby="tab-' + store.inspectorTab + '"'
      + (store.inspectorTab === "progress" ? ' id="node-progress-panel"' : "") + '>' + fields[store.inspectorTab](node) + '</section>'
  }

  function refreshProgressPanel(node) {
    if (node.id === store.selected && store.inspectorTab === "progress") {
      const panel = $("node-progress-panel")
      const current = store.getNode(store.selected)
      if (panel && current) panel.innerHTML = progressFields(current)
    }
  }

  async function changeVariable(input, overrideValue) {
    const current = store.getVariable(store.selectedVariable)
    if (!current) return
    const tab = store.activeTab
    const activeSgId = store.activeSubgraph?.id ?? null
    const before = store.snapshotDoc()
    const proposed = JSON.parse(before)
    const proposedScope = activeSgId
      ? (proposed.subgraphs ?? []).find((sg) => sg.id === activeSgId)
      : proposed
    if (!proposedScope) return
    const variable = (proposedScope.variables ?? []).find(({ id }) => id === current.id)
    if (!variable) return
    const field = input.dataset.varField
    let removed = 0
    if (field === "name") variable.name = input.value.trim()
    else if (field === "defaultValue") {
      const editor = variableTypes[current.type].editor
      if (overrideValue !== undefined) variable.defaultValue = overrideValue
      else if (editor === "json") variable.defaultValue = JSON.parse(input.value)
      else if (editor === "number") variable.defaultValue = input.valueAsNumber
      else if (editor === "image") variable.defaultValue = { kind: "image", path: input.value.trim() }
      else if (editor === "file-ref") variable.defaultValue = { kind: "file", path: input.value.trim() }
      else variable.defaultValue = editor === "boolean" ? input.value === "true" : input.value
    } else if (field === "type" && input.value !== current.type) {
      variable.type = input.value
      variable.defaultValue = structuredClone(variableTypes[variable.type].initial)
      const bindings = portsSdk.inferTypeBindings({ ...proposedScope, subgraphs: proposed.subgraphs ?? [] }, registry, undefined, activeSgId ? proposedScope : null)
      const byId = new Map(proposedScope.nodes.map((node) => [node.id, node]))
      const lookupPort = (ref, side) => {
        const node = byId.get(ref.nodeId)
        const bound = (proposedScope.variables ?? []).find(({ id }) => id === node.config.variableId)
        const spec = store.specOf(node)
        const targetSg = spec.subgraphRole === "call"
          ? (proposed.subgraphs ?? []).find((sg) => sg.id === node.config.subgraphId) ?? null
          : (spec.subgraphRole && activeSgId ? proposedScope : null)
        return portsSdk.resolvePorts(node, spec, bound, bindings.get(node.id) ?? null, targetSg)[side]
          .find(({ id }) => id === ref.pinId)
      }
      for (const node of proposedScope.nodes) {
        if (node.config.variableId === variable.id && store.specOf(node).variableAccess === "set") {
          node.config.value = structuredClone(variable.defaultValue)
        }
      }
      proposedScope.edges = proposedScope.edges.filter(({ from, to }) => {
        const out = lookupPort(from, "out")
        const inp = lookupPort(to, "in")
        return out && inp && portsSdk.typesCompatible(out.type, inp.type)
      })
      removed = store.graph.edges.length - proposedScope.edges.length
    }
    let validated
    try {
      validated = await store.bridge.validate(proposed)
    } catch (error) {
      if (tab === store.activeTab && store.selectedVariable === current.id) renderInspector()
      throw error
    }
    if (store.activeTab !== tab || store.snapshotDoc() !== before || JSON.stringify(validated) === before) return
    store.checkpoint(before)
    store.doc = validated
    store.syncScope()
    store.selectedEdge = -1
    canvas.resetConnection()
    store.saveGraph()
    if (field === "type") callbacks.render()
    else {
      canvas.renderNodes()
      renderVariableList()
      if (store.selectedVariable === current.id) {
        const title = inspector.querySelector(".inspector-head h3")
        if (title) title.textContent = variable.name
      }
    }
    if (removed) store.toast("类型已更新，已移除 " + removed + " 条不兼容的连线。可撤销。")
  }

  $("show-nodes").onclick = () => showLibrary("nodes")
  $("show-variables").onclick = () => showLibrary("variables")
  if ($("show-subgraphs")) $("show-subgraphs").onclick = () => showLibrary("subgraphs")
  $("search").addEventListener("input", renderCatalog)
  catalog.addEventListener("click", (event) => {
    const item = event.target.closest("[data-add]")
    if (item) canvas.addNode(item.dataset.add, canvas.screenToWorld(canvas.viewport.clientWidth * .48, canvas.viewport.clientHeight * .47))
  })
  catalog.addEventListener("dragstart", (event) => {
    const item = event.target.closest("[data-add]")
    if (item) {
      event.dataTransfer.setData("text/blueprint-node", item.dataset.add)
      event.dataTransfer.effectAllowed = "copy"
    }
  })
  $("add-variable").onclick = () => {
    store.checkpoint()
    let name = "新变量"
    let suffix = 1
    while (store.graph.variables.some((item) => item.name === name)) name = "新变量 " + ++suffix
    const variable = { id: crypto.randomUUID(), name, type: "Text", defaultValue: "" }
    store.graph.variables.push(variable)
    editVariable(variable.id)
    store.saveGraph()
    $("variable-name")?.select()
  }
  $("variable-list").addEventListener("click", (event) => {
    const row = event.target.closest("[data-variable]")
    if (row) editVariable(row.dataset.variable)
  })
  $("variable-list").addEventListener("dragstart", (event) => {
    const row = event.target.closest("[data-variable]")
    if (!row) return
    event.dataTransfer.setData("text/blueprint-variable", row.dataset.variable)
    event.dataTransfer.effectAllowed = "copy"
  })
  $("get-variable").onclick = () => canvas.addVariableNode(store.getVariable(store.selectedVariable), "get", canvas.centerPoint())
  $("set-variable").onclick = () => canvas.addVariableNode(store.getVariable(store.selectedVariable), "set", canvas.centerPoint())

  if ($("add-subgraph")) {
    $("add-subgraph").onclick = () => {
      store.checkpoint()
      const sg = createEmptySubgraph(store.doc)
      store.saveGraph()
      editSubgraph(sg.id)
      $("subgraph-name")?.select()
      store.toast("已创建子蓝图「" + sg.name + "」")
    }
  }
  $("subgraph-list")?.addEventListener("click", (event) => {
    const row = event.target.closest("[data-subgraph-item]")
    if (row) editSubgraph(row.dataset.subgraphItem)
  })
  $("subgraph-list")?.addEventListener("dblclick", (event) => {
    const row = event.target.closest("[data-subgraph-item]")
    if (row) callbacks.onEnterSubgraph?.(row.dataset.subgraphItem)
  })
  $("subgraph-list")?.addEventListener("dragstart", (event) => {
    const row = event.target.closest("[data-subgraph-item]")
    if (!row) return
    event.dataTransfer.setData("text/blueprint-subgraph", row.dataset.subgraphItem)
    event.dataTransfer.effectAllowed = "copy"
  })
  if ($("call-subgraph")) $("call-subgraph").onclick = () => canvas.addSubgraphCall(store.selectedSubgraph, canvas.centerPoint())
  if ($("enter-subgraph")) $("enter-subgraph").onclick = () => callbacks.onEnterSubgraph?.(store.selectedSubgraph)

  inspector.addEventListener("click", (event) => {
    const refreshNodeModels = event.target.closest("[data-refresh-node-models]")
    if (refreshNodeModels) {
      const providerId = refreshNodeModels.dataset.refreshNodeModels
      store.safe(async () => {
        const res = await store.refreshProviderModels(providerId)
        renderInspector()
        store.toast(res.message || "模型列表已刷新")
      })()
      return
    }
    const openSettings = event.target.closest("[data-open-settings]")
    if (openSettings) {
      store.safe(() => dialogs.openSettingsDialog(openSettings.dataset.openSettings))()
      return
    }
    const edit = event.target.closest("[data-edit-variable]")
    if (edit) {
      showLibrary("variables")
      editVariable(edit.dataset.editVariable)
      return
    }
    const varPick = event.target.closest("[data-var-pick-file]")
    if (varPick) {
      const variable = store.getVariable(store.selectedVariable)
      if (!variable) return
      store.safe(async () => {
        const path = await store.bridge.file(store.activeTab.id)
        if (!path) return
        const input = $("variable-default")
        if (input) input.value = path
        const kind = variable.type === "Image" ? "image" : "file"
        await changeVariable({ dataset: { varField: "defaultValue" } }, { kind, path })
        renderInspector()
      })()
      return
    }
    if (event.target.closest("#delete-variable")) {
      const variable = store.getVariable(store.selectedVariable)
      if (!variable) return
      const bindings = new Set(store.graph.nodes.filter((node) => node.config.variableId === variable.id).map((node) => node.id))
      if (!confirm("删除变量「" + variable.name + "」" + (bindings.size ? "及其 " + bindings.size + " 个取值或赋值节点" : "") + "？")) return
      store.checkpoint()
      store.graph.variables = store.graph.variables.filter((item) => item !== variable)
      store.graph.nodes = store.graph.nodes.filter((node) => !bindings.has(node.id))
      store.graph.edges = store.graph.edges.filter((edge) => !bindings.has(edge.from.nodeId) && !bindings.has(edge.to.nodeId))
      store.selectedVariable = null
      canvas.resetConnection()
      store.saveGraph()
      callbacks.render()
      return
    }
    const file = event.target.closest("[data-pick-file]")
    const subgraph = event.target.closest("[data-subgraph]")
    if (file || subgraph) {
      const node = store.getNode(store.selected)
      if (!node) return
      store.safe(async () => {
        if (file) {
          const path = await store.bridge.file(store.activeTab.id)
          if (!path || store.getNode(node.id) !== node) return
          store.checkpoint()
          node.config[file.dataset.pickFile] = path
          canvas.clearMediaCache()
          store.saveGraph()
          callbacks.render()
        } else if (subgraph.dataset.subgraph === "view") {
          const view = await store.bridge.inspectNode(node.typeId, node.config)
          if (!view) throw new Error("此节点没有可预览的子图")
          dialogs.showSubgraph(node, view)
        } else {
          const picked = await store.bridge.pickJson(store.activeTab.id, subgraph.dataset.subgraphTitle)
          if (!picked || store.getNode(node.id) !== node) return
          const fieldId = subgraph.dataset.subgraphField || "workflow"
          const candidate = { ...node.config, [fieldId]: picked.data, workflowName: picked.name }
          const view = await store.bridge.inspectNode(node.typeId, candidate)
          if (!view) throw new Error("所选 JSON 不符合此节点的子图格式")
          store.checkpoint()
          node.config[fieldId] = picked.data
          node.config.workflowName = picked.name
          node.name = picked.name
          store.saveGraph()
          callbacks.render()
          dialogs.showSubgraph(node, view)
        }
      })()
      return
    }
    const tab = event.target.closest("[data-tab]")
    if (tab) {
      store.inspectorTab = tab.dataset.tab
      renderInspector()
      inspector.querySelector('[data-tab="' + store.inspectorTab + '"]')?.focus()
      return
    }
    if (event.target.closest("[data-collapse-selected]")) {
      canvas.collapseSelection()
      return
    }
    const enterSg = event.target.closest("[data-enter-subgraph-id]")
    if (enterSg) {
      callbacks.onEnterSubgraph?.(enterSg.dataset.enterSubgraphId)
      return
    }
    const editSg = event.target.closest("[data-edit-subgraph-id]")
    if (editSg) {
      showLibrary("subgraphs")
      editSubgraph(editSg.dataset.editSubgraphId)
      return
    }
    const callSg = event.target.closest("[data-call-subgraph-id]")
    if (callSg) {
      canvas.addSubgraphCall(callSg.dataset.callSubgraphId, canvas.centerPoint())
      return
    }
    const delSg = event.target.closest("[data-delete-subgraph]")
    if (delSg) {
      const sgId = delSg.dataset.deleteSubgraph
      const sg = store.getSubgraph(sgId)
      if (!sg) return
      const callers = countSubgraphCallers(store.doc, sgId)
      if (callers > 0) {
        store.toast("仍有 " + callers + " 个调用节点引用「" + sg.name + "」，请先移除对应调用节点")
        return
      }
      if (!confirm("删除子蓝图「" + sg.name + "」？此操作可撤销。")) return
      store.checkpoint()
      deleteSubgraph(store.doc, sgId)
      if (store.subgraphStack.includes(sgId)) {
        const idx = store.subgraphStack.indexOf(sgId)
        store.subgraphStack = store.subgraphStack.slice(0, idx)
      }
      store.selectedSubgraph = null
      store.syncScope()
      store.saveGraph()
      callbacks.render()
      store.toast("已删除子蓝图「" + sg.name + "」")
      return
    }
    const delSgPin = event.target.closest("[data-sg-del-pin]")
    if (delSgPin) {
      const sg = store.getSubgraph(delSgPin.dataset.sgId)
      if (!sg) return
      store.checkpoint()
      removeSubgraphPin(store.doc, sg, delSgPin.dataset.sgDelPin, delSgPin.dataset.sgPinId)
      store.selectedEdge = -1
      canvas.resetConnection()
      store.saveGraph()
      callbacks.render()
      return
    }
    const resetPin = event.target.closest("[data-reset-pin-id]")
    if (resetPin) {
      const node = store.getNode(store.selected)
      if (!node) return
      const before = store.snapshotDoc()
      if (store.renamePin(node, resetPin.dataset.resetPinSide, resetPin.dataset.resetPinId, "")) {
        store.checkpoint(before)
        store.saveGraph()
        callbacks.render()
      }
      return
    }
    const button = event.target.closest("[data-remove-port]")
    if (!button) return
    const node = store.getNode(store.selected)
    if (!node) return
    const id = button.dataset.removePort
    store.checkpoint()
    node.custom = node.custom.filter((port) => port.id !== id)
    store.graph.edges = store.graph.edges.filter(({ to }) => to.nodeId !== node.id || to.pinId !== id)
    if (node.config.bindings && Object.hasOwn(node.config.bindings, id)) {
      const next = { ...node.config.bindings }
      delete next[id]
      node.config.bindings = next
    }
    delete node.config[id]
    store.selectedEdge = -1
    canvas.resetConnection()
    store.saveGraph()
    callbacks.render()
  })

  let propertyBefore
  inspector.addEventListener("focusin", (event) => {
    if (event.target.matches("[data-config], [data-sg-name], [data-pin-label], [data-sg-pin-label]")) {
      propertyBefore = store.snapshotDoc()
      if (event.target.matches("[data-pin-label], [data-sg-pin-label]")) {
        event.target.dataset.origLabel = event.target.value
      }
    }
  })
  inspector.addEventListener("input", (event) => {
    const input = event.target
    if (input.dataset.pinLabel) {
      const node = store.getNode(store.selected)
      if (!node) return
      const side = input.dataset.pinSide
      const pinId = input.dataset.pinId
      if (store.renamePin(node, side, pinId, input.value)) {
        canvas.renderNodes()
        store.saveGraph()
      }
      return
    }
    if (input.dataset.sgPinLabel) {
      const sg = store.getSubgraph(input.dataset.sgId)
      if (!sg) return
      if (store.renameSubgraphPin(sg, input.dataset.sgPinSide, input.dataset.sgPinId, input.value)) {
        canvas.renderNodes()
        store.saveGraph()
      }
      return
    }
    if (input.dataset.sgName) {
      const sg = store.getSubgraph(input.dataset.sgName)
      const val = input.value.trim()
      if (!sg || !val) return
      sg.name = val
      for (const scope of [store.doc, ...(store.doc.subgraphs ?? [])]) {
        for (const n of scope.nodes ?? []) {
          if (n.typeId === "flow.subgraph" && n.config?.subgraphId === sg.id) {
            n.name = val
          }
        }
      }
      const title = inspector.querySelector(".inspector-head h3")
      if (title && store.selectedSubgraph === sg.id) title.textContent = val
      renderSubgraphList()
      canvas.renderBreadcrumb()
      canvas.renderNodes()
      store.saveGraph()
      return
    }
    if (!input.dataset.config || input.tagName === "SELECT") return
    const node = store.getNode(store.selected)
    if (!node) return
    node.config[input.dataset.config] = readControl(input)
    store.saveGraph()
    canvas.renderNodes()
  })
  inspector.addEventListener("change", (event) => {
    const input = event.target
    if (input.dataset.pinLabel) {
      const node = store.getNode(store.selected)
      if (!node) return
      const side = input.dataset.pinSide
      const pinId = input.dataset.pinId
      store.renamePin(node, side, pinId, input.value)
      if (propertyBefore && propertyBefore !== store.snapshotDoc()) store.checkpoint(propertyBefore)
      propertyBefore = store.snapshotDoc()
      store.saveGraph()
      callbacks.render()
      return
    }
    if (input.dataset.sgPinLabel) {
      const sg = store.getSubgraph(input.dataset.sgId)
      if (!sg) return
      const side = input.dataset.sgPinSide
      const pinId = input.dataset.sgPinId
      const listKey = side === "in" ? "inputs" : "outputs"
      const current = (sg[listKey] ?? []).find((p) => p.id === pinId)
      if (!input.value.trim()) {
        if (current) input.value = current.label || current.id
        return
      }
      store.renameSubgraphPin(sg, side, pinId, input.value)
      if (propertyBefore && propertyBefore !== store.snapshotDoc()) store.checkpoint(propertyBefore)
      propertyBefore = store.snapshotDoc()
      store.saveGraph()
      callbacks.render()
      return
    }
    if (input.dataset.sgName) {
      const sg = store.getSubgraph(input.dataset.sgName)
      if (!sg) return
      const val = input.value.trim()
      if (!val) {
        input.value = sg.name
        return
      }
      if (propertyBefore && propertyBefore !== store.snapshotDoc()) store.checkpoint(propertyBefore)
      sg.name = val
      for (const scope of [store.doc, ...(store.doc.subgraphs ?? [])]) {
        for (const n of scope.nodes ?? []) {
          if (n.typeId === "flow.subgraph" && n.config?.subgraphId === sg.id) {
            n.name = val
          }
        }
      }
      propertyBefore = store.snapshotDoc()
      store.saveGraph()
      callbacks.render()
      return
    }
    if (input.dataset.callSubgraphSelect) {
      const node = store.getNode(store.selected)
      if (!node) return
      const nextId = input.value
      if (nextId && wouldCreateCycle(store.doc, store.activeSubgraph?.id ?? null, nextId)) {
        store.toast("不能递归调用当前子蓝图或其祖先子蓝图")
        renderInspector()
        return
      }
      store.checkpoint()
      node.config.subgraphId = nextId
      const targetSg = store.getSubgraph(nextId)
      if (targetSg) node.name = targetSg.name
      const validIn = new Set(["in", ...(targetSg?.inputs ?? []).map((p) => p.id)])
      const validOut = new Set(["done", "failed", "error", ...(targetSg?.outputs ?? []).map((p) => p.id)])
      store.graph.edges = store.graph.edges.filter((e) =>
        (e.to.nodeId !== node.id || validIn.has(e.to.pinId))
        && (e.from.nodeId !== node.id || validOut.has(e.from.pinId)))
      store.selectedEdge = -1
      canvas.resetConnection()
      store.saveGraph()
      callbacks.render()
      return
    }
    if (input.dataset.toggleBreakpoint) {
      const node = store.getNode(store.selected)
      if (node) canvas.toggleBreakpoint(node.id)
      return
    }
    if (input.dataset.modelOverride) {
      const node = store.getNode(store.selected)
      if (!node) return
      const fieldId = input.dataset.modelOverride
      const customEl = $("prop-" + fieldId + "-custom")
      if (input.value === "__custom__") {
        if (customEl) { customEl.hidden = false; customEl.focus() }
        return
      }
      if (customEl) customEl.hidden = true
      store.checkpoint()
      node.config[fieldId] = input.value
      store.saveGraph()
      callbacks.render()
      return
    }
    if (input.dataset.agentSelect) {
      const node = store.getNode(store.selected)
      if (!node) return
      store.checkpoint()
      const fieldId = input.dataset.agentSelect
      node.config[fieldId] = input.value
      const profile = (store.settingsSnapshot?.agents ?? []).find((item) => item.id === input.value)
      node.config.agentName = profile ? profile.name : ("内联 · " + (node.config.provider || "codex"))
      store.saveGraph()
      callbacks.render()
      return
    }
    if (input.dataset.arrayToggle) {
      const node = store.getNode(store.selected)
      if (!node) return
      store.checkpoint()
      const key = input.dataset.arrayToggle
      const current = new Set(Array.isArray(node.config[key]) ? node.config[key] : [])
      if (input.checked) current.add(input.value)
      else current.delete(input.value)
      node.config[key] = [...current]
      store.saveGraph()
      canvas.renderNodes()
      return
    }
    if (input.id === "progress-iteration") {
      const record = store.nodeRun(store.selected)
      if (record) {
        record.selectedActivation = input.value
        const node = store.getNode(store.selected)
        if (node) refreshProgressPanel(node)
      }
      return
    }
    if (input.dataset.varField) {
      if (input.tagName === "SELECT") store.safe(() => changeVariable(input))()
      return
    }
    const node = store.getNode(store.selected)
    if (!node || !input.dataset.config) return
    if (input.tagName === "SELECT") store.checkpoint()
    else if (propertyBefore && propertyBefore !== store.snapshotDoc()) store.checkpoint(propertyBefore)
    node.config[input.dataset.config] = readControl(input)
    propertyBefore = store.snapshotDoc()
    if (input.tagName !== "SELECT") {
      store.saveGraph()
      canvas.renderNodes()
      return
    }
    store.saveGraph()
    callbacks.render()
  })
  inspector.addEventListener("focusout", (event) => {
    if (event.target.matches("[data-var-field]:not(select)")) store.safe(() => changeVariable(event.target))()
  })
  inspector.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && event.target.matches("input[data-var-field], input[data-sg-name], input[data-pin-label], input[data-sg-pin-label]")) {
      event.preventDefault()
      event.target.blur()
    } else if (event.key === "Escape" && event.target.matches("input[data-pin-label], input[data-sg-pin-label]")) {
      event.preventDefault()
      const input = event.target
      const orig = input.dataset.origLabel ?? ""
      if (input.dataset.pinLabel) {
        const node = store.getNode(store.selected)
        if (node) store.renamePin(node, input.dataset.pinSide, input.dataset.pinId, orig)
      } else if (input.dataset.sgPinLabel) {
        const sg = store.getSubgraph(input.dataset.sgId)
        if (sg) store.renameSubgraphPin(sg, input.dataset.sgPinSide, input.dataset.sgPinId, orig)
      }
      input.value = orig
      propertyBefore = store.snapshotDoc()
      store.saveGraph()
      callbacks.render()
    }
  })
  inspector.addEventListener("submit", (event) => {
    if (event.target.matches(".sg-pin-form")) {
      event.preventDefault()
      const side = event.target.dataset.sgAddPin
      const sg = store.getSubgraph(event.target.dataset.sgId)
      if (!sg) return
      const form = new FormData(event.target)
      const label = String(form.get("label") ?? "").trim()
      const type = String(form.get("type") ?? "Text")
      if (!label) return
      store.checkpoint()
      const listKey = side === "in" ? "inputs" : "outputs"
      sg[listKey] ??= []
      const usedIds = new Set(["in", "done", "failed", "error", ...sg[listKey].map((p) => p.id)])
      let pinId = (side === "in" ? "in_" : "out_") + crypto.randomUUID().slice(0, 6)
      while (usedIds.has(pinId)) pinId = (side === "in" ? "in_" : "out_") + crypto.randomUUID().slice(0, 6)
      sg[listKey].push({ id: pinId, label, type })
      store.saveGraph()
      callbacks.render()
      inspector.querySelector('.sg-pin-form[data-sg-add-pin="' + side + '"] [name="label"]')?.focus()
      return
    }
    if (!event.target.matches(".port-form")) return
    event.preventDefault()
    const form = new FormData(event.target)
    const label = String(form.get("label") ?? "").trim()
    if (!label) return
    store.checkpoint()
    const node = store.getNode(store.selected)
    node.custom.push(store.pin("custom-" + crypto.randomUUID().slice(0, 8), label, form.get("type"), form.has("multiple")))
    store.saveGraph()
    callbacks.render()
    inspector.querySelector('[name="label"]')?.focus()
  })

  function syncConfigControl(node, id) {
    if (store.selected !== node.id) return
    const control = inspector.querySelector('[data-config="' + CSS.escape(id) + '"]')
    if (control) control.value = node.config[id]
  }

  return { showLibrary, renderCatalog, renderVariableList, renderSubgraphList, editVariable, editSubgraph, renderInspector, refreshProgressPanel, syncConfigControl }
}
