import { renderProfiles } from "./plugin-profiles"
import { $, icon, escapeHtml } from "./icons"
import type { FieldSpec, ModelOption, PluginEntry, SettingsSnapshot, StudioStore } from "./types"

export interface ProbeResult {
  ok?: boolean
  message?: string
  tools?: Array<{ name: string; description?: string }>
  [key: string]: unknown
}

export function keyBadgeHtml(hasStored: boolean | undefined, hasEnv: boolean | undefined): string {
  const ok = Boolean(hasStored || hasEnv)
  const text = hasStored ? "已保存密钥" : hasEnv ? "使用环境变量" : "未配置"
  return '<span class="key-badge' + (ok ? " ok" : "") + '">' + text + '</span>'
}

export function renderProbeHtml(probeResults: Map<string, ProbeResult>, key: string): string {
  const res = probeResults.get(key)
  if (!res) return ""
  const toolsHtml = Array.isArray(res.tools) && res.tools.length
    ? '<ul class="mcp-tools-list">' + res.tools.map((t) =>
      '<li><code>' + escapeHtml(t.name) + '</code><span>' + escapeHtml(t.description || "") + '</span></li>'
    ).join("") + '</ul>'
    : ""
  return '<div class="probe-result ' + (res.ok ? "ok" : "fail") + '">' + escapeHtml(res.message) + toolsHtml + '</div>'
}

function buildModelOptionsHtml(
  models: ModelOption[],
  val: string,
  allowEmpty: boolean,
  emptyLabel: string,
): { html: string; isCustom: boolean } {
  const inList = models.some((m) => m.id === val)
  const isCustom = Boolean(val) && !inList
  const options: string[] = []
  if (allowEmpty) {
    options.push('<option value=""' + (!val ? " selected" : "") + '>' + escapeHtml(emptyLabel) + '</option>')
  }
  for (const m of models) {
    options.push('<option value="' + escapeHtml(m.id) + '"' + (val === m.id ? " selected" : "") + '>' + escapeHtml(m.label || m.id) + '</option>')
  }
  options.push('<option value="__custom__"' + (isCustom ? " selected" : "") + '>自定义模型 ID…</option>')
  return { html: options.join(""), isCustom }
}

export function renderModelPickerHtml(
  store: StudioStore,
  { selectId, selectName, providerId, authMode, currentValue = "", allowEmpty = true, emptyLabel = "跟随默认模型" }: {
    selectId: string
    selectName: string
    providerId: string
    authMode?: string
    currentValue?: string
    allowEmpty?: boolean
    emptyLabel?: string
  },
): string {
  const models = store.getProviderModels(providerId, authMode)
  const val = String(currentValue ?? "").trim()
  const { html, isCustom } = buildModelOptionsHtml(models, val, allowEmpty, emptyLabel)
  return '<span class="select-wrap"><select id="' + escapeHtml(selectId) + '" name="' + escapeHtml(selectName)
    + '" data-model-select="' + escapeHtml(selectId) + '">' + html + '</select>' + icon("chevron") + '</span>'
    + '<input id="' + escapeHtml(selectId) + '-custom" name="' + escapeHtml(selectName)
    + 'Custom" placeholder="输入自定义模型 ID（如 gpt-6.2-sol）" value="' + escapeHtml(isCustom ? val : "")
    + '"' + (isCustom ? "" : " hidden") + ' style="margin-top:6px">'
}

export function readModelPickerValue(selectId: string): string {
  const sel = $<HTMLSelectElement>(selectId)
  if (!sel) return ""
  if (sel.value === "__custom__") return $<HTMLInputElement>(selectId + "-custom")?.value.trim() ?? ""
  return sel.value.trim()
}

export function repopulateModelSelect(
  store: StudioStore,
  selectId: string,
  providerId: string,
  authMode: string | undefined,
  currentValue: string,
  allowEmpty: boolean,
  emptyLabel: string,
): void {
  const sel = $<HTMLSelectElement>(selectId)
  const customInput = $<HTMLInputElement>(selectId + "-custom")
  if (!sel) return
  const models = store.getProviderModels(providerId, authMode)
  const val = String(currentValue ?? "").trim()
  const { html, isCustom } = buildModelOptionsHtml(models, val, allowEmpty, emptyLabel)
  sel.innerHTML = html
  if (customInput) {
    customInput.hidden = !isCustom
    if (isCustom) customInput.value = val
  }
}

