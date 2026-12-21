import { collectProfiles, editProfile } from "./plugin-profiles"
import { $, isDeleteShortcut } from "./icons"
import { createSubgraphDialog, type SubgraphPreviewModel } from "./subgraph-dialog"
import {
  readModelPickerValue,
  repopulateModelSelect,
  renderAgentsSettings,
  renderSkillsSettings,
  renderMcpSettings,
  renderProvidersSettings,
  renderPluginsSettings,
  renderSecuritySettings,
  type ProbeResult,
} from "./settings-renderers"
import type { CatalogPayload, NodeInstance, PluginStatusSnapshot, StudioStore } from "./types"

export interface DialogsApi {
  showSubgraph: (node: NodeInstance | null, view: SubgraphPreviewModel | null | undefined) => void
  openSettingsDialog: (initialTab?: string) => Promise<void>
  confirmUnsavedTab: (name: string) => Promise<string>
  confirmReloadDirtyTab: (name: string) => Promise<string>
  confirmWindowClose: (dirtyCount: number, runCount: number, watchCount?: number) => Promise<string>
}

export function createDialogs(
  store: StudioStore,
  callbacks: { render: () => void; onCatalogChange?: () => void },
): DialogsApi {
  const { showSubgraph } = createSubgraphDialog(store, callbacks)

  let settingsTab = "agents"
  let editingAgentId: string | null = null
  let editingSkillId: string | null = null
  let editingMcpId: string | null = null
  const probeResults = new Map<string, ProbeResult>()

  function renderSettingsTabs(): void {
    for (const btn of $("settings-tabs").querySelectorAll<HTMLElement>("[data-settings-tab]")) {
      btn.setAttribute("aria-selected", String(btn.dataset.settingsTab === settingsTab))
    }
  }

  function renderSettingsBody(): void {
    const s = store.settingsSnapshot
    renderSettingsTabs()
    const container = $("settings-content")
    if (settingsTab === "agents") container.innerHTML = renderAgentsSettings(store, s, editingAgentId)
    else if (settingsTab === "skills") container.innerHTML = renderSkillsSettings(s, editingSkillId)
    else if (settingsTab === "mcp") container.innerHTML = renderMcpSettings(s, editingMcpId, probeResults)
    else if (settingsTab === "plugins") container.innerHTML = renderPluginsSettings(store, probeResults)
    else if (settingsTab === "security") container.innerHTML = renderSecuritySettings(s)
    else container.innerHTML = renderProvidersSettings(store, s, probeResults)
  }

  async function openSettingsDialog(initialTab = "agents"): Promise<void> {
    store.settingsSnapshot = await store.bridge.settings()
    try { store.pluginStatus = await store.bridge.plugins?.() } catch {}
    settingsTab = initialTab
    editingAgentId = null
    editingSkillId = null
    editingMcpId = null
    const isWeb = store.bridge.platform === "web" || store.bridge.transport === "http-debug-bridge"
    $("settings-platform-hint").textContent = isWeb
      ? "Web 调试模式使用本机服务的配置。请在桌面端修改设置。"
      : "桌面版支持 Codex / Antigravity 账号额度认证、多厂商 API Key（系统密钥链加密保存）、Stdio MCP 与本机外部扩展管理。"
    renderSettingsBody()
    $<HTMLDialogElement>("settings-dialog").showModal()
  }

  $("close-settings").onclick = () => $<HTMLDialogElement>("settings-dialog").close()
  $<HTMLDialogElement>("settings-dialog")?.addEventListener("click", (event) => {
    const dialog = $<HTMLDialogElement>("settings-dialog")
    if (event.target === dialog) dialog.close()
  })
  $<HTMLDialogElement>("settings-dialog")?.addEventListener("keydown", (event) => {
    const target = event.target as HTMLElement | null
    if (!isDeleteShortcut(event) || target?.matches("input,textarea,select,[contenteditable]")) return
    const content = $("settings-content")
    if (!content) return
    const focusedCardDel = target?.closest?.(".entity-card")?.querySelector<HTMLButtonElement>("[data-del-agent], [data-del-skill], [data-del-mcp]") ?? null
    let targetBtn = focusedCardDel
    if (!targetBtn) {
      if (settingsTab === "agents" && editingAgentId) targetBtn = content.querySelector<HTMLButtonElement>('[data-del-agent="' + CSS.escape(editingAgentId) + '"]')
      else if (settingsTab === "skills" && editingSkillId) targetBtn = content.querySelector<HTMLButtonElement>('[data-del-skill="' + CSS.escape(editingSkillId) + '"]')
      else if (settingsTab === "mcp" && editingMcpId) targetBtn = content.querySelector<HTMLButtonElement>('[data-del-mcp="' + CSS.escape(editingMcpId) + '"]')
    }
    if (targetBtn && !targetBtn.disabled) {
      event.preventDefault()
      targetBtn.click()
    }
  })

  async function applyPluginPolicyResult(
    res: { status?: PluginStatusSnapshot; catalog?: CatalogPayload } | undefined,
    toastMessage: string,
  ): Promise<void> {
    if (res?.status) store.pluginStatus = res.status
    if (res?.catalog) {
      store.applyCatalog(res.catalog)
      callbacks.onCatalogChange?.()
    }
    store.settingsSnapshot = await store.bridge.settings()
    renderSettingsBody()
    if (toastMessage) store.toast(toastMessage)
  }

  $("settings-tabs").addEventListener("click", store.safe(async (event: Event) => {
    const tab = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-settings-tab]")
    if (!tab?.dataset.settingsTab) return
    settingsTab = tab.dataset.settingsTab
    if (settingsTab === "plugins") {
      store.pluginStatus = await store.bridge.plugins?.()
    }
    renderSettingsBody()
  }))

  function collectProvidersPatch(): Record<string, Record<string, unknown>> {
    const providersPatch: Record<string, Record<string, unknown>> = {}
    for (const p of Object.values(store.settingsSnapshot.providers ?? {})) {
      const id = p.id
      const keyEl = $<HTMLInputElement>("set-" + id + "-key")
      const clearEl = $<HTMLInputElement>("clear-" + id + "-key")
      const keyInput = keyEl ? keyEl.value.trim() : ""
      const clear = clearEl ? clearEl.checked : false
      const entry: Record<string, unknown> = {
        endpoint: $<HTMLInputElement>("set-" + id + "-endpoint")?.value.trim() ?? p.endpoint ?? "",
        model: readModelPickerValue("set-" + id + "-model"),
        ...(clear ? { apiKey: "" } : keyInput ? { apiKey: keyInput } : {}),
      }
      if (p.cliAuth) {
        const cliMode = p.cliAuth.mode
        entry.authMode = $<HTMLSelectElement>("set-" + id + "-auth")?.value === cliMode ? cliMode : "api-key"
        entry.cliPath = $<HTMLInputElement>("set-" + id + "-cli")?.value.trim() || p.cliAuth.defaultCliPath || id
        entry.sandbox = $<HTMLSelectElement>("set-" + id + "-sandbox")?.value === "workspace-write" ? "workspace-write" : "read-only"
      }
      providersPatch[id] = entry
    }
    return providersPatch
  }

  function collectPluginConfigForm(form: HTMLFormElement): Record<string, unknown> {
    const entry: Record<string, unknown> = {}
    const pluginId = form.dataset.pluginConfigForm ?? ""
    collectProfiles(form, store.settingsSnapshot?.pluginConfigs?.[pluginId], entry)
    for (const el of form.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("[name]")) {
      const key = el.getAttribute("name")
      if (!key) continue
      if (el.dataset.pluginSecret === "1") {
        const val = el.value.trim()
        const clearBox = form.querySelector<HTMLInputElement>('[data-clear-plugin-secret="' + CSS.escape(key) + '"]')
        if (clearBox?.checked) entry[key] = ""
        else if (val) entry[key] = val
      } else if (el.dataset.pluginBool === "1" && el instanceof HTMLInputElement) {
        entry[key] = Boolean(el.checked)
      } else if (el.dataset.pluginNumber === "1") {
        const raw = el.value.trim()
        entry[key] = raw === "" ? "" : Number(raw)
      } else {
        entry[key] = el.value.trim()
      }
    }
    return entry
  }

  $("settings-content").addEventListener("input", (event) => {
    if ((event.target as HTMLElement)?.id === "plugin-directory") $("plugin-directory-error").hidden = true
  })

  $("settings-content").addEventListener("change", (event) => {
    const target = event.target as HTMLInputElement | HTMLSelectElement | null
    if (!target) return
    if (target.dataset.modelSelect) {
      const customEl = $<HTMLInputElement>(target.dataset.modelSelect + "-custom")
      if (customEl) {
        customEl.hidden = target.value !== "__custom__"
        if (!customEl.hidden) customEl.focus()
      }
    }
    if (target.id === "ag-provider") {
      repopulateModelSelect(store, "ag-model", target.value, undefined, "", true, "跟随该服务默认模型")
    }
    if (target.id === "mcp-transport") {
      const mode = target.value
      for (const el of $("settings-content").querySelectorAll<HTMLElement>("[data-mcp-kind]")) {
        el.hidden = el.dataset.mcpKind !== mode
      }
    }
    if (target.dataset.pluginAllowExternal && target instanceof HTMLInputElement) {
      store.safe(async () => {
        const res = await store.bridge.updatePluginPolicy?.({ allowExternal: target.checked })
        await applyPluginPolicyResult(res, target.checked ? "已允许加载社区扩展并重新装配目录" : "已开启受限模式，仅加载已单独信任的扩展")
      })()
      return
    }
    if (target.dataset.providerAuth) {
      const id = target.dataset.providerAuth
      const p = store.settingsSnapshot?.providers?.[id]
      const cliAuth = p?.cliAuth
      if (!cliAuth) return
      const mode = target.value
      const isCli = mode === cliAuth.mode
      for (const el of $("settings-content").querySelectorAll<HTMLElement>('[data-provider-mode^="' + id + ':"]')) {
        el.hidden = el.dataset.providerMode !== (id + ":" + mode)
      }
      const loginBtn = $("settings-content").querySelector<HTMLElement>('[data-login-provider="' + id + '"]')
      if (loginBtn) loginBtn.hidden = !isCli
      const probeBtn = $("settings-content").querySelector<HTMLElement>('[data-probe-provider="' + id + '"]')
      if (probeBtn) probeBtn.textContent = isCli ? "检测登录状态" : "测试连接"
      const currentModel = readModelPickerValue("set-" + id + "-model")
      const defModel = p.defaultModel || ""
      const nextVal = isCli && defModel && currentModel === defModel
        ? ""
        : (!isCli && !currentModel ? defModel : currentModel)
      repopulateModelSelect(store, "set-" + id + "-model", id, mode, nextVal, isCli, cliAuth.emptyModelLabel || "自动（使用默认模型）")
    }
  })

  $("settings-content").addEventListener("click", store.safe(async (event: Event) => {
    const s = store.settingsSnapshot
    const target = event.target as HTMLElement | null
    if (!target) return
    if (editProfile(target)) return
    if (target.closest("[data-plugin-browse]")) {
      const input = $<HTMLInputElement>("plugin-directory")
      const path = await store.bridge.pickPluginDir(input.value.trim() || store.pluginStatus?.pluginDirs?.[0])
      if (path && input.isConnected) {
        input.value = path
        $("plugin-directory-error").hidden = true
        input.focus()
      }
      return
    }
    if (target.closest("[data-plugin-open-dir]")) {
      const opened = await store.bridge.openPluginDir?.()
      if (opened === false || (typeof opened === "object" && opened?.ok === false)) {
        store.toast((typeof opened === "object" ? opened?.message : undefined) || "当前平台不支持打开本地插件目录")
      }
      return
    }
    if (target.closest("[data-plugin-reload]")) {
      const res = await store.bridge.reloadPlugins?.()
      await applyPluginPolicyResult(res, "已重新扫描并刷新扩展目录")
      return
    }
    const trustBtn = target.closest<HTMLElement>("[data-plugin-trust]")
    if (trustBtn?.dataset.pluginTrust) {
      const id = trustBtn.dataset.pluginTrust
      const policy = store.pluginStatus?.policy ?? { trustedIds: [], disabledIds: [] }
      const trustedIds = [...new Set([...(policy.trustedIds ?? []), id])]
      const disabledIds = (policy.disabledIds ?? []).filter((item) => item !== id)
      const res = await store.bridge.updatePluginPolicy?.({ trustedIds, disabledIds })
      await applyPluginPolicyResult(res, "已信任并启用扩展：" + id)
      return
    }
    const untrustBtn = target.closest<HTMLElement>("[data-plugin-untrust]")
    if (untrustBtn?.dataset.pluginUntrust) {
      const id = untrustBtn.dataset.pluginUntrust
      const policy = store.pluginStatus?.policy ?? { trustedIds: [] }
      const trustedIds = (policy.trustedIds ?? []).filter((item) => item !== id)
      const res = await store.bridge.updatePluginPolicy?.({ trustedIds })
      await applyPluginPolicyResult(res, "已撤销扩展信任：" + id)
      return
    }
    const toggleDisableBtn = target.closest<HTMLElement>("[data-plugin-toggle-disable]")
    if (toggleDisableBtn?.dataset.pluginToggleDisable) {
      const id = toggleDisableBtn.dataset.pluginToggleDisable
      const policy = store.pluginStatus?.policy ?? { disabledIds: [] }
      const current = new Set(policy.disabledIds ?? [])
      const enabling = current.has(id)
      if (enabling) current.delete(id)
      else current.add(id)
      const res = await store.bridge.updatePluginPolicy?.({ disabledIds: [...current] })
      await applyPluginPolicyResult(res, (enabling ? "已恢复启用扩展：" : "已禁用扩展：") + id)
      return
    }
    const refreshModels = target.closest<HTMLElement>("[data-refresh-models]")
    if (refreshModels?.dataset.refreshModels) {
      const id = refreshModels.dataset.refreshModels
      const p = s.providers?.[id]
      const authMode = p?.cliAuth ? ($<HTMLSelectElement>("set-" + id + "-auth")?.value || p.authMode || "api-key") : "api-key"
      if ($("providers-form")) {
        const patch = collectProvidersPatch()
        store.settingsSnapshot = await store.bridge.saveSettings({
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
    const loginProviderBtn = target.closest<HTMLElement>("[data-login-provider]")
    if (loginProviderBtn?.dataset.loginProvider) {
      const id = loginProviderBtn.dataset.loginProvider
      const patch = collectProvidersPatch()
      const entry = patch[id] ?? {}
      const cliAuth = s.providers?.[id]?.cliAuth
      store.settingsSnapshot = await store.bridge.saveSettings({
        providers: { [id]: entry },
      })
      probeResults.set("provider:" + id, { ok: true, message: cliAuth?.loginStartMsg || "正在启动账号登录授权…" })
      renderSettingsBody()
      const res = await store.bridge.loginProvider(id, { cliPath: entry.cliPath })
      if (res.ok && cliAuth?.mode) await store.refreshProviderModels(id, cliAuth.mode)
      probeResults.set("provider:" + id, res as ProbeResult)
      renderSettingsBody()
      store.toast(res.ok ? (cliAuth?.loginSuccessToast || "账号认证成功") : (cliAuth?.loginFailToast || "登录未完成"))
      return
    }
    const probeMcp = target.closest<HTMLElement>("[data-probe-mcp]")
    if (probeMcp?.dataset.probeMcp) {
      const id = probeMcp.dataset.probeMcp
      probeResults.set("mcp:" + id, { ok: true, message: "正在连接并探测 MCP 工具列表…" })
      renderSettingsBody()
      probeResults.set("mcp:" + id, (await store.bridge.probeService("mcp", id, store.activeTab?.id)) as ProbeResult)
      renderSettingsBody()
      return
    }
    const probeProv = target.closest<HTMLElement>("[data-probe-provider]")
    if (probeProv?.dataset.probeProvider) {
      const id = probeProv.dataset.probeProvider
      if ($("providers-form")) {
        const patch = collectProvidersPatch()
        store.settingsSnapshot = await store.bridge.saveSettings({
          providers: { [id]: patch[id] },
        })
      }
      const nextProv = store.settingsSnapshot.providers?.[id]
      const probeMsg = nextProv?.cliAuth && nextProv.authMode === nextProv.cliAuth.mode
        ? (nextProv.cliAuth.probeMsg || "正在检测本机 CLI 登录状态…")
        : "正在测试模型服务连通性…"
      probeResults.set("provider:" + id, { ok: true, message: probeMsg })
      renderSettingsBody()
      probeResults.set("provider:" + id, (await store.bridge.probeService("provider", id, store.activeTab?.id)) as ProbeResult)
      renderSettingsBody()
      return
    }
    const probePluginBtn = target.closest<HTMLElement>("[data-probe-plugin]")
    if (probePluginBtn?.dataset.probePlugin) {
      const pluginId = probePluginBtn.dataset.probePlugin
      const probeId = probePluginBtn.dataset.probeId ?? ""
      const form = probePluginBtn.closest<HTMLFormElement>("[data-plugin-config-form]")
      if (form) {
        const entry = collectPluginConfigForm(form)
        if (Object.keys(entry).length) {
          store.settingsSnapshot = await store.bridge.saveSettings({ pluginConfigs: { [pluginId]: entry } })
        }
      }
      callbacks.render()
      const key = "plugin:" + pluginId + ":" + probeId
      probeResults.set(key, { ok: true, message: "正在测试扩展连接…" })
      renderSettingsBody()
      probeResults.set(key, (await store.bridge.probeService("plugin", pluginId + ":" + probeId, store.activeTab?.id)) as ProbeResult)
      renderSettingsBody()
      return
    }
    const editAgent = target.closest<HTMLElement>("[data-edit-agent]")
    if (editAgent) { editingAgentId = editAgent.dataset.editAgent ?? null; renderSettingsBody(); return }
    if (target.id === "cancel-edit-agent") { editingAgentId = null; renderSettingsBody(); return }
    const delAgent = target.closest<HTMLElement>("[data-del-agent]")
    if (delAgent) {
      const next = s.agents.filter((item) => item.id !== delAgent.dataset.delAgent)
      store.settingsSnapshot = await store.bridge.saveSettings({ agents: next })
      if (editingAgentId === delAgent.dataset.delAgent) editingAgentId = null
      renderSettingsBody()
      callbacks.render()
      store.toast("已删除 Agent")
      return
    }
    const editSkill = target.closest<HTMLElement>("[data-edit-skill]")
    if (editSkill) { editingSkillId = editSkill.dataset.editSkill ?? null; renderSettingsBody(); return }
    if (target.id === "cancel-edit-skill") { editingSkillId = null; renderSettingsBody(); return }
    const delSkill = target.closest<HTMLElement>("[data-del-skill]")
    if (delSkill) {
      const next = s.skills.filter((item) => item.id !== delSkill.dataset.delSkill)
      store.settingsSnapshot = await store.bridge.saveSettings({ skills: next })
      if (editingSkillId === delSkill.dataset.delSkill) editingSkillId = null
      renderSettingsBody()
      callbacks.render()
      store.toast("已删除 Skill")
      return
    }
    const editMcp = target.closest<HTMLElement>("[data-edit-mcp]")
    if (editMcp) { editingMcpId = editMcp.dataset.editMcp ?? null; renderSettingsBody(); return }
    if (target.id === "cancel-edit-mcp") { editingMcpId = null; renderSettingsBody(); return }
    const delMcp = target.closest<HTMLElement>("[data-del-mcp]")
    if (delMcp) {
      const next = s.mcpServers.filter((item) => item.id !== delMcp.dataset.delMcp)
      store.settingsSnapshot = await store.bridge.saveSettings({ mcpServers: next })
      if (editingMcpId === delMcp.dataset.delMcp) editingMcpId = null
      renderSettingsBody()
      callbacks.render()
      store.toast("已删除 MCP 服务")
    }
  }))

  $("settings-content").addEventListener("submit", store.safe(async (event: Event) => {
    event.preventDefault()
    const form = event.target as HTMLFormElement | null
    if (!form) return
    const formId = form.getAttribute("id")
    const s = store.settingsSnapshot
    if (formId === "plugin-directory-form") {
      const reset = (event as SubmitEvent).submitter?.hasAttribute("data-plugin-reset")
      const input = $<HTMLInputElement>("plugin-directory")
      const directory = reset ? "" : input.value.trim()
      const error = $("plugin-directory-error")
      const controls = form.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input,button")
      error.hidden = true
      for (const el of controls) el.disabled = true
      try {
        const res = await store.bridge.updatePluginPolicy({ directory })
        const count = res.status?.external?.length ?? 0
        await applyPluginPolicyResult(res, (directory ? "已保存插件目录" : "已恢复默认插件目录") + "，发现 " + count + " 个外部插件")
      } catch (err) {
        error.textContent = err instanceof Error ? err.message : String(err)
        error.hidden = false
      } finally {
        for (const el of controls) el.disabled = false
        if (!error.hidden) input.focus()
      }
      return
    }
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
      const existing = s.mcpServers.find((item) => item.id === id)
      const parseArgs = (raw: string) => {
        const out: string[] = []
        let cur = ""
        let quote: string | null = null
        let hasToken = false
        for (let i = 0; i < raw.length; i++) {
          const ch = raw[i]
          if (quote) {
            if (ch === quote) quote = null
            else if (ch === "\\" && quote === '"' && (raw[i + 1] === '"' || raw[i + 1] === "\\")) cur += raw[++i]
            else cur += ch
          } else if (/\s/.test(ch)) {
            if (hasToken) { out.push(cur); cur = ""; hasToken = false }
          } else if (ch === '"' || ch === "'") {
            quote = ch; hasToken = true
          } else {
            cur += ch; hasToken = true
          }
        }
        if (hasToken) out.push(cur)
        return out
      }
      const entry = {
        id,
        name: String(data.get("name") || "").trim(),
        transport: String(data.get("transport") || "http"),
        url: String(data.get("url") || "").trim(),
        command: String(data.get("command") || "").trim(),
        args: parseArgs(String(data.get("args") || "")),
        ...(existing?.env ? { env: existing.env } : {}),
        ...(existing?.headers ? { headers: existing.headers } : {}),
        ...(token ? { authToken: token } : {}),
      }
      const exists = !!existing
      const next = exists ? s.mcpServers.map((item) => item.id === id ? entry : item) : [...s.mcpServers, entry]
      store.settingsSnapshot = await store.bridge.saveSettings({ mcpServers: next })
      editingMcpId = null
      renderSettingsBody()
      callbacks.render()
      store.toast(exists ? "MCP 服务已更新" : "已添加 MCP 服务：" + entry.name)
      return
    }
    if (formId === "security-form") {
      const data = new FormData(form)
      const splitLines = (raw: FormDataEntryValue | null) => String(raw || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
      const allowedExecEnvVars = splitLines(data.get("allowedExecEnvVars"))
      store.settingsSnapshot = await store.bridge.saveSettings({
        security: { allowedExecEnvVars },
      })
      renderSettingsBody()
      store.toast("安全策略已保存")
      return
    }
    if (form.dataset.pluginConfigForm) {
      const pluginId = form.dataset.pluginConfigForm
      const entry = collectPluginConfigForm(form)
      store.settingsSnapshot = await store.bridge.saveSettings({ pluginConfigs: { [pluginId]: entry } })
      for (const key of [...probeResults.keys()]) {
        if (key.startsWith("plugin:" + pluginId + ":")) probeResults.delete(key)
      }
      renderSettingsBody()
      callbacks.render()
      store.toast("扩展配置已保存")
      return
    }
    if (formId === "providers-form") {
      const providersPatch = collectProvidersPatch()
      store.settingsSnapshot = await store.bridge.saveSettings({ providers: providersPatch })
      renderSettingsBody()
      store.toast("服务设置已保存")
    }
  }))

  async function askCloseDialog({ heading, message, discardLabel, saveLabel, running = false }: {
    heading: string
    message: string
    discardLabel: string
    saveLabel: string
    running?: boolean
  }): Promise<string> {
    const dialog = $<HTMLDialogElement>("close-tab-dialog")
    if (dialog.open) return "cancel"
    $("close-tab-heading").textContent = heading
    $("close-tab-message").textContent = message
    dialog.classList.toggle("has-running-blueprints", running)
    const dismiss = $("close-tab-cancel")
    dismiss.title = running ? "关闭弹窗，继续运行" : "取消"
    dismiss.setAttribute("aria-label", dismiss.title)
    $("close-tab-tray").hidden = !running
    $("close-tab-save").hidden = !saveLabel
    $("close-tab-discard").textContent = discardLabel
    $("close-tab-save").textContent = saveLabel
    return new Promise((resolve) => {
      dialog.returnValue = "cancel"
      dialog.addEventListener("close", () => resolve(dialog.returnValue), { once: true })
      dialog.showModal()
    })
  }

  function confirmUnsavedTab(name: string): Promise<string> {
    return askCloseDialog({
      heading: "保存修改？",
      message: "「" + name + "」有未保存的修改。",
      discardLabel: "关闭草稿",
      saveLabel: "保存并关闭",
    })
  }

  function confirmReloadDirtyTab(name: string): Promise<string> {
    return askCloseDialog({
      heading: "从磁盘重新加载？",
      message: "「" + name + "」有未保存的编辑，重新加载将用磁盘版本替换当前画布（仍可通过 Ctrl+Z 撤销）。",
      discardLabel: "加载磁盘版本",
      saveLabel: "",
    })
  }

  function confirmWindowClose(dirtyCount: number, runCount: number, watchCount = 0): Promise<string> {
    if (runCount || watchCount) {
      const dirty = dirtyCount ? "有 " + dirtyCount + " 个蓝图尚未保存。" : ""
      const activeParts: string[] = []
      if (runCount) activeParts.push(runCount + " 个蓝图正在运行")
      if (watchCount) activeParts.push(watchCount + " 个后台监听守护中")
      return askCloseDialog({
        heading: activeParts.join(" · "),
        message: dirty + "退出会中断所有活跃运行与触发监听。转到后台可在系统托盘中继续工作。",
        running: true,
        discardLabel: dirtyCount ? "不保存并退出" : "停止并退出",
        saveLabel: dirtyCount ? "保存并退出" : "",
      })
    }
    return askCloseDialog({
      heading: "退出 BP Studio？",
      message: "当前有 " + dirtyCount + " 个标签存在未保存修改。",
      discardLabel: "不保存退出",
      saveLabel: "逐个保存并退出",
    })
  }

  return { showSubgraph, openSettingsDialog, confirmUnsavedTab, confirmReloadDirtyTab, confirmWindowClose }
}
