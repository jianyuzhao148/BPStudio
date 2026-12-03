"use strict"
import { $, icon, escapeHtml } from "./icons.js"

const subNodeWidth = 165
const subNodeHeader = 46
const subPinHeight = 18
const subPinY = (index) => subNodeHeader + subPinHeight * (index + .5)

function subNodeHeight(node, showPins) {
  return subNodeHeader + (showPins ? Math.max(node.inputs.length, node.outputs.length) * subPinHeight : 0)
}

function curve(start, end) {
  const handle = Math.max(31, Math.abs(end.x - start.x) * .44)
  return "M" + start.x + "," + start.y + " C" + (start.x + handle) + "," + start.y
    + " " + (end.x - handle) + "," + end.y + " " + end.x + "," + end.y
}

export function createDialogs(store, callbacks) {
  let subState = null
  let subPan = null

  function currentBoundPin(node, internalNodeId, inputName) {
    const bindings = node?.config?.bindings ?? {}
    for (const [pinId, target] of Object.entries(bindings)) {
      if (target?.nodeId === internalNodeId && target?.input === inputName) return pinId
    }
    return null
  }

  function applySubViewBox() {
    if (!subState) return
    const svg = $("subgraph-canvas").querySelector("svg")
    if (!svg) return
    const { x, y, w, h } = subState.box
    svg.setAttribute("viewBox", [x, y, w, h].map((n) => n.toFixed(1)).join(" "))
  }

  function renderSubgraphSidebar() {
    const sidebar = $("subgraph-inspector")
    if (!subState) return
    const { node, view, selectedId } = subState
    const internal = view.nodes.find((item) => item.id === selectedId)
    const heading = internal ? '<h3>' + escapeHtml(internal.title) + '</h3>'
      + '<p class="type-id">#' + escapeHtml(internal.id) + (internal.classType ? " · " + escapeHtml(internal.classType) : "") + '</p>' : ""
    if (view.format === "blueprint") {
      if (!internal) {
        sidebar.innerHTML = '<p class="empty">这个子蓝图没有节点。</p>'
        return
      }
      const pins = (label, entries) => entries.length ? '<section class="subgraph-detail"><h4>' + label + '</h4>'
        + entries.map((pin) => '<div class="subgraph-param-head"><span>' + escapeHtml(pin.name) + '</span>' + store.tag(pin.suggestedType) + '</div>').join("")
        + '</section>' : ""
      const parameters = internal.parameters.map(({ name, value }) => '<div class="subgraph-param"><strong>'
        + escapeHtml(name) + '</strong><code>' + escapeHtml(typeof value === "string" ? value : JSON.stringify(value, null, 2)) + '</code></div>').join("")
      sidebar.innerHTML = heading + pins("输入引脚", internal.inputs) + pins("输出引脚", internal.outputs)
        + (parameters ? '<section class="subgraph-detail"><h4>参数</h4>' + parameters + '</section>' : "")
      return
    }
    if (!internal) {
      sidebar.innerHTML = '<p class="empty">点击左侧子图中的节点，查看其内部参数'
        + (view.bindable ? "并一键绑定为外层蓝图的输入引脚。" : "。") + '</p>'
        + (!view.bindable ? '<p class="hint">当前为编辑器格式子图（只读预览）。如需绑定参数并提交执行，请从 ComfyUI 导出 API Format JSON。</p>' : "")
      return
    }
    const inputs = internal.inputs ?? []
    const bindable = view.bindable && Boolean(node) && Boolean(store.registry[node.typeId]?.dynamicInputs)
    sidebar.innerHTML = heading + '<div style="margin-top:12px">'
      + (inputs.length ? inputs.map((inp) => {
        const boundPinId = bindable ? currentBoundPin(node, internal.id, inp.name) : null
        const preview = inp.linked ? "来自内部连线" : JSON.stringify(inp.value)
        return '<div class="subgraph-param"><div class="subgraph-param-head"><strong>' + escapeHtml(inp.name) + '</strong>'
          + store.tag(inp.suggestedType ?? "Text") + '</div>'
          + '<code title="' + escapeHtml(preview) + '">' + escapeHtml(preview) + '</code>'
          + (bindable && !inp.linked
            ? (boundPinId
              ? '<button type="button" class="button secondary small" data-sub-unbind="' + escapeHtml(boundPinId) + '">已绑定 · 解除引脚</button>'
              : '<button type="button" class="button secondary small" data-sub-bind="' + escapeHtml(inp.name)
                + '" data-sub-type="' + escapeHtml(inp.suggestedType ?? "Text") + '">暴露为输入引脚</button>')
            : "")
          + '</div>'
      }).join("") : '<p class="empty">此内部节点没有可配置参数。</p>')
      + '</div>'
  }

  function renderSubgraphSvg() {
    if (!subState) return
    const { view, selectedId } = subState
    const showPins = view.format === "blueprint"
    const byId = new Map(view.nodes.map((node) => [node.id, node]))
    const pinPoint = (node, pinId, side) => {
      const pins = side === "out" ? node.outputs : node.inputs
      const index = showPins ? pins.findIndex((pin) => pin.id === pinId) : -1
      return { x: node.x + (side === "out" ? subNodeWidth : 0), y: node.y + (index < 0 ? subNodeHeader / 2 : subPinY(index)) }
    }
    const edges = view.edges.map(({ from, to, fromPin, toPin, type }) => {
      const start = byId.get(from)
      const end = byId.get(to)
      if (!start || !end) return ""
      const kind = type ? " sub-edge-typed " + store.wireClass(type) : ""
      return '<path class="sub-edge' + kind + '" d="' + curve(pinPoint(start, fromPin, "out"), pinPoint(end, toPin, "in")) + '"/>'
    })
    const renderPins = (pins, outgoing) => pins.map((pin, index) => {
      const y = subPinY(index)
      const x = outgoing ? subNodeWidth : 0
      const chars = Array.from(pin.name)
      const label = chars.length > 6 ? chars.slice(0, 5).join("") + "…" : pin.name
      return '<g class="sub-node-pin ' + store.wireClass(pin.suggestedType) + '"><title>' + escapeHtml(pin.name + " · " + pin.suggestedType) + '</title>'
        + '<circle cx="' + x + '" cy="' + y + '" r="3"/><text x="' + (outgoing ? x - 8 : 8) + '" y="' + (y + 4)
        + '" text-anchor="' + (outgoing ? "end" : "start") + '">' + escapeHtml(label) + '</text></g>'
    }).join("")
    const cards = view.nodes.map((node) => {
      const chars = Array.from(node.title)
      const title = chars.slice(0, 19).join("") + (chars.length > 19 ? "…" : "")
      const selected = node.id === selectedId
      return '<g class="sub-node-group' + (selected ? " selected" : "") + '" data-sub-node="' + escapeHtml(node.id)
        + '" transform="translate(' + node.x + " " + node.y + ')"><title>' + escapeHtml(node.title) + '</title>'
        + '<rect class="sub-node" width="' + subNodeWidth + '" height="' + subNodeHeight(node, showPins) + '" rx="9"/>'
        + '<circle class="sub-node-accent" cx="13" cy="23" r="3"/>'
        + '<text x="25" y="28">' + escapeHtml(title) + '</text>'
        + (showPins ? renderPins(node.inputs, false) + renderPins(node.outputs, true) : "") + '</g>'
    })
    const { x, y, w, h } = subState.box
    $("subgraph-canvas").innerHTML = '<svg viewBox="' + [x, y, w, h].join(" ") + '" role="img" aria-label="子图节点与连线">'
      + edges.join("") + cards.join("") + '</svg>'
  }

  function showSubgraph(node, view) {
    if (!view) return
    const showPins = view.format === "blueprint"
    const bounds = view.nodes.reduce((box, item) => ({
      minX: Math.min(box.minX, item.x), minY: Math.min(box.minY, item.y),
      maxX: Math.max(box.maxX, item.x + subNodeWidth), maxY: Math.max(box.maxY, item.y + subNodeHeight(item, showPins)),
    }), { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity })
    const initialBox = view.nodes.length ? {
      x: bounds.minX - 36,
      y: bounds.minY - 28,
      w: Math.max(240, bounds.maxX - bounds.minX + 72),
      h: Math.max(160, bounds.maxY - bounds.minY + 56),
    } : { x: 0, y: 0, w: 240, h: 160 }
    subState = { node, view, initialBox, box: { ...initialBox }, selectedId: view.nodes[0]?.id ?? null }
    $("subgraph-title").textContent = view.title || "子图预览"
    $("subgraph-count").textContent = view.nodes.length + " 个节点 · " + view.edges.length + " 条连线 · "
      + (showPins ? "内嵌子蓝图（只读）" : view.format === "api" ? "API Format（支持参数绑定）" : "编辑器格式（只读）")
    renderSubgraphSvg()
    renderSubgraphSidebar()
    if (!$("subgraph-dialog").open) $("subgraph-dialog").showModal()
  }

  const openEmbeddedSubgraph = store.safe(async (node) => {
    const tab = store.activeTab
    const id = node.config.subgraphId
    const view = await store.bridge.inspectNode(node.typeId, { subgraphId: id }, { subgraphs: store.graph.subgraphs })
    if (store.activeTab !== tab || store.getNode(node.id) !== node || node.config.subgraphId !== id) return
    if (!view) throw new Error("找不到此节点引用的子蓝图")
    showSubgraph(null, view)
  })

  const subCanvas = $("subgraph-canvas")
  subCanvas.addEventListener("pointerdown", (event) => {
    if (!subState || event.button !== 0) return
    const card = event.target.closest("[data-sub-node]")
    if (card) {
      subState.selectedId = card.dataset.subNode
      renderSubgraphSvg()
      renderSubgraphSidebar()
      return
    }
    subPan = { x: event.clientX, y: event.clientY, box: { ...subState.box }, pointer: event.pointerId }
    subCanvas.classList.add("panning")
    subCanvas.setPointerCapture(event.pointerId)
  })
  subCanvas.addEventListener("pointermove", (event) => {
    if (!subPan || !subState) return
    const rect = subCanvas.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    const dx = (event.clientX - subPan.x) * (subPan.box.w / rect.width)
    const dy = (event.clientY - subPan.y) * (subPan.box.h / rect.height)
    subState.box.x = subPan.box.x - dx
    subState.box.y = subPan.box.y - dy
    applySubViewBox()
  })
  const stopSubPan = () => { subPan = null; subCanvas.classList.remove("panning") }
  subCanvas.addEventListener("pointerup", stopSubPan)
  subCanvas.addEventListener("pointercancel", stopSubPan)
  subCanvas.addEventListener("wheel", (event) => {
    if (!subState) return
    event.preventDefault()
    const factor = Math.exp(event.deltaY * .0014)
    const rect = subCanvas.getBoundingClientRect()
    const rx = (event.clientX - rect.left) / Math.max(1, rect.width)
    const ry = (event.clientY - rect.top) / Math.max(1, rect.height)
    const nextW = Math.min(subState.initialBox.w * 4, Math.max(160, subState.box.w * factor))
    const nextH = nextW * (subState.box.h / subState.box.w)
    subState.box.x += (subState.box.w - nextW) * rx
    subState.box.y += (subState.box.h - nextH) * ry
    subState.box.w = nextW
    subState.box.h = nextH
    applySubViewBox()
  }, { passive: false })

  $("subgraph-reset").onclick = () => {
    if (!subState) return
    subState.box = { ...subState.initialBox }
    applySubViewBox()
  }
  $("close-subgraph").onclick = () => $("subgraph-dialog").close()

  $("subgraph-inspector").addEventListener("click", (event) => {
    if (!subState?.node) return
    const bindBtn = event.target.closest("[data-sub-bind]")
    const unbindBtn = event.target.closest("[data-sub-unbind]")
    const node = store.getNode(subState.node.id)
    if (!node) return
    if (bindBtn) {
      const internal = subState.view.nodes.find((item) => item.id === subState.selectedId)
      if (!internal) return
      const inputName = bindBtn.dataset.subBind
      const pinType = bindBtn.dataset.subType || "Text"
      const pinId = "bind-" + crypto.randomUUID().slice(0, 8)
      store.checkpoint()
      node.custom.push(store.pin(pinId, internal.title + "." + inputName, pinType, false))
      node.config.bindings = { ...(node.config.bindings ?? {}), [pinId]: { nodeId: internal.id, input: inputName } }
      store.saveGraph()
      callbacks.render()
      renderSubgraphSidebar()
      store.toast("已将 #" + internal.id + "." + inputName + " 绑定为输入引脚")
    } else if (unbindBtn) {
      const pinId = unbindBtn.dataset.subUnbind
      store.checkpoint()
      node.custom = node.custom.filter((port) => port.id !== pinId)
      store.graph.edges = store.graph.edges.filter(({ to }) => to.nodeId !== node.id || to.pinId !== pinId)
      if (node.config.bindings) {
        const next = { ...node.config.bindings }
        delete next[pinId]
        node.config.bindings = next
      }
      delete node.config[pinId]
      store.saveGraph()
      callbacks.render()
      renderSubgraphSidebar()
      store.toast("已解除子图参数绑定")
    }
  })

  function keyBadgeHtml(hasStored, hasEnv) {
    const ok = hasStored || hasEnv
    const text = hasStored ? "已保存密钥" : hasEnv ? "使用环境变量" : "未配置"
    return '<span class="key-badge' + (ok ? " ok" : "") + '">' + text + '</span>'
  }

  let settingsTab = "agents"
  let editingAgentId = null
  let editingSkillId = null
  let editingMcpId = null
  const probeResults = new Map()

  function renderProbeHtml(key) {
    const res = probeResults.get(key)
    if (!res) return ""
    const toolsHtml = Array.isArray(res.tools) && res.tools.length
      ? '<ul class="mcp-tools-list">' + res.tools.map((t) =>
        '<li><code>' + escapeHtml(t.name) + '</code><span>' + escapeHtml(t.description || "") + '</span></li>'
      ).join("") + '</ul>'
      : ""
    return '<div class="probe-result ' + (res.ok ? "ok" : "fail") + '">' + escapeHtml(res.message) + toolsHtml + '</div>'
  }

  function updateComfyProbe(kind, result, container = $(kind + "-probe")) {
    if (!container?.isConnected) return
    const key = kind + ":"
    probeResults.set(key, result)
    container.innerHTML = renderProbeHtml(key)
  }

  function providerLabel(id) {
    return store.settingsSnapshot?.providers?.[id]?.label ?? id
  }

  function renderModelPickerHtml({ selectId, selectName, providerId, authMode, currentValue = "", allowEmpty = true, emptyLabel = "跟随默认模型" }) {
    const models = store.getProviderModels(providerId, authMode)
    const val = String(currentValue ?? "").trim()
    const inList = models.some((m) => m.id === val)
    const isCustom = Boolean(val) && !inList
    const options = []
    if (allowEmpty) {
      options.push('<option value=""' + (!val ? " selected" : "") + '>' + escapeHtml(emptyLabel) + '</option>')
    }
    for (const m of models) {
      options.push('<option value="' + escapeHtml(m.id) + '"' + (val === m.id ? " selected" : "") + '>' + escapeHtml(m.label || m.id) + '</option>')
    }
    options.push('<option value="__custom__"' + (isCustom ? " selected" : "") + '>自定义模型 ID…</option>')
    return '<span class="select-wrap"><select id="' + escapeHtml(selectId) + '" name="' + escapeHtml(selectName)
      + '" data-model-select="' + escapeHtml(selectId) + '">' + options.join("") + '</select>' + icon("chevron") + '</span>'
      + '<input id="' + escapeHtml(selectId) + '-custom" name="' + escapeHtml(selectName)
      + 'Custom" placeholder="输入自定义模型 ID（如 gpt-6.2-sol）" value="' + escapeHtml(isCustom ? val : "")
      + '"' + (isCustom ? "" : " hidden") + ' style="margin-top:6px">'
  }

  function readModelPickerValue(selectId) {
    const sel = $(selectId)
    if (!sel) return ""
    if (sel.value === "__custom__") return $(selectId + "-custom")?.value.trim() ?? ""
    return sel.value.trim()
  }

  function repopulateModelSelect(selectId, providerId, authMode, currentValue, allowEmpty, emptyLabel) {
    const sel = $(selectId)
    const customInput = $(selectId + "-custom")
    if (!sel) return
    const models = store.getProviderModels(providerId, authMode)
    const val = String(currentValue ?? "").trim()
    const inList = models.some((m) => m.id === val)
    const isCustom = Boolean(val) && !inList
    const opts = []
    if (allowEmpty) {
      opts.push('<option value=""' + (!val ? " selected" : "") + '>' + escapeHtml(emptyLabel) + '</option>')
    }
    for (const m of models) {
      opts.push('<option value="' + escapeHtml(m.id) + '"' + (val === m.id ? " selected" : "") + '>' + escapeHtml(m.label || m.id) + '</option>')
    }
    opts.push('<option value="__custom__"' + (isCustom ? " selected" : "") + '>自定义模型 ID…</option>')
    sel.innerHTML = opts.join("")
    if (customInput) {
      customInput.hidden = !isCustom
      if (isCustom) customInput.value = val
    }
  }

  function renderSettingsTabs() {
    for (const btn of $("settings-tabs").querySelectorAll("[data-settings-tab]")) {
      btn.setAttribute("aria-selected", String(btn.dataset.settingsTab === settingsTab))
    }
  }

  function renderAgentsSettings(s) {
    const editing = editingAgentId ? s.agents.find((a) => a.id === editingAgentId) : null
    const listHtml = s.agents.length
      ? '<div class="entity-list">' + s.agents.map((agent) =>
        '<div class="entity-card"><div class="entity-card-main"><strong>' + escapeHtml(agent.name) + '</strong>'
        + '<div class="entity-meta"><span class="key-badge ok">' + escapeHtml(providerLabel(agent.provider)) + '</span>'
        + (agent.model ? '<code>' + escapeHtml(agent.model) + '</code>' : '<span>默认模型</span>')
        + '<span>Skills: ' + (agent.skills?.length ?? 0) + '</span>'
        + '<span>MCP: ' + (agent.mcpServers?.length ?? 0) + '</span></div></div>'
        + '<div class="entity-card-actions">'
        + '<button type="button" class="button secondary small" data-edit-agent="' + escapeHtml(agent.id) + '">编辑</button>'
        + '<button type="button" class="button danger small" data-del-agent="' + escapeHtml(agent.id) + '">删除</button>'
        + '</div></div>'
      ).join("") + '</div>'
      : '<p class="empty">还没有 Agent 配置，请在下方创建。</p>'

    const skillsCheckboxes = s.skills.length
      ? '<div class="check-grid">' + s.skills.map((skill) =>
        '<label class="check-pill"><input type="checkbox" name="agentSkills" value="' + escapeHtml(skill.id) + '"'
        + (editing?.skills?.includes(skill.id) ? " checked" : "") + '><span>' + escapeHtml(skill.name) + '</span></label>'
      ).join("") + '</div>'
      : '<p class="hint">尚未创建 Skill，可先在「Skills」标签页添加。</p>'

    const mcpCheckboxes = s.mcpServers.length
      ? '<div class="check-grid">' + s.mcpServers.map((mcp) =>
        '<label class="check-pill"><input type="checkbox" name="agentMcp" value="' + escapeHtml(mcp.id) + '"'
        + (editing?.mcpServers?.includes(mcp.id) ? " checked" : "") + '><span>' + escapeHtml(mcp.name)
        + ' (' + escapeHtml(mcp.transport) + ')</span></label>'
      ).join("") + '</div>'
      : '<p class="hint">尚未配置 MCP 服务，可先在「MCP 服务」标签页添加。</p>'

    return listHtml + '<form id="agent-form" class="entity-form">'
      + '<h3>' + (editing ? "编辑 Agent：" + escapeHtml(editing.name) : "创建新 Agent（Codex / Gemini / DeepSeek / Claude / 自定义）") + '</h3>'
      + '<input type="hidden" name="entityId" value="' + escapeHtml(editing?.id ?? "") + '">'
      + '<div class="field"><label class="label-line" for="ag-name">Agent 名称</label><input id="ag-name" name="name" required placeholder="例如：DeepSeek 代码审查 Agent" value="' + escapeHtml(editing?.name ?? "") + '"></div>'
      + '<div class="field"><label class="label-line" for="ag-provider">底层模型服务（Provider）</label><span class="select-wrap"><select id="ag-provider" name="provider">'
      + Object.values(s.providers).map((p) => '<option value="' + escapeHtml(p.id) + '"' + ((editing?.provider ?? "codex") === p.id ? " selected" : "") + '>' + escapeHtml(p.label) + '</option>').join("")
      + '</select>' + icon("chevron") + '</span></div>'
      + '<div class="field"><label class="label-line" for="ag-model">指定模型</label>'
      + renderModelPickerHtml({
        selectId: "ag-model",
        selectName: "model",
        providerId: editing?.provider ?? "codex",
        currentValue: editing?.model ?? "",
        allowEmpty: true,
        emptyLabel: "跟随该服务默认模型",
      }) + '</div>'
      + '<div class="field"><label class="label-line" for="ag-system">系统提示词（System Prompt）</label><textarea id="ag-system" name="systemPrompt" rows="3" placeholder="定义该 Agent 的角色与行为准则…">' + escapeHtml(editing?.systemPrompt ?? "") + '</textarea></div>'
      + '<div class="field"><div class="label-line">绑定 Skills</div>' + skillsCheckboxes + '</div>'
      + '<div class="field"><div class="label-line">绑定 MCP 服务</div>' + mcpCheckboxes + '</div>'
      + '<div class="field"><label class="label-line" for="ag-steps">最大工具调用轮次</label><input id="ag-steps" name="maxSteps" type="number" min="1" max="20" value="' + escapeHtml(editing?.maxSteps ?? 8) + '"></div>'
      + '<div class="dialog-actions">'
      + (editing ? '<button type="button" class="button secondary small" id="cancel-edit-agent">取消编辑</button>' : "")
      + '<button type="submit" class="button primary small" id="save-agent-btn">' + (editing ? "更新 Agent" : "创建 Agent") + '</button>'
      + '</div></form>'
  }

  function renderSkillsSettings(s) {
    const editing = editingSkillId ? s.skills.find((item) => item.id === editingSkillId) : null
    const listHtml = s.skills.length
      ? '<div class="entity-list">' + s.skills.map((skill) =>
        '<div class="entity-card"><div class="entity-card-main"><strong>' + escapeHtml(skill.name) + '</strong>'
        + '<div class="entity-meta"><code>' + escapeHtml(skill.id) + '</code>'
        + (skill.description ? '<span>' + escapeHtml(skill.description) + '</span>' : "") + '</div></div>'
        + '<div class="entity-card-actions">'
        + '<button type="button" class="button secondary small" data-edit-skill="' + escapeHtml(skill.id) + '">编辑</button>'
        + '<button type="button" class="button danger small" data-del-skill="' + escapeHtml(skill.id) + '">删除</button>'
        + '</div></div>'
      ).join("") + '</div>'
      : '<p class="empty">尚未创建 Skill。桌面/CLI 也会自动扫描工作目录下的 skills/*/SKILL.md。</p>'

    return listHtml + '<form id="skill-form" class="entity-form">'
      + '<h3>' + (editing ? "编辑 Skill：" + escapeHtml(editing.name) : "新建 Skill（适用于全部 Agent）") + '</h3>'
      + '<input type="hidden" name="entityId" value="' + escapeHtml(editing?.id ?? "") + '">'
      + '<div class="field"><label class="label-line" for="sk-name">Skill 名称</label><input id="sk-name" name="name" required placeholder="例如：代码审查规范" value="' + escapeHtml(editing?.name ?? "") + '"></div>'
      + '<div class="field"><label class="label-line" for="sk-desc">简介</label><input id="sk-desc" name="description" placeholder="一句话说明适用场景" value="' + escapeHtml(editing?.description ?? "") + '"></div>'
      + '<div class="field"><label class="label-line" for="sk-content">指令正文（Markdown）</label><textarea id="sk-content" name="content" rows="5" required placeholder="输入该 Skill 的步骤、规则和输出格式要求…">' + escapeHtml(editing?.content ?? "") + '</textarea></div>'
      + '<div class="dialog-actions">'
      + (editing ? '<button type="button" class="button secondary small" id="cancel-edit-skill">取消编辑</button>' : "")
      + '<button type="submit" class="button primary small" id="save-skill-btn">' + (editing ? "更新 Skill" : "添加 Skill") + '</button>'
      + '</div></form>'
  }

  function renderMcpSettings(s) {
    const editing = editingMcpId ? s.mcpServers.find((item) => item.id === editingMcpId) : null
    const transport = editing?.transport ?? "http"
    const listHtml = s.mcpServers.length
      ? '<div class="entity-list">' + s.mcpServers.map((mcp) =>
        '<div class="entity-card"><div class="entity-card-main"><strong>' + escapeHtml(mcp.name) + '</strong>'
        + '<div class="entity-meta"><span class="key-badge ok">' + escapeHtml(mcp.transport.toUpperCase()) + '</span>'
        + '<code>' + escapeHtml(mcp.transport === "stdio" ? [mcp.command, ...(mcp.args ?? [])].join(" ") : mcp.url) + '</code>'
        + (mcp.hasAuthToken ? '<span class="key-badge ok">已存 Token</span>' : "") + '</div>'
        + renderProbeHtml("mcp:" + mcp.id) + '</div>'
        + '<div class="entity-card-actions">'
        + '<button type="button" class="button secondary small" data-probe-mcp="' + escapeHtml(mcp.id) + '">测试 / 工具</button>'
        + '<button type="button" class="button secondary small" data-edit-mcp="' + escapeHtml(mcp.id) + '">编辑</button>'
        + '<button type="button" class="button danger small" data-del-mcp="' + escapeHtml(mcp.id) + '">删除</button>'
        + '</div></div>'
      ).join("") + '</div>'
      : '<p class="empty">尚未配置 MCP 服务器。支持 Streamable HTTP MCP（双端）与本地 Stdio MCP（桌面/CLI）。</p>'

    return listHtml + '<form id="mcp-form" class="entity-form">'
      + '<h3>' + (editing ? "编辑 MCP 服务：" + escapeHtml(editing.name) : "添加 MCP 服务（全部 Agent 通用）") + '</h3>'
      + '<input type="hidden" name="entityId" value="' + escapeHtml(editing?.id ?? "") + '">'
      + '<div class="field"><label class="label-line" for="mcp-name">服务名称</label><input id="mcp-name" name="name" required placeholder="例如：文件系统 MCP / 数据库 MCP" value="' + escapeHtml(editing?.name ?? "") + '"></div>'
      + '<div class="field"><label class="label-line" for="mcp-transport">传输方式</label><span class="select-wrap"><select id="mcp-transport" name="transport">'
      + '<option value="http"' + (transport === "http" ? " selected" : "") + '>HTTP / Streamable MCP（桌面 + Web）</option>'
      + '<option value="stdio"' + (transport === "stdio" ? " selected" : "") + '>Stdio 本地进程（仅桌面 / CLI）</option>'
      + '</select></span></div>'
      + '<div class="field" data-mcp-kind="http"' + (transport === "stdio" ? " hidden" : "") + '><label class="label-line" for="mcp-url">MCP Endpoint URL</label><input id="mcp-url" name="url" placeholder="http://127.0.0.1:3001/mcp" value="' + escapeHtml(editing?.url ?? "") + '"></div>'
      + '<div class="field" data-mcp-kind="http"' + (transport === "stdio" ? " hidden" : "") + '><label class="label-line" for="mcp-token"><span>Bearer Token（可选）</span>' + (editing ? keyBadgeHtml(editing.hasAuthToken, false) : "") + '</label><input id="mcp-token" name="authToken" type="password" autocomplete="off" placeholder="留空表示保持当前 Token"></div>'
      + '<div class="field" data-mcp-kind="stdio"' + (transport !== "stdio" ? " hidden" : "") + '><label class="label-line" for="mcp-cmd">启动命令（Command）</label><input id="mcp-cmd" name="command" placeholder="例如：npx" value="' + escapeHtml(editing?.command ?? "") + '"></div>'
      + '<div class="field" data-mcp-kind="stdio"' + (transport !== "stdio" ? " hidden" : "") + '><label class="label-line" for="mcp-args">命令参数（空格分隔）</label><input id="mcp-args" name="args" placeholder="例如：-y @modelcontextprotocol/server-filesystem ." value="' + escapeHtml((editing?.args ?? []).join(" ")) + '"></div>'
      + '<div class="dialog-actions">'
      + (editing ? '<button type="button" class="button secondary small" id="cancel-edit-mcp">取消编辑</button>' : "")
      + '<button type="submit" class="button primary small" id="save-mcp-btn">' + (editing ? "更新 MCP" : "添加 MCP") + '</button>'
      + '</div></form>'
  }

  function renderProvidersSettings(s) {
    const providerBlocks = ["codex", "gemini", "deepseek", "anthropic", "custom"].map((id) => {
      const p = s.providers[id]
      if (id === "codex") {
        const isCli = p.authMode === "codex-cli"
        const sandbox = p.sandbox === "workspace-write" ? "workspace-write" : "read-only"
        return '<section class="settings-section"><div class="label-line" style="margin-bottom:10px"><h3 style="margin:0">' + escapeHtml(p.label) + '</h3>'
          + '<div class="entity-card-actions">'
          + '<button type="button" class="button secondary small" data-login-codex="1"' + (isCli ? "" : " hidden") + '>登录 Codex 账号</button>'
          + '<button type="button" class="button secondary small" data-probe-provider="codex">' + (isCli ? "检测登录状态" : "测试连接") + '</button>'
          + '</div></div>'
          + renderProbeHtml("provider:codex")
          + '<div class="field"><label class="label-line" for="set-codex-auth"><span>认证方式</span>'
          + '<span class="key-badge' + (isCli || p.hasApiKey || p.hasEnvApiKey ? " ok" : "") + '">' + (isCli ? "Codex 订阅认证" : p.hasApiKey ? "API Key 已保存" : p.hasEnvApiKey ? "环境变量 API Key" : "未配置") + '</span></label>'
          + '<span class="select-wrap"><select id="set-codex-auth" name="codexAuthMode">'
          + '<option value="api-key"' + (!isCli ? " selected" : "") + '>API Key（按 Token 计费 · 桌面 + Web）</option>'
          + '<option value="codex-cli"' + (isCli ? " selected" : "") + '>Codex 登录认证（使用 ChatGPT / Codex 订阅额度 · 桌面 / CLI）</option>'
          + '</select></span></div>'
          + '<div class="field" data-codex-mode="codex-cli"' + (isCli ? "" : " hidden") + '>'
          + '<label class="label-line" for="set-codex-sandbox">Codex 执行沙盒策略</label>'
          + '<span class="select-wrap"><select id="set-codex-sandbox" name="codexSandbox">'
          + '<option value="read-only"' + (sandbox === "read-only" ? " selected" : "") + '>只读分析（read-only · 推荐）</option>'
          + '<option value="workspace-write"' + (sandbox === "workspace-write" ? " selected" : "") + '>允许写入工作目录（workspace-write）</option>'
          + '</select></span></div>'
          + '<div class="field" data-codex-mode="codex-cli"' + (isCli ? "" : " hidden") + '>'
          + '<label class="label-line" for="set-codex-cli">Codex CLI 命令路径</label>'
          + '<input id="set-codex-cli" name="codexCliPath" placeholder="codex" value="' + escapeHtml(p.cliPath || "codex") + '">'
          + '<p class="hint">通过本机官方 Codex CLI（codex login / codex exec）走 ChatGPT 订阅额度，执行时自动忽略环境变量中的 API Key 避免误扣费。</p></div>'
          + '<div class="field" data-codex-mode="api-key"' + (isCli ? " hidden" : "") + '><label class="label-line" for="set-codex-endpoint">API 地址</label><input id="set-codex-endpoint" name="codexEndpoint" value="' + escapeHtml(p.endpoint) + '"></div>'
          + '<div class="field"><label class="label-line" for="set-codex-model"><span>' + (isCli ? "Codex 模型" : "默认模型") + '</span>'
          + '<button type="button" class="button secondary small" data-refresh-models="codex">刷新模型</button></label>'
          + renderModelPickerHtml({
            selectId: "set-codex-model",
            selectName: "codexModel",
            providerId: "codex",
            authMode: isCli ? "codex-cli" : "api-key",
            currentValue: isCli && p.model === "gpt-4.1-mini" ? "" : p.model,
            allowEmpty: isCli,
            emptyLabel: "自动（使用 Codex CLI 默认模型）",
          }) + '</div>'
          + '<div class="field" data-codex-mode="api-key"' + (isCli ? " hidden" : "") + '><label class="label-line" for="set-codex-key"><span>API Key</span>' + keyBadgeHtml(p.hasApiKey, p.hasEnvApiKey) + '</label>'
          + '<input id="set-codex-key" name="codexApiKey" type="password" autocomplete="off" placeholder="留空表示保持当前密钥">'
          + '<label class="port-multiple-option"><input id="clear-codex-key" type="checkbox">清除已保存的 API Key</label></div></section>'
      }
      if (id === "gemini") {
        const isCli = p.authMode === "antigravity-cli"
        const sandbox = p.sandbox === "workspace-write" ? "workspace-write" : "read-only"
        return '<section class="settings-section"><div class="label-line" style="margin-bottom:10px"><h3 style="margin:0">' + escapeHtml(p.label) + '</h3>'
          + '<div class="entity-card-actions">'
          + '<button type="button" class="button secondary small" data-login-antigravity="1"' + (isCli ? "" : " hidden") + '>登录 Antigravity 账号</button>'
          + '<button type="button" class="button secondary small" data-probe-provider="gemini">' + (isCli ? "检测登录状态" : "测试连接") + '</button>'
          + '</div></div>'
          + renderProbeHtml("provider:gemini")
          + '<div class="field"><label class="label-line" for="set-gemini-auth"><span>认证方式</span>'
          + '<span class="key-badge' + (isCli || p.hasApiKey || p.hasEnvApiKey ? " ok" : "") + '">' + (isCli ? "Antigravity 账号认证" : p.hasApiKey ? "API Key 已保存" : p.hasEnvApiKey ? "环境变量 API Key" : "未配置") + '</span></label>'
          + '<span class="select-wrap"><select id="set-gemini-auth" name="geminiAuthMode">'
          + '<option value="api-key"' + (!isCli ? " selected" : "") + '>API Key（Gemini API · 桌面 + Web）</option>'
          + '<option value="antigravity-cli"' + (isCli ? " selected" : "") + '>Antigravity 登录认证（使用个人 / AI Pro / Ultra 额度 · 桌面 / CLI）</option>'
          + '</select></span></div>'
          + '<div class="field" data-gemini-mode="antigravity-cli"' + (isCli ? "" : " hidden") + '>'
          + '<label class="label-line" for="set-gemini-sandbox">Antigravity 执行沙盒策略</label>'
          + '<span class="select-wrap"><select id="set-gemini-sandbox" name="geminiSandbox">'
          + '<option value="read-only"' + (sandbox === "read-only" ? " selected" : "") + '>只读规划（--sandbox --mode=plan · 推荐）</option>'
          + '<option value="workspace-write"' + (sandbox === "workspace-write" ? " selected" : "") + '>允许修改工作目录（--sandbox --mode=accept-edits）</option>'
          + '</select></span></div>'
          + '<div class="field" data-gemini-mode="antigravity-cli"' + (isCli ? "" : " hidden") + '>'
          + '<label class="label-line" for="set-gemini-cli">Antigravity CLI 命令路径</label>'
          + '<input id="set-gemini-cli" name="geminiCliPath" placeholder="agy" value="' + escapeHtml(p.cliPath || "agy") + '">'
          + '<p class="hint">通过本机官方 Antigravity CLI（agy / agy -p）走个人 Google / Antigravity / AI Pro &amp; Ultra 额度，执行时自动忽略环境变量中的 GEMINI_API_KEY / GOOGLE_API_KEY 避免误扣费。</p></div>'
          + '<div class="field" data-gemini-mode="api-key"' + (isCli ? " hidden" : "") + '><label class="label-line" for="set-gemini-endpoint">API 地址</label><input id="set-gemini-endpoint" name="geminiEndpoint" value="' + escapeHtml(p.endpoint) + '"></div>'
          + '<div class="field"><label class="label-line" for="set-gemini-model"><span>' + (isCli ? "Antigravity 模型" : "默认模型") + '</span>'
          + '<button type="button" class="button secondary small" data-refresh-models="gemini">刷新模型</button></label>'
          + renderModelPickerHtml({
            selectId: "set-gemini-model",
            selectName: "geminiModel",
            providerId: "gemini",
            authMode: isCli ? "antigravity-cli" : "api-key",
            currentValue: isCli && p.model === "gemini-2.5-flash" ? "" : p.model,
            allowEmpty: isCli,
            emptyLabel: "自动（使用 Antigravity CLI 默认模型）",
          }) + '</div>'
          + '<div class="field" data-gemini-mode="api-key"' + (isCli ? " hidden" : "") + '><label class="label-line" for="set-gemini-key"><span>API Key</span>' + keyBadgeHtml(p.hasApiKey, p.hasEnvApiKey) + '</label>'
          + '<input id="set-gemini-key" name="geminiApiKey" type="password" autocomplete="off" placeholder="留空表示保持当前密钥">'
          + '<label class="port-multiple-option"><input id="clear-gemini-key" type="checkbox">清除已保存的 API Key</label></div></section>'
      }
      return '<section class="settings-section"><div class="label-line" style="margin-bottom:10px"><h3 style="margin:0">' + escapeHtml(p.label) + '</h3>'
        + '<button type="button" class="button secondary small" data-probe-provider="' + escapeHtml(id) + '">测试连接</button></div>'
        + renderProbeHtml("provider:" + id)
        + '<div class="field"><label class="label-line" for="set-' + id + '-endpoint">API 地址</label><input id="set-' + id + '-endpoint" name="' + id + 'Endpoint" value="' + escapeHtml(p.endpoint) + '"></div>'
        + '<div class="field"><label class="label-line" for="set-' + id + '-model"><span>默认模型</span>'
        + '<button type="button" class="button secondary small" data-refresh-models="' + escapeHtml(id) + '">刷新模型</button></label>'
        + renderModelPickerHtml({
          selectId: "set-" + id + "-model",
          selectName: id + "Model",
          providerId: id,
          authMode: "api-key",
          currentValue: p.model,
          allowEmpty: false,
        }) + '</div>'
        + '<div class="field"><label class="label-line" for="set-' + id + '-key"><span>API Key</span>' + keyBadgeHtml(p.hasApiKey, p.hasEnvApiKey) + '</label>'
        + '<input id="set-' + id + '-key" name="' + id + 'ApiKey" type="password" autocomplete="off" placeholder="留空表示保持当前密钥">'
        + '<label class="port-multiple-option"><input id="clear-' + id + '-key" type="checkbox">清除已保存的 API Key</label></div></section>'
    }).join("")

    return '<form id="providers-form">' + providerBlocks
      + '<section class="settings-section"><div class="label-line" style="margin-bottom:10px"><h3 style="margin:0">Comfy 执行器</h3>'
      + '<div class="entity-card-actions"><button type="button" class="button secondary small" data-probe-comfy="comfy-local">测试本地</button>'
      + '<button type="button" class="button secondary small" data-probe-comfy="comfy-cloud">测试云端</button></div></div>'
      + '<div id="comfy-local-probe" aria-live="polite">' + renderProbeHtml("comfy-local:") + '</div>'
      + '<div id="comfy-cloud-probe" aria-live="polite">' + renderProbeHtml("comfy-cloud:") + '</div>'
      + '<div class="field"><label class="label-line" for="set-comfy-local">本地 GPU · ComfyUI 地址</label><input id="set-comfy-local" name="comfyLocalUrl" value="' + escapeHtml(s.comfy.localUrl) + '"></div>'
      + '<div class="field"><label class="label-line" for="set-comfy-cloud">Comfy Cloud 地址</label><input id="set-comfy-cloud" name="comfyCloudUrl" value="' + escapeHtml(s.comfy.cloudUrl)
      + '" placeholder="' + escapeHtml(s.comfy.defaultCloudUrl) + '"></div>'
      + '<div class="field"><label class="label-line" for="set-comfy-key"><span>Comfy Cloud API Key</span>' + keyBadgeHtml(s.comfy.hasCloudApiKey, s.comfy.hasEnvCloudApiKey) + '</label>'
      + '<input id="set-comfy-key" name="comfyCloudApiKey" type="password" autocomplete="off" placeholder="留空表示保持当前密钥">'
      + '<label class="port-multiple-option"><input id="clear-comfy-key" type="checkbox">清除已保存的 Cloud Key</label></div></section>'
      + '<div class="dialog-actions"><button id="save-settings-btn" type="submit" class="button primary">保存服务设置</button></div></form>'
  }

  function renderPluginsSettings() {
    const status = store.pluginStatus
    if (!status) return '<p class="empty">正在读取扩展插件状态…</p>'
    const isDesktop = status.platform === "desktop"
    const policy = status.policy ?? { allowExternal: false, trustedIds: [], disabledIds: [] }
    const permLabels = { fs: "文件系统", network: "网络请求", exec: "本地命令", ai: "AI 模型", comfy: "Comfy", ui: "自定义预览" }
    const statusLabels = {
      loaded: ["已启用", "ok"],
      untrusted: ["待信任（受限）", "warn"],
      disabled: ["已禁用", "muted"],
      "incompatible-target": ["当前端不支持", "muted"],
      error: ["加载失败", "fail"],
    }
    const renderPerms = (perms) => (perms?.length
      ? perms.map((p) => '<span class="plugin-perm-badge">' + escapeHtml(permLabels[p] ?? p) + '</span>').join("")
      : '<span class="plugin-perm-badge none">无额外权限</span>')

    const externalCards = status.external?.length
      ? '<div class="entity-list">' + status.external.map((item) => {
        const [stLabel, stCls] = statusLabels[item.status] ?? [item.status, "muted"]
        const isDisabled = policy.disabledIds?.includes(item.id)
        const isTrusted = policy.trustedIds?.includes(item.id)
        const actions = isDesktop
          ? ((item.status === "untrusted"
            ? '<button type="button" class="button primary small" data-plugin-trust="' + escapeHtml(item.id) + '">信任并启用</button>'
            : "")
            + (isTrusted && !policy.allowExternal
              ? '<button type="button" class="button secondary small" data-plugin-untrust="' + escapeHtml(item.id) + '">撤销信任</button>'
              : "")
            + '<button type="button" class="button secondary small" data-plugin-toggle-disable="' + escapeHtml(item.id) + '">'
            + (isDisabled ? "恢复启用" : "禁用") + '</button>')
          : ""
        return '<div class="entity-card"><div class="entity-card-main">'
          + '<strong>' + escapeHtml(item.name) + ' <code>v' + escapeHtml(item.version) + '</code></strong>'
          + '<div class="entity-meta">'
          + '<span class="plugin-status-badge ' + stCls + '">' + escapeHtml(stLabel) + '</span>'
          + '<code>' + escapeHtml(item.id) + '</code>'
          + (item.namespace ? '<span>命名空间 <code>' + escapeHtml(item.namespace) + '.*</code></span>' : "")
          + (item.nodeIds?.length ? '<span>' + item.nodeIds.length + ' 个节点</span>' : "")
          + '</div>'
          + (item.description ? '<p class="hint">' + escapeHtml(item.description) + '</p>' : "")
          + '<div class="entity-meta">' + renderPerms(item.permissions)
          + (item.repository ? '<span title="' + escapeHtml(item.repository) + '">仓库：<code>' + escapeHtml(item.repository) + '</code></span>' : "")
          + '</div>'
          + (item.error ? '<div class="probe-result fail">' + escapeHtml(item.error) + '</div>' : "")
          + '</div><div class="entity-card-actions">' + actions + '</div></div>'
      }).join("") + '</div>'
      : '<p class="empty" style="margin-bottom:14px">' + (isDesktop
        ? "插件目录中暂未发现外部行业扩展包。将带 manifest.json 的扩展放入插件目录后点击「重新扫描」。"
        : "浏览器版出于安全沙箱限制不直接加载本机 JS 插件；包含外部扩展的蓝图仍可安全打开查看占位节点，运行请使用桌面版或 CLI。") + '</p>'

    const errorBlocks = status.errors?.length
      ? '<div class="settings-section"><h3>加载异常与冲突隔离</h3>' + status.errors.map((err) =>
        '<div class="probe-result fail"><strong>' + escapeHtml(err.name || err.pluginId || err.dir || "未知插件")
        + '</strong>：' + escapeHtml(err.message) + '</div>'
      ).join("") + '</div>'
      : ""

    const coreBuiltin = (status.builtin ?? []).filter((p) => p.tier === "core")
    const officialBuiltin = (status.builtin ?? []).filter((p) => p.tier !== "core")
    const renderBuiltinCards = (list) => '<div class="entity-list">' + list.map((item) =>
      '<div class="entity-card"><div class="entity-card-main"><strong>' + escapeHtml(item.name) + '</strong>'
      + '<div class="entity-meta"><code>' + escapeHtml(item.id) + '</code>'
      + '<span>' + (item.nodeIds?.length ?? 0) + ' 个节点</span>'
      + renderPerms(item.permissions) + '</div>'
      + (item.description ? '<p class="hint">' + escapeHtml(item.description) + '</p>' : "")
      + '</div></div>'
    ).join("") + '</div>'

    return '<section class="settings-section">'
      + '<div class="plugin-warning-box">'
      + '<strong>安全边界与社区扩展免责声明</strong>'
      + '<p>BP Studio 核心仅维护引擎、SDK 契约（<code>v' + escapeHtml(status.sdkVersion || "0.2.0")
      + '</code>）与通用标准库。垂直行业扩展由各自作者在独立仓库维护，主项目不审核行业业务逻辑。启用本机外部扩展意味着信任其作者代码。</p>'
      + '</div>'
      + (isDesktop
        ? '<div class="plugin-policy-bar">'
          + '<label class="check-pill"><input type="checkbox" id="plugin-allow-external" data-plugin-allow-external="1"'
          + (policy.allowExternal ? " checked" : "") + '><span>允许加载所有已安装社区扩展（关闭受限模式）</span></label>'
          + '<div class="entity-card-actions">'
          + '<button type="button" class="button secondary small" data-plugin-open-dir="1">打开插件目录</button>'
          + '<button type="button" class="button secondary small" data-plugin-reload="1">重新扫描扩展</button>'
          + '</div></div>'
          + (status.pluginDirs?.length ? '<p class="hint" style="margin-top:6px">插件扫描路径：<code>' + escapeHtml(status.pluginDirs.join(" ; ")) + '</code></p>' : "")
        : "")
      + '</section>'
      + '<section class="settings-section"><h3>社区 / 外部行业扩展</h3>' + externalCards + '</section>'
      + errorBlocks
      + '<section class="settings-section"><h3>官方示范扩展（可独立演化）</h3>' + renderBuiltinCards(officialBuiltin) + '</section>'
      + '<section class="settings-section"><h3>内置通用标准库</h3>' + renderBuiltinCards(coreBuiltin) + '</section>'
      + '<section class="settings-section"><h3>行业扩展三层推荐路径</h3>'
      + '<div class="plugin-ladder">'
      + '<div><strong>L1 子蓝图模板包</strong><span>优先用内置节点 + 子蓝图编排行业流程，零代码、全端通用、最安全。</span></div>'
      + '<div><strong>L2 MCP / CLI / HTTP 桥接</strong><span>Python / C# / CAD / Revit / ERP 工具推荐封装为 MCP Server 或本地命令行接入。</span></div>'
      + '<div><strong>L3 独立 SDK 插件包</strong><span>仅在需要自定义引脚类型或沙箱预览时编写独立插件仓库，发布前运行 <code>npm run plugin:verify -- &lt;目录&gt;</code> 自动校验契约。</span></div>'
      + '</div></section>'
  }

  function renderSettingsBody() {
    const s = store.settingsSnapshot
    renderSettingsTabs()
    const container = $("settings-content")
    if (settingsTab === "agents") container.innerHTML = renderAgentsSettings(s)
    else if (settingsTab === "skills") container.innerHTML = renderSkillsSettings(s)
    else if (settingsTab === "mcp") container.innerHTML = renderMcpSettings(s)
    else if (settingsTab === "plugins") container.innerHTML = renderPluginsSettings()
    else container.innerHTML = renderProvidersSettings(s)
  }

  async function openSettingsDialog(initialTab = "agents") {
    store.settingsSnapshot = await store.bridge.settings()
    try { store.pluginStatus = await store.bridge.plugins?.() } catch {}
    settingsTab = initialTab
    editingAgentId = null
    editingSkillId = null
    editingMcpId = null
    const isWeb = store.bridge.platform === "web"
    $("settings-platform-hint").textContent = isWeb
      ? "Web 版支持多厂商 API Key（含 Gemini）、Skills 与 HTTP MCP（Codex / Antigravity 账号认证、Stdio MCP 与本机扩展请使用桌面版或 CLI）。"
      : "桌面版支持 Codex / Antigravity 账号额度认证、多厂商 API Key（系统密钥链加密保存）、Stdio MCP 与本机外部扩展管理。"
    renderSettingsBody()
    $("settings-dialog").showModal()
  }

  $("close-settings").onclick = () => $("settings-dialog").close()
  $("settings-tabs").addEventListener("click", store.safe(async (event) => {
    const tab = event.target.closest("[data-settings-tab]")
    if (!tab) return
    settingsTab = tab.dataset.settingsTab
    if (settingsTab === "plugins") {
      store.pluginStatus = await store.bridge.plugins?.()
    }
    renderSettingsBody()
  }))

  function collectProvidersPatch() {
    const providersPatch = {}
    for (const id of ["codex", "gemini", "deepseek", "anthropic", "custom"]) {
      const keyEl = $("set-" + id + "-key")
      const clearEl = $("clear-" + id + "-key")
      const keyInput = keyEl ? keyEl.value.trim() : ""
      const clear = clearEl ? clearEl.checked : false
      const entry = {
        endpoint: $("set-" + id + "-endpoint")?.value.trim() ?? store.settingsSnapshot.providers[id]?.endpoint ?? "",
        model: readModelPickerValue("set-" + id + "-model"),
        ...(clear ? { apiKey: "" } : keyInput ? { apiKey: keyInput } : {}),
      }
      if (id === "codex") {
        entry.authMode = $("set-codex-auth")?.value === "codex-cli" ? "codex-cli" : "api-key"
        entry.cliPath = $("set-codex-cli")?.value.trim() || "codex"
        entry.sandbox = $("set-codex-sandbox")?.value === "workspace-write" ? "workspace-write" : "read-only"
      } else if (id === "gemini") {
        entry.authMode = $("set-gemini-auth")?.value === "antigravity-cli" ? "antigravity-cli" : "api-key"
        entry.cliPath = $("set-gemini-cli")?.value.trim() || "agy"
        entry.sandbox = $("set-gemini-sandbox")?.value === "workspace-write" ? "workspace-write" : "read-only"
      }
      providersPatch[id] = entry
    }
    return providersPatch
  }

  function collectComfyPatch() {
    const key = $("set-comfy-key").value.trim()
    return {
      localUrl: $("set-comfy-local").value.trim(),
      cloudUrl: $("set-comfy-cloud").value.trim(),
      ...(key ? { cloudApiKey: key } : $("clear-comfy-key").checked ? { cloudApiKey: "" } : {}),
    }
  }

  $("settings-content").addEventListener("change", (event) => {
    const target = event.target
    if (target.dataset.modelSelect) {
      const customEl = $(target.dataset.modelSelect + "-custom")
      if (customEl) {
        customEl.hidden = target.value !== "__custom__"
        if (!customEl.hidden) customEl.focus()
      }
    }
    if (target.id === "ag-provider") {
      repopulateModelSelect("ag-model", target.value, undefined, "", true, "跟随该服务默认模型")
    }
    if (target.id === "mcp-transport") {
      const mode = target.value
      for (const el of $("settings-content").querySelectorAll("[data-mcp-kind]")) {
        el.hidden = el.dataset.mcpKind !== mode
      }
    }
    if (target.dataset.pluginAllowExternal) {
      store.safe(async () => {
        const res = await store.bridge.updatePluginPolicy?.({ allowExternal: target.checked })
        if (res?.status) store.pluginStatus = res.status
        if (res?.catalog) {
          store.applyCatalog(res.catalog)
          callbacks.onCatalogChange?.()
        }
        renderSettingsBody()
        store.toast(target.checked ? "已允许加载社区扩展并重新装配目录" : "已开启受限模式，仅加载已单独信任的扩展")
      })()
      return
    }
    if (target.id === "set-codex-auth") {
      const mode = target.value
      for (const el of $("settings-content").querySelectorAll("[data-codex-mode]")) {
        el.hidden = el.dataset.codexMode !== mode
      }
      const loginBtn = $("settings-content").querySelector("[data-login-codex]")
      if (loginBtn) loginBtn.hidden = mode !== "codex-cli"
      const probeBtn = $("settings-content").querySelector('[data-probe-provider="codex"]')
      if (probeBtn) probeBtn.textContent = mode === "codex-cli" ? "检测登录状态" : "测试连接"
      const currentModel = readModelPickerValue("set-codex-model")
      const nextVal = mode === "codex-cli" && currentModel === "gpt-4.1-mini"
        ? ""
        : (mode === "api-key" && !currentModel ? "gpt-4.1-mini" : currentModel)
      repopulateModelSelect("set-codex-model", "codex", mode, nextVal, mode === "codex-cli", "自动（使用 Codex CLI 默认模型）")
    }
    if (target.id === "set-gemini-auth") {
      const mode = target.value
      for (const el of $("settings-content").querySelectorAll("[data-gemini-mode]")) {
        el.hidden = el.dataset.geminiMode !== mode
      }
      const loginBtn = $("settings-content").querySelector("[data-login-antigravity]")
      if (loginBtn) loginBtn.hidden = mode !== "antigravity-cli"
      const probeBtn = $("settings-content").querySelector('[data-probe-provider="gemini"]')
      if (probeBtn) probeBtn.textContent = mode === "antigravity-cli" ? "检测登录状态" : "测试连接"
      const currentModel = readModelPickerValue("set-gemini-model")
      const nextVal = mode === "antigravity-cli" && currentModel === "gemini-2.5-flash"
        ? ""
        : (mode === "api-key" && !currentModel ? "gemini-2.5-flash" : currentModel)
      repopulateModelSelect("set-gemini-model", "gemini", mode, nextVal, mode === "antigravity-cli", "自动（使用 Antigravity CLI 默认模型）")
    }
  })

  $("settings-content").addEventListener("click", store.safe(async (event) => {
    const s = store.settingsSnapshot
    if (event.target.closest("[data-plugin-open-dir]")) {
      const opened = await store.bridge.openPluginDir?.()
      if (!opened) store.toast("当前平台不支持打开本地插件目录")
      return
    }
    if (event.target.closest("[data-plugin-reload]")) {
      const res = await store.bridge.reloadPlugins?.()
      if (res?.status) store.pluginStatus = res.status
      if (res?.catalog) {
        store.applyCatalog(res.catalog)
        callbacks.onCatalogChange?.()
      }
      renderSettingsBody()
      store.toast("已重新扫描并刷新扩展目录")
      return
    }
    const trustBtn = event.target.closest("[data-plugin-trust]")
    if (trustBtn) {
      const id = trustBtn.dataset.pluginTrust
      const policy = store.pluginStatus?.policy ?? { trustedIds: [], disabledIds: [] }
      const trustedIds = [...new Set([...(policy.trustedIds ?? []), id])]
      const disabledIds = (policy.disabledIds ?? []).filter((item) => item !== id)
      const res = await store.bridge.updatePluginPolicy?.({ trustedIds, disabledIds })
      if (res?.status) store.pluginStatus = res.status
      if (res?.catalog) {
        store.applyCatalog(res.catalog)
        callbacks.onCatalogChange?.()
      }
      renderSettingsBody()
      store.toast("已信任并启用扩展：" + id)
      return
    }
    const untrustBtn = event.target.closest("[data-plugin-untrust]")
    if (untrustBtn) {
      const id = untrustBtn.dataset.pluginUntrust
      const policy = store.pluginStatus?.policy ?? { trustedIds: [] }
      const trustedIds = (policy.trustedIds ?? []).filter((item) => item !== id)
      const res = await store.bridge.updatePluginPolicy?.({ trustedIds })
      if (res?.status) store.pluginStatus = res.status
      if (res?.catalog) {
        store.applyCatalog(res.catalog)
        callbacks.onCatalogChange?.()
      }
      renderSettingsBody()
      store.toast("已撤销扩展信任：" + id)
      return
    }
    const toggleDisableBtn = event.target.closest("[data-plugin-toggle-disable]")
    if (toggleDisableBtn) {
      const id = toggleDisableBtn.dataset.pluginToggleDisable
      const policy = store.pluginStatus?.policy ?? { disabledIds: [] }
      const current = new Set(policy.disabledIds ?? [])
      const enabling = current.has(id)
      if (enabling) current.delete(id)
      else current.add(id)
      const res = await store.bridge.updatePluginPolicy?.({ disabledIds: [...current] })
      if (res?.status) store.pluginStatus = res.status
      if (res?.catalog) {
        store.applyCatalog(res.catalog)
        callbacks.onCatalogChange?.()
      }
      renderSettingsBody()
      store.toast((enabling ? "已恢复启用扩展：" : "已禁用扩展：") + id)
      return
    }
    const refreshModels = event.target.closest("[data-refresh-models]")
    if (refreshModels) {
      const id = refreshModels.dataset.refreshModels
      const authMode = id === "codex"
        ? ($("set-codex-auth")?.value || s.providers.codex.authMode)
        : id === "gemini"
          ? ($("set-gemini-auth")?.value || s.providers.gemini.authMode)
          : "api-key"
      if ($("providers-form")) {
        const patch = collectProvidersPatch()
        store.settingsSnapshot = await store.bridge.saveSettings({
          ...(id === "codex" ? { codex: patch.codex } : {}),
          providers: { [id]: patch[id] },
        })
      }
      probeResults.set("provider:" + id, { ok: true, message: "正在获取可用模型列表…" })
      renderSettingsBody()
      const res = await store.refreshProviderModels(id, authMode)
      probeResults.set("provider:" + id, { ok: res.ok, message: res.message || ("已加载 " + (res.models?.length ?? 0) + " 个模型") })
      renderSettingsBody()
      return
    }
    const loginCodex = event.target.closest("[data-login-codex]")
    if (loginCodex) {
      const patch = collectProvidersPatch()
      store.settingsSnapshot = await store.bridge.saveSettings({ codex: patch.codex, providers: { codex: patch.codex } })
      probeResults.set("provider:codex", { ok: true, message: "正在打开浏览器进行 Codex 账号授权，请在浏览器完成登录…" })
      renderSettingsBody()
      const res = await store.bridge.loginCodex({ cliPath: patch.codex.cliPath })
      if (res.ok) await store.refreshProviderModels("codex", "codex-cli")
      probeResults.set("provider:codex", res)
      renderSettingsBody()
      store.toast(res.ok ? "Codex 订阅认证成功" : "Codex 登录未完成")
      return
    }
    const loginAntigravity = event.target.closest("[data-login-antigravity]")
    if (loginAntigravity) {
      const patch = collectProvidersPatch()
      store.settingsSnapshot = await store.bridge.saveSettings({ providers: { gemini: patch.gemini } })
      probeResults.set("provider:gemini", { ok: true, message: "正在启动 Antigravity CLI（agy）进行 Google 账号授权…" })
      renderSettingsBody()
      const res = await store.bridge.loginAntigravity({ cliPath: patch.gemini.cliPath })
      if (res.ok) await store.refreshProviderModels("gemini", "antigravity-cli")
      probeResults.set("provider:gemini", res)
      renderSettingsBody()
      store.toast(res.ok ? "已启动 Antigravity 账号登录" : "Antigravity 登录未完成")
      return
    }
    const probeMcp = event.target.closest("[data-probe-mcp]")
    if (probeMcp) {
      const id = probeMcp.dataset.probeMcp
      probeResults.set("mcp:" + id, { ok: true, message: "正在连接并探测 MCP 工具列表…" })
      renderSettingsBody()
      probeResults.set("mcp:" + id, await store.bridge.probeService("mcp", id, store.activeTab.id))
      renderSettingsBody()
      return
    }
    const probeProv = event.target.closest("[data-probe-provider]")
    if (probeProv) {
      const id = probeProv.dataset.probeProvider
      if ($("providers-form")) {
        const patch = collectProvidersPatch()
        store.settingsSnapshot = await store.bridge.saveSettings({
          ...(id === "codex" ? { codex: patch.codex } : {}),
          providers: { [id]: patch[id] },
        })
      }
      const probeMsg = id === "codex" && store.settingsSnapshot.providers.codex.authMode === "codex-cli"
        ? "正在检测本机 Codex CLI 登录状态…"
        : id === "gemini" && store.settingsSnapshot.providers.gemini.authMode === "antigravity-cli"
          ? "正在检测本机 Antigravity CLI 登录状态…"
          : "正在测试模型服务连通性…"
      probeResults.set("provider:" + id, { ok: true, message: probeMsg })
      renderSettingsBody()
      probeResults.set("provider:" + id, await store.bridge.probeService("provider", id, store.activeTab.id))
      renderSettingsBody()
      return
    }
    const probeComfy = event.target.closest("[data-probe-comfy]")
    if (probeComfy) {
      const kind = probeComfy.dataset.probeComfy
      const draft = collectComfyPatch()
      const pending = kind === "comfy-cloud"
        ? draft.cloudUrl !== s.comfy.cloudUrl || Object.hasOwn(draft, "cloudApiKey")
        : draft.localUrl !== s.comfy.localUrl
      if (pending) {
        updateComfyProbe(kind, { ok: false, message: "请先保存服务设置，再测试连接。" })
        return
      }
      const container = $(kind + "-probe")
      probeComfy.disabled = true
      updateComfyProbe(kind, { ok: true, message: "正在探测 Comfy 服务…" }, container)
      try {
        const result = await store.bridge.probeService(kind, "", store.activeTab.id)
        updateComfyProbe(kind, result, container)
      } finally { probeComfy.disabled = false }
      return
    }
    const editAgent = event.target.closest("[data-edit-agent]")
    if (editAgent) { editingAgentId = editAgent.dataset.editAgent; renderSettingsBody(); return }
    if (event.target.id === "cancel-edit-agent") { editingAgentId = null; renderSettingsBody(); return }
    const delAgent = event.target.closest("[data-del-agent]")
    if (delAgent) {
      const next = s.agents.filter((item) => item.id !== delAgent.dataset.delAgent)
      store.settingsSnapshot = await store.bridge.saveSettings({ agents: next })
      if (editingAgentId === delAgent.dataset.delAgent) editingAgentId = null
      renderSettingsBody()
      callbacks.render()
      store.toast("已删除 Agent")
      return
    }
    const editSkill = event.target.closest("[data-edit-skill]")
    if (editSkill) { editingSkillId = editSkill.dataset.editSkill; renderSettingsBody(); return }
    if (event.target.id === "cancel-edit-skill") { editingSkillId = null; renderSettingsBody(); return }
    const delSkill = event.target.closest("[data-del-skill]")
    if (delSkill) {
      const next = s.skills.filter((item) => item.id !== delSkill.dataset.delSkill)
      store.settingsSnapshot = await store.bridge.saveSettings({ skills: next })
      if (editingSkillId === delSkill.dataset.delSkill) editingSkillId = null
      renderSettingsBody()
      callbacks.render()
      store.toast("已删除 Skill")
      return
    }
    const editMcp = event.target.closest("[data-edit-mcp]")
    if (editMcp) { editingMcpId = editMcp.dataset.editMcp; renderSettingsBody(); return }
    if (event.target.id === "cancel-edit-mcp") { editingMcpId = null; renderSettingsBody(); return }
    const delMcp = event.target.closest("[data-del-mcp]")
    if (delMcp) {
      const next = s.mcpServers.filter((item) => item.id !== delMcp.dataset.delMcp)
      store.settingsSnapshot = await store.bridge.saveSettings({ mcpServers: next })
      if (editingMcpId === delMcp.dataset.delMcp) editingMcpId = null
      renderSettingsBody()
      callbacks.render()
      store.toast("已删除 MCP 服务")
    }
  }))

  $("settings-content").addEventListener("submit", store.safe(async (event) => {
    event.preventDefault()
    const form = event.target
    const formId = form.getAttribute("id")
    const s = store.settingsSnapshot
    if (formId === "agent-form") {
      const data = new FormData(form)
      const id = String(data.get("entityId") || "").trim() || ("agent-" + crypto.randomUUID().slice(0, 8))
      const entry = {
        id,
        name: String(data.get("name") || "").trim(),
        provider: String(data.get("provider") || "codex"),
        model: readModelPickerValue("ag-model"),
        systemPrompt: String(data.get("systemPrompt") || ""),
        skills: data.getAll("agentSkills").map(String),
        mcpServers: data.getAll("agentMcp").map(String),
        maxSteps: Number(data.get("maxSteps") || 8),
      }
      const exists = s.agents.some((item) => item.id === id)
      const next = exists ? s.agents.map((item) => item.id === id ? entry : item) : [...s.agents, entry]
      store.settingsSnapshot = await store.bridge.saveSettings({ agents: next })
      editingAgentId = null
      renderSettingsBody()
      callbacks.render()
      store.toast(exists ? "Agent 已更新" : "已创建 Agent：" + entry.name)
      return
    }
    if (formId === "skill-form") {
      const data = new FormData(form)
      const id = String(data.get("entityId") || "").trim() || ("skill-" + crypto.randomUUID().slice(0, 8))
      const entry = {
        id,
        name: String(data.get("name") || "").trim(),
        description: String(data.get("description") || "").trim(),
        content: String(data.get("content") || "").trim(),
      }
      const exists = s.skills.some((item) => item.id === id)
      const next = exists ? s.skills.map((item) => item.id === id ? entry : item) : [...s.skills, entry]
      store.settingsSnapshot = await store.bridge.saveSettings({ skills: next })
      editingSkillId = null
      renderSettingsBody()
      callbacks.render()
      store.toast(exists ? "Skill 已更新" : "已添加 Skill：" + entry.name)
      return
    }
    if (formId === "mcp-form") {
      const data = new FormData(form)
      const id = String(data.get("entityId") || "").trim() || ("mcp-" + crypto.randomUUID().slice(0, 8))
      const token = String(data.get("authToken") || "").trim()
      const entry = {
        id,
        name: String(data.get("name") || "").trim(),
        transport: String(data.get("transport") || "http"),
        url: String(data.get("url") || "").trim(),
        command: String(data.get("command") || "").trim(),
        args: String(data.get("args") || "").trim(),
        ...(token ? { authToken: token } : {}),
      }
      const exists = s.mcpServers.some((item) => item.id === id)
      const next = exists ? s.mcpServers.map((item) => item.id === id ? entry : item) : [...s.mcpServers, entry]
      store.settingsSnapshot = await store.bridge.saveSettings({ mcpServers: next })
      editingMcpId = null
      renderSettingsBody()
      callbacks.render()
      store.toast(exists ? "MCP 服务已更新" : "已添加 MCP 服务：" + entry.name)
      return
    }
    if (formId === "providers-form") {
      const comfy = collectComfyPatch()
      if (/[^\x21-\x7e]/.test(comfy.cloudApiKey ?? "")) {
        updateComfyProbe("comfy-cloud", { ok: false, message: "Comfy Cloud API Key 格式有误，请只粘贴密钥本身。" })
        $("set-comfy-key").focus()
        return
      }
      const providersPatch = collectProvidersPatch()
      const patch = {
        codex: providersPatch.codex,
        providers: providersPatch,
        comfy,
      }
      store.settingsSnapshot = await store.bridge.saveSettings(patch)
      probeResults.delete("comfy-local:")
      probeResults.delete("comfy-cloud:")
      renderSettingsBody()
      store.toast("服务设置已保存")
    }
  }))

  async function askCloseDialog({ heading, message, discardLabel, saveLabel }) {
    const dialog = $("close-tab-dialog")
    if (dialog.open) return "cancel"
    $("close-tab-heading").textContent = heading
    $("close-tab-message").textContent = message
    $("close-tab-discard").textContent = discardLabel
    $("close-tab-save").textContent = saveLabel
    return new Promise((resolve) => {
      dialog.returnValue = "cancel"
      dialog.addEventListener("close", () => resolve(dialog.returnValue), { once: true })
      dialog.showModal()
    })
  }

  function confirmUnsavedTab(name) {
    return askCloseDialog({
      heading: "保存修改？",
      message: "「" + name + "」有未保存的修改。",
      discardLabel: "关闭草稿",
      saveLabel: "保存并关闭",
    })
  }

  function confirmWindowClose(dirtyCount) {
    return askCloseDialog({
      heading: "退出 BP Studio？",
      message: "当前有 " + dirtyCount + " 个标签存在未保存修改。",
      discardLabel: "不保存退出",
      saveLabel: "逐个保存并退出",
    })
  }

  return { showSubgraph, openEmbeddedSubgraph, openSettingsDialog, confirmUnsavedTab, confirmWindowClose }
}