export function renderAgentsSettings(store: StudioStore, s: SettingsSnapshot, editingAgentId: string | null): string {
  const providerLabel = (id: string) => store.settingsSnapshot?.providers?.[id]?.label ?? id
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

export function renderSkillsSettings(s: SettingsSnapshot, editingSkillId: string | null): string {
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
    : '<p class="empty">尚未创建 Skill。桌面/CLI 也会自动扫描蓝图所在目录下的 skills/*/SKILL.md。</p>'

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

export function renderMcpSettings(
  s: Pick<SettingsSnapshot, "mcpServers">,
  editingMcpId: string | null,
  probeResults: Map<string, ProbeResult>,
): string {
  const editing = editingMcpId ? s.mcpServers.find((item) => item.id === editingMcpId) : null
  const transport = editing?.transport ?? "http"
  const argsList = (raw: string[] | string | undefined) => Array.isArray(raw) ? raw : (typeof raw === "string" && raw.trim() ? raw.trim().split(/\s+/) : [])
  const listHtml = s.mcpServers.length
    ? '<div class="entity-list">' + s.mcpServers.map((mcp) =>
      '<div class="entity-card"><div class="entity-card-main"><strong>' + escapeHtml(mcp.name) + '</strong>'
      + '<div class="entity-meta"><span class="key-badge ok">' + escapeHtml(mcp.transport.toUpperCase()) + '</span>'
      + '<code>' + escapeHtml(mcp.transport === "stdio" ? [mcp.command, ...argsList(mcp.args)].filter(Boolean).join(" ") : mcp.url) + '</code>'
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
    + '<div class="field" data-mcp-kind="stdio"' + (transport !== "stdio" ? " hidden" : "") + '><label class="label-line" for="mcp-args">命令参数（空格分隔）</label><input id="mcp-args" name="args" placeholder="例如：-y @modelcontextprotocol/server-filesystem ." value="' + escapeHtml(argsList(editing?.args).join(" ")) + '"></div>'
    + '<div class="dialog-actions">'
    + (editing ? '<button type="button" class="button secondary small" id="cancel-edit-mcp">取消编辑</button>' : "")
    + '<button type="submit" class="button primary small" id="save-mcp-btn">' + (editing ? "更新 MCP" : "添加 MCP") + '</button>'
    + '</div></form>'
}

export function renderProvidersSettings(store: StudioStore, s: SettingsSnapshot, probeResults: Map<string, ProbeResult>): string {
  const providerBlocks = Object.values(s.providers ?? {}).map((p) => {
    const id = p.id
    const cliAuth = p.cliAuth ?? null
    if (cliAuth) {
      const cliMode = cliAuth.mode
      const isCli = p.authMode === cliMode
      const sandbox = p.sandbox === "workspace-write" ? "workspace-write" : "read-only"
      const defaultModel = p.defaultModel || ""
      const sandboxOpts: Array<[string, string]> = Array.isArray(cliAuth.sandboxOptions) && cliAuth.sandboxOptions.length
        ? cliAuth.sandboxOptions
        : [["read-only", "只读（read-only）"], ["workspace-write", "允许写入执行目录（workspace-write）"]]
      return '<section class="settings-section"><div class="label-line" style="margin-bottom:10px"><h3 style="margin:0">' + escapeHtml(p.label) + '</h3>'
        + '<div class="entity-card-actions">'
        + '<button type="button" class="button secondary small" data-login-provider="' + escapeHtml(id) + '"' + (isCli ? "" : " hidden") + '>' + escapeHtml(cliAuth.loginLabel || "登录账号") + '</button>'
        + '<button type="button" class="button secondary small" data-probe-provider="' + escapeHtml(id) + '">' + (isCli ? "检测登录状态" : "测试连接") + '</button>'
        + '</div></div>'
        + renderProbeHtml(probeResults, "provider:" + id)
        + '<div class="field"><label class="label-line" for="set-' + escapeHtml(id) + '-auth"><span>认证方式</span>'
        + '<span class="key-badge' + (isCli || p.hasApiKey || p.hasEnvApiKey ? " ok" : "") + '">' + escapeHtml(isCli ? (cliAuth.badge || cliMode) : p.hasApiKey ? "API Key 已保存" : p.hasEnvApiKey ? "环境变量 API Key" : "未配置") + '</span></label>'
        + '<span class="select-wrap"><select id="set-' + escapeHtml(id) + '-auth" name="' + escapeHtml(id) + 'AuthMode" data-provider-auth="' + escapeHtml(id) + '">'
        + '<option value="api-key"' + (!isCli ? " selected" : "") + '>' + escapeHtml(cliAuth.apiKeyLabel || "API Key") + '</option>'
        + '<option value="' + escapeHtml(cliMode) + '"' + (isCli ? " selected" : "") + '>' + escapeHtml(cliAuth.label || cliMode) + '</option>'
        + '</select></span></div>'
        + '<div class="field" data-provider-mode="' + escapeHtml(id + ":" + cliMode) + '"' + (isCli ? "" : " hidden") + '>'
        + '<label class="label-line" for="set-' + escapeHtml(id) + '-sandbox">' + escapeHtml(cliAuth.sandboxLabel || "执行沙盒策略") + '</label>'
        + '<span class="select-wrap"><select id="set-' + escapeHtml(id) + '-sandbox" name="' + escapeHtml(id) + 'Sandbox">'
        + sandboxOpts.map(([val, lbl]) => '<option value="' + escapeHtml(val) + '"' + (sandbox === val ? " selected" : "") + '>' + escapeHtml(lbl) + '</option>').join("")
        + '</select></span></div>'
        + '<div class="field" data-provider-mode="' + escapeHtml(id + ":" + cliMode) + '"' + (isCli ? "" : " hidden") + '>'
        + '<label class="label-line" for="set-' + escapeHtml(id) + '-cli">' + escapeHtml(cliAuth.cliPathLabel || "CLI 命令路径") + '</label>'
        + '<input id="set-' + escapeHtml(id) + '-cli" name="' + escapeHtml(id) + 'CliPath" placeholder="' + escapeHtml(cliAuth.defaultCliPath || id) + '" value="' + escapeHtml(p.cliPath || cliAuth.defaultCliPath || id) + '">'
        + (cliAuth.hint ? '<p class="hint">' + escapeHtml(cliAuth.hint) + '</p>' : "") + '</div>'
        + '<div class="field" data-provider-mode="' + escapeHtml(id + ":api-key") + '"' + (isCli ? " hidden" : "") + '><label class="label-line" for="set-' + escapeHtml(id) + '-endpoint">API 地址</label><input id="set-' + escapeHtml(id) + '-endpoint" name="' + escapeHtml(id) + 'Endpoint" value="' + escapeHtml(p.endpoint) + '"></div>'
        + '<div class="field"><label class="label-line" for="set-' + escapeHtml(id) + '-model"><span>' + escapeHtml(isCli ? (cliAuth.modelLabel || "CLI 模型") : "默认模型") + '</span>'
        + '<button type="button" class="button secondary small" data-refresh-models="' + escapeHtml(id) + '">刷新模型</button></label>'
        + renderModelPickerHtml(store, {
          selectId: "set-" + id + "-model",
          selectName: id + "Model",
          providerId: id,
          authMode: isCli ? cliMode : "api-key",
          currentValue: isCli && defaultModel && p.model === defaultModel ? "" : (p.model ?? ""),
          allowEmpty: isCli,
          emptyLabel: cliAuth.emptyModelLabel || "自动（使用默认模型）",
        }) + '</div>'
        + '<div class="field" data-provider-mode="' + escapeHtml(id + ":api-key") + '"' + (isCli ? " hidden" : "") + '><label class="label-line" for="set-' + escapeHtml(id) + '-key"><span>API Key</span>' + keyBadgeHtml(p.hasApiKey, p.hasEnvApiKey) + '</label>'
        + '<input id="set-' + escapeHtml(id) + '-key" name="' + escapeHtml(id) + 'ApiKey" type="password" autocomplete="off" placeholder="留空表示保持当前密钥">'
        + '<label class="port-multiple-option"><input id="clear-' + escapeHtml(id) + '-key" type="checkbox">清除已保存的 API Key</label></div></section>'
    }
    return '<section class="settings-section"><div class="label-line" style="margin-bottom:10px"><h3 style="margin:0">' + escapeHtml(p.label) + '</h3>'
      + '<button type="button" class="button secondary small" data-probe-provider="' + escapeHtml(id) + '">测试连接</button></div>'
      + renderProbeHtml(probeResults, "provider:" + id)
      + '<div class="field"><label class="label-line" for="set-' + escapeHtml(id) + '-endpoint">API 地址</label><input id="set-' + escapeHtml(id) + '-endpoint" name="' + escapeHtml(id) + 'Endpoint" value="' + escapeHtml(p.endpoint) + '"></div>'
      + '<div class="field"><label class="label-line" for="set-' + escapeHtml(id) + '-model"><span>默认模型</span>'
      + '<button type="button" class="button secondary small" data-refresh-models="' + escapeHtml(id) + '">刷新模型</button></label>'
      + renderModelPickerHtml(store, {
        selectId: "set-" + id + "-model",
        selectName: id + "Model",
        providerId: id,
        authMode: "api-key",
        currentValue: p.model ?? "",
        allowEmpty: false,
      }) + '</div>'
      + '<div class="field"><label class="label-line" for="set-' + escapeHtml(id) + '-key"><span>API Key</span>' + keyBadgeHtml(p.hasApiKey, p.hasEnvApiKey) + '</label>'
      + '<input id="set-' + escapeHtml(id) + '-key" name="' + escapeHtml(id) + 'ApiKey" type="password" autocomplete="off" placeholder="留空表示保持当前密钥">'
      + '<label class="port-multiple-option"><input id="clear-' + escapeHtml(id) + '-key" type="checkbox">清除已保存的 API Key</label></div></section>'
  }).join("")

  const encWarning = store.bridge?.platform === "desktop" && s?.encryptionAvailable === false
    ? '<div class="plugin-warning-box" style="margin-bottom:14px"><strong>系统密钥链不可用</strong><p>当前操作系统未启用安全存储加密（safeStorage），已保存的 API Key 与 Token 将仅以编码形式保存在本机设置文件中，建议优先使用环境变量注入密钥。</p></div>'
    : ""
  return '<form id="providers-form">' + encWarning + providerBlocks
    + '<div class="dialog-actions"><button id="save-settings-btn" type="submit" class="button primary">保存服务设置</button></div></form>'
}

export function renderPluginsSettings(store: StudioStore, probeResults: Map<string, ProbeResult> = new Map()): string {
  const status = store.pluginStatus
  if (!status) return '<p class="empty">正在读取扩展插件状态…</p>'
  const isDesktop = status.platform === "desktop"
  const policy = status.policy ?? { allowExternal: false, trustedIds: [], disabledIds: [] }
  const paths = status.pluginDirs ?? []
  const directorySettings = '<section class="settings-section plugin-directory">'
    + '<div class="plugin-policy-bar"><h3>插件目录</h3><div class="entity-card-actions">'
    + (isDesktop ? '<button type="button" class="button secondary small" data-plugin-open-dir>打开当前目录</button>' : "")
    + '<button type="button" class="button secondary small" data-plugin-reload>重新扫描</button></div></div>'
    + (isDesktop
      ? '<form id="plugin-directory-form" class="field">'
        + '<div class="plugin-directory-row">'
        + '<input type="text" id="plugin-directory" aria-label="插件目录" spellcheck="false" autocomplete="off"'
        + ' value="' + escapeHtml(policy.directory ?? "") + '" placeholder="' + escapeHtml(status.defaultPluginDir ?? "输入插件目录的绝对路径") + '">'
        + '<button type="button" class="button secondary small" data-plugin-browse>浏览…</button>'
        + '<button type="submit" class="button primary small">保存并扫描</button>'
        + (policy.directory ? '<button type="submit" class="button secondary small" data-plugin-reset>恢复默认</button>' : "")
        + '</div><div id="plugin-directory-error" class="probe-result fail" role="alert" hidden></div>'
        + '<p class="hint">选择包含多个插件的文件夹，或含 manifest.json 的单个插件目录。留空使用默认目录。</p>'
        + (policy.allowExternal || policy.trustedIds?.length
          ? '<p class="hint plugin-directory-trust">切换目录会沿用现有信任设置，请先确认插件来源。</p>' : "")
        + '</form>'
      : '<p class="hint">Web 调试模式下，插件目录和信任设置只读。可在桌面端修改后重新扫描，或启动时传入 <code>--plugin-dir</code>。</p>')
    + paths.map((path, i) => '<p class="hint plugin-path">' + (isDesktop && i > 0 ? "环境变量" : isDesktop && !policy.directory ? "默认目录" : "扫描目录")
      + ' <code>' + escapeHtml(path) + '</code></p>').join("")
    + '</section>'
  const permLabels: Record<string, string> = { fs: "文件系统", network: "网络请求", exec: "本地命令", ai: "AI 模型", ui: "自定义预览", review: "接收并答复触发任务核查" }
  const statusLabels: Record<string, [string, string]> = {
    loaded: ["已启用", "ok"],
    untrusted: ["待信任（受限）", "warn"],
    disabled: ["已禁用", "muted"],
    "incompatible-target": ["当前端不支持", "muted"],
    error: ["加载失败", "fail"],
  }
  const renderPerms = (perms: string[] | undefined) => (perms?.length
    ? perms.map((p) => '<span class="plugin-perm-badge">' + escapeHtml(permLabels[p] ?? p) + '</span>').join("")
    : '<span class="plugin-perm-badge none">无额外权限</span>')

  const renderPluginConfigForm = (pluginId: string, fields: FieldSpec[] | undefined, probes: Array<{ id: string; label?: string }> = []) => {
    const hasFields = Array.isArray(fields) && fields.length > 0
    const hasProbes = Array.isArray(probes) && probes.length > 0
    if (!hasFields && !hasProbes) return ""
    const saved = store.settingsSnapshot?.pluginConfigs?.[pluginId] ?? {}
    const secrets = store.settingsSnapshot?.pluginConfigSecrets?.[pluginId] ?? {}
    const rows = (fields ?? []).map((field) => {
      if (field.editor === "profiles") return renderProfiles(field, saved, secrets)
      const fid = "pconf-" + pluginId + "-" + field.id
      if (field.secret === true) {
        const hasSecret = Boolean(secrets[field.id])
        return '<div class="field"><label class="label-line" for="' + escapeHtml(fid) + '"><span>' + escapeHtml(field.label || field.id) + '</span>'
          + keyBadgeHtml(hasSecret, false) + '</label>'
          + '<input id="' + escapeHtml(fid) + '" name="' + escapeHtml(field.id) + '" data-plugin-secret="1" type="password" autocomplete="off" placeholder="' + escapeHtml(field.placeholder || "留空表示保持当前密钥") + '">'
          + '<label class="port-multiple-option"><input type="checkbox" data-clear-plugin-secret="' + escapeHtml(field.id) + '">清除已保存密钥</label>'
          + (field.hint ? '<p class="hint">' + escapeHtml(field.hint) + '</p>' : "") + '</div>'
      }
      const val = saved[field.id] !== undefined ? saved[field.id] : (field.default ?? "")
      if (field.editor === "boolean") {
        return '<div class="field"><label class="check-pill"><input id="' + escapeHtml(fid) + '" name="' + escapeHtml(field.id) + '" data-plugin-bool="1" type="checkbox"'
          + (val ? " checked" : "") + '><span>' + escapeHtml(field.label || field.id) + '</span></label>'
          + (field.hint ? '<p class="hint">' + escapeHtml(field.hint) + '</p>' : "") + '</div>'
      }
      if (field.editor === "select" && Array.isArray(field.options)) {
        return '<div class="field"><label class="label-line" for="' + escapeHtml(fid) + '">' + escapeHtml(field.label || field.id) + '</label>'
          + '<span class="select-wrap"><select id="' + escapeHtml(fid) + '" name="' + escapeHtml(field.id) + '">'
          + field.options.map((opt) => {
            const ov = typeof opt === "object" && !Array.isArray(opt) ? (opt as { value?: unknown }).value : (Array.isArray(opt) ? opt[0] : opt)
            const ol = typeof opt === "object" && !Array.isArray(opt) ? ((opt as { label?: unknown; value?: unknown }).label ?? ov) : (Array.isArray(opt) ? opt[1] : opt)
            return '<option value="' + escapeHtml(ov) + '"' + (String(val) === String(ov) ? " selected" : "") + '>' + escapeHtml(ol) + '</option>'
          }).join("")
          + '</select>' + icon("chevron") + '</span>'
          + (field.hint ? '<p class="hint">' + escapeHtml(field.hint) + '</p>' : "") + '</div>'
      }
      if (field.editor === "textarea") {
        return '<div class="field"><label class="label-line" for="' + escapeHtml(fid) + '">' + escapeHtml(field.label || field.id) + '</label>'
          + '<textarea id="' + escapeHtml(fid) + '" name="' + escapeHtml(field.id) + '" rows="3" placeholder="' + escapeHtml(field.placeholder || "") + '">' + escapeHtml(String(val ?? "")) + '</textarea>'
          + (field.hint ? '<p class="hint">' + escapeHtml(field.hint) + '</p>' : "") + '</div>'
      }
      const inputType = field.editor === "number" ? "number" : "text"
      return '<div class="field"><label class="label-line" for="' + escapeHtml(fid) + '">' + escapeHtml(field.label || field.id) + '</label>'
        + '<input id="' + escapeHtml(fid) + '" name="' + escapeHtml(field.id) + '" type="' + inputType + '"'
        + (inputType === "number" ? ' data-plugin-number="1"' : "")
        + ' placeholder="' + escapeHtml(field.placeholder || "") + '" value="' + escapeHtml(String(val ?? "")) + '">'
        + (field.hint ? '<p class="hint">' + escapeHtml(field.hint) + '</p>' : "") + '</div>'
    }).join("")
    const probeButtons = hasProbes
      ? probes.map((probe) =>
        '<button type="button" class="button secondary small" data-probe-plugin="' + escapeHtml(pluginId)
        + '" data-probe-id="' + escapeHtml(probe.id) + '">' + escapeHtml(probe.label || probe.id) + '</button>'
      ).join("")
      : ""
    const probeBlocks = hasProbes
      ? probes.map((probe) => renderProbeHtml(probeResults, "plugin:" + pluginId + ":" + probe.id)).join("")
      : ""
    return '<form class="entity-form plugin-config-form" data-plugin-config-form="' + escapeHtml(pluginId) + '" style="margin-top:10px">'
      + rows
      + probeBlocks
      + '<div class="dialog-actions">'
      + probeButtons
      + (hasFields ? '<button type="submit" class="button primary small">保存扩展配置</button>' : "")
      + '</div></form>'
  }

  const externalCards = status.external?.length
    ? '<div class="entity-list">' + status.external.map((item) => {
      const [stLabel, stCls] = statusLabels[item.status ?? ""] ?? [item.status ?? "", "muted"]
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
        + (item.dir ? '<p class="hint plugin-path"><code>' + escapeHtml(item.dir) + '</code></p>' : "")
        + '<div class="entity-meta">' + renderPerms(item.permissions)
        + (item.repository ? '<span title="' + escapeHtml(item.repository) + '">仓库：<code>' + escapeHtml(item.repository) + '</code></span>' : "")
        + '</div>'
        + (item.error ? '<div class="probe-result fail">' + escapeHtml(item.error) + '</div>' : "")
        + (item.status === "loaded" ? renderPluginConfigForm(item.id, item.settings, item.probes) : "")
        + '</div><div class="entity-card-actions">' + actions + '</div></div>'
    }).join("") + '</div>'
    : '<p class="empty" style="margin-bottom:14px">' + (isDesktop
      ? "尚未发现外部插件。请选择插件目录并点击「保存并扫描」。"
      : "当前调试服务尚未加载外部插件。") + '</p>'

  const errorBlocks = status.errors?.length
    ? '<div class="settings-section"><h3>加载异常与冲突隔离</h3>' + status.errors.map((err) =>
      '<div class="probe-result fail"><strong>' + escapeHtml(err.name || err.pluginId || err.dir || "未知插件")
      + '</strong>：' + escapeHtml(err.message || err.error) + '</div>'
    ).join("") + '</div>'
    : ""

  const coreBuiltin = (status.builtin ?? []).filter((p) => p.tier === "core")
  const officialBuiltin = (status.builtin ?? []).filter((p) => p.tier !== "core")
  const renderBuiltinCards = (list: PluginEntry[]) => '<div class="entity-list">' + list.map((item) =>
    '<div class="entity-card"><div class="entity-card-main"><strong>' + escapeHtml(item.name) + '</strong>'
    + '<div class="entity-meta"><code>' + escapeHtml(item.id) + '</code>'
    + '<span>' + (item.nodeIds?.length ?? 0) + ' 个节点</span>'
    + renderPerms(item.permissions) + '</div>'
    + (item.description ? '<p class="hint">' + escapeHtml(item.description) + '</p>' : "")
    + renderPluginConfigForm(item.id, item.settings, item.probes)
    + '</div></div>'
  ).join("") + '</div>'

  return directorySettings + '<section class="settings-section">'
    + '<div class="plugin-warning-box">'
    + '<strong>安全边界与社区扩展免责声明</strong>'
    + '<p>BP Studio 核心仅维护引擎、SDK 契约（<code>v' + escapeHtml(status.sdkVersion || "0.2.0")
    + '</code>）与通用标准库。垂直行业扩展以独立本机子进程运行（<code>permissions</code> 约束 <code>host.*</code> 宿主回调而非操作系统沙箱，其中 <code>fs</code> 支持蓝图相对路径与绝对路径）。主项目不审核第三方业务逻辑，仅信任并启用来源可靠的扩展。</p>'
    + '</div>'
    + (isDesktop
      ? '<div class="plugin-policy-bar">'
        + '<label class="check-pill"><input type="checkbox" id="plugin-allow-external" data-plugin-allow-external="1"'
        + (policy.allowExternal ? " checked" : "") + '><span>允许加载所有已安装社区扩展（关闭受限模式）</span></label>'
        + '</div>'
      : "")
    + '</section>'
    + errorBlocks
    + '<section class="settings-section"><h3>社区 / 外部行业扩展</h3>' + externalCards + '</section>'
    + (officialBuiltin.length
      ? '<section class="settings-section"><h3>官方扩展</h3>' + renderBuiltinCards(officialBuiltin) + '</section>'
      : "")
    + '<section class="settings-section"><h3>内置通用标准库</h3>' + renderBuiltinCards(coreBuiltin) + '</section>'
    + '<section class="settings-section"><h3>行业扩展三层推荐路径</h3>'
    + '<div class="plugin-ladder">'
    + '<div><strong>L1 子蓝图模板包</strong><span>优先用内置节点 + 子蓝图编排行业流程，零代码、全端通用、最安全。</span></div>'
    + '<div><strong>L2 MCP / CLI / HTTP 桥接</strong><span>Python / C# / CAD / Revit / ERP 工具推荐封装为 MCP Server 或本地命令行接入。</span></div>'
    + '<div><strong>L3 独立 SDK 插件包</strong><span>仅在需要自定义引脚类型或沙箱预览时编写独立插件仓库，发布前运行 <code>npm run plugin:verify -- &lt;目录&gt;</code> 自动校验契约。</span></div>'
    + '</div></section>'
}

export function renderSecuritySettings(s: SettingsSnapshot): string {
  const sec = s?.security ?? { allowedExecEnvVars: [] }
  const envText = (sec.allowedExecEnvVars ?? []).join("\n")
  return '<section class="settings-section">'
    + '<div class="plugin-warning-box">'
    + '<strong>本地命令（system.exec）与脚本默认安全边界</strong>'
    + '<p>1) 执行目录（<code>cwd</code>）支持绝对路径，相对路径基于蓝图所在目录；2) 子进程默认剥离敏感密钥环境变量（<code>*_API_KEY</code> / <code>*_SECRET</code> / <code>*_TOKEN</code> / <code>*_PASSWORD</code> 等）；3) 命中高危命令（如删除、Shell 解释器、<code>git reset --hard</code> / <code>git push -f</code>）时自动暂停并弹出人工核查。</p>'
    + '</div></section>'
    + '<form id="security-form" class="entity-form">'
    + '<h3>环境变量白名单（桌面 / CLI 生效）</h3>'
    + '<div class="field"><label class="label-line" for="set-sec-envs">允许透传给子进程的敏感环境变量名（每行一个）</label>'
    + '<textarea id="set-sec-envs" name="allowedExecEnvVars" rows="3" placeholder="例如：&#10;ANDROID_SIGN_KEY&#10;GRADLE_PUBLISH_TOKEN">' + escapeHtml(envText) + '</textarea>'
    + '<p class="hint">常规构建变量（如 <code>PATH</code>、<code>JAVA_HOME</code>、<code>ANDROID_HOME</code>）默认保留，此处仅需填写默认会被剥离的密钥/令牌变量名。</p></div>'
    + '<div class="dialog-actions"><button id="save-security-btn" type="submit" class="button primary">保存安全策略</button></div>'
    + '</form>'
}
