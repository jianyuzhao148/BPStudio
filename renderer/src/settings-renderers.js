"use strict"
import { $, icon, escapeHtml } from "./icons.js"

export function keyBadgeHtml(hasStored, hasEnv) {
  const ok = hasStored || hasEnv
  const text = hasStored ? "已保存密钥" : hasEnv ? "使用环境变量" : "未配置"
  return '<span class="key-badge' + (ok ? " ok" : "") + '">' + text + '</span>'
}

export function renderProbeHtml(probeResults, key) {
  const res = probeResults.get(key)
  if (!res) return ""
  const toolsHtml = Array.isArray(res.tools) && res.tools.length
    ? '<ul class="mcp-tools-list">' + res.tools.map((t) =>
      '<li><code>' + escapeHtml(t.name) + '</code><span>' + escapeHtml(t.description || "") + '</span></li>'
    ).join("") + '</ul>'
    : ""
  return '<div class="probe-result ' + (res.ok ? "ok" : "fail") + '">' + escapeHtml(res.message) + toolsHtml + '</div>'
}

export function renderModelPickerHtml(store, { selectId, selectName, providerId, authMode, currentValue = "", allowEmpty = true, emptyLabel = "跟随默认模型" }) {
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

export function readModelPickerValue(selectId) {
  const sel = $(selectId)
  if (!sel) return ""
  if (sel.value === "__custom__") return $(selectId + "-custom")?.value.trim() ?? ""
  return sel.value.trim()
}

export function repopulateModelSelect(store, selectId, providerId, authMode, currentValue, allowEmpty, emptyLabel) {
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

export function renderAgentsSettings(store, s, editingAgentId) {
  const providerLabel = (id) => store.settingsSnapshot?.providers?.[id]?.label ?? id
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
    + renderModelPickerHtml(store, {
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

export function renderSkillsSettings(s, editingSkillId) {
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

export function renderMcpSettings(s, editingMcpId, probeResults) {
  const editing = editingMcpId ? s.mcpServers.find((item) => item.id === editingMcpId) : null
  const transport = editing?.transport ?? "http"
  const listHtml = s.mcpServers.length
    ? '<div class="entity-list">' + s.mcpServers.map((mcp) =>
      '<div class="entity-card"><div class="entity-card-main"><strong>' + escapeHtml(mcp.name) + '</strong>'
      + '<div class="entity-meta"><span class="key-badge ok">' + escapeHtml(mcp.transport.toUpperCase()) + '</span>'
      + '<code>' + escapeHtml(mcp.transport === "stdio" ? [mcp.command, ...(mcp.args ?? [])].join(" ") : mcp.url) + '</code>'
      + (mcp.hasAuthToken ? '<span class="key-badge ok">已存 Token</span>' : "") + '</div>'
      + renderProbeHtml(probeResults, "mcp:" + mcp.id) + '</div>'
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

export function renderProvidersSettings(store, s, probeResults) {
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
        + renderProbeHtml(probeResults, "provider:codex")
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
        + renderModelPickerHtml(store, {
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
        + renderProbeHtml(probeResults, "provider:gemini")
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
        + renderModelPickerHtml(store, {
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
      + renderProbeHtml(probeResults, "provider:" + id)
      + '<div class="field"><label class="label-line" for="set-' + id + '-endpoint">API 地址</label><input id="set-' + id + '-endpoint" name="' + id + 'Endpoint" value="' + escapeHtml(p.endpoint) + '"></div>'
      + '<div class="field"><label class="label-line" for="set-' + id + '-model"><span>默认模型</span>'
      + '<button type="button" class="button secondary small" data-refresh-models="' + escapeHtml(id) + '">刷新模型</button></label>'
      + renderModelPickerHtml(store, {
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
    + '<div id="comfy-local-probe" aria-live="polite">' + renderProbeHtml(probeResults, "comfy-local:") + '</div>'
    + '<div id="comfy-cloud-probe" aria-live="polite">' + renderProbeHtml(probeResults, "comfy-cloud:") + '</div>'
    + '<div class="field"><label class="label-line" for="set-comfy-local">本地 GPU · ComfyUI 地址</label><input id="set-comfy-local" name="comfyLocalUrl" value="' + escapeHtml(s.comfy.localUrl) + '"></div>'
    + '<div class="field"><label class="label-line" for="set-comfy-cloud">Comfy Cloud 地址</label><input id="set-comfy-cloud" name="comfyCloudUrl" value="' + escapeHtml(s.comfy.cloudUrl)
    + '" placeholder="' + escapeHtml(s.comfy.defaultCloudUrl) + '"></div>'
    + '<div class="field"><label class="label-line" for="set-comfy-key"><span>Comfy Cloud API Key</span>' + keyBadgeHtml(s.comfy.hasCloudApiKey, s.comfy.hasEnvCloudApiKey) + '</label>'
    + '<input id="set-comfy-key" name="comfyCloudApiKey" type="password" autocomplete="off" placeholder="留空表示保持当前密钥">'
    + '<label class="port-multiple-option"><input id="clear-comfy-key" type="checkbox">清除已保存的 Cloud Key</label></div></section>'
    + '<div class="dialog-actions"><button id="save-settings-btn" type="submit" class="button primary">保存服务设置</button></div></form>'
}

export function renderPluginsSettings(store) {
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

export function renderSecuritySettings(s) {
  const sec = s?.security ?? { allowedExecDirs: [], allowedExecEnvVars: [] }
  const dirsText = (sec.allowedExecDirs ?? []).join("\n")
  const envText = (sec.allowedExecEnvVars ?? []).join("\n")
  return '<section class="settings-section">'
    + '<div class="plugin-warning-box">'
    + '<strong>本地命令（system.exec）与脚本默认安全边界</strong>'
    + '<p>1) 执行目录（<code>cwd</code>）默认严格限制在当前蓝图工作目录内；2) 子进程默认剥离敏感密钥环境变量（<code>*_API_KEY</code> / <code>*_SECRET</code> / <code>*_TOKEN</code> / <code>*_PASSWORD</code> 等）；3) 命中高危命令（如删除、Shell 解释器、<code>git reset --hard</code> / <code>git push -f</code>）时自动暂停并弹出人工核查。</p>'
    + '</div></section>'
    + '<form id="security-form" class="entity-form">'
    + '<h3>跨目录与环境变量白名单（桌面 / CLI 生效）</h3>'
    + '<div class="field"><label class="label-line" for="set-sec-dirs">允许额外执行的目录白名单（每行一个绝对路径）</label>'
    + '<textarea id="set-sec-dirs" name="allowedExecDirs" rows="4" placeholder="例如：&#10;D:\\Projects\\AndroidBuild&#10;F:\\Tools\\Pipeline">' + escapeHtml(dirsText) + '</textarea>'
    + '<p class="hint">仅当本地命令需要跨出当前工作目录（例如调用外部工程打包脚本）时在此登记目标根目录。</p></div>'
    + '<div class="field"><label class="label-line" for="set-sec-envs">允许透传给子进程的敏感环境变量名（每行一个）</label>'
    + '<textarea id="set-sec-envs" name="allowedExecEnvVars" rows="3" placeholder="例如：&#10;ANDROID_SIGN_KEY&#10;GRADLE_PUBLISH_TOKEN">' + escapeHtml(envText) + '</textarea>'
    + '<p class="hint">常规构建变量（如 <code>PATH</code>、<code>JAVA_HOME</code>、<code>ANDROID_HOME</code>）默认保留，此处仅需填写默认会被剥离的密钥/令牌变量名。</p></div>'
    + '<div class="dialog-actions"><button id="save-security-btn" type="submit" class="button primary">保存安全策略</button></div>'
    + '</form>'
}
