"use strict"
import { $ } from "./icons.js"
import { createSubgraphDialog } from "./subgraph-dialog.js"
import {
  renderProbeHtml,
  readModelPickerValue,
  repopulateModelSelect,
  renderAgentsSettings,
  renderSkillsSettings,
  renderMcpSettings,
  renderProvidersSettings,
  renderPluginsSettings,
  renderSecuritySettings,
} from "./settings-renderers.js"

export function createDialogs(store, callbacks) {
  const { showSubgraph, openEmbeddedSubgraph } = createSubgraphDialog(store, callbacks)

  let settingsTab = "agents"
  let editingAgentId = null
  let editingSkillId = null
  let editingMcpId = null
  const probeResults = new Map()

  function updateComfyProbe(kind, result, container = $(kind + "-probe")) {
    if (!container?.isConnected) return
    const key = kind + ":"
    probeResults.set(key, result)
    container.innerHTML = renderProbeHtml(probeResults, key)
  }

  function renderSettingsTabs() {
    for (const btn of $("settings-tabs").querySelectorAll("[data-settings-tab]")) {
      btn.setAttribute("aria-selected", String(btn.dataset.settingsTab === settingsTab))
    }
  }

  function renderSettingsBody() {
    const s = store.settingsSnapshot
    renderSettingsTabs()
    const container = $("settings-content")
    if (settingsTab === "agents") container.innerHTML = renderAgentsSettings(store, s, editingAgentId)
    else if (settingsTab === "skills") container.innerHTML = renderSkillsSettings(s, editingSkillId)
    else if (settingsTab === "mcp") container.innerHTML = renderMcpSettings(s, editingMcpId, probeResults)
    else if (settingsTab === "plugins") container.innerHTML = renderPluginsSettings(store)
    else if (settingsTab === "security") container.innerHTML = renderSecuritySettings(s)
    else container.innerHTML = renderProvidersSettings(store, s, probeResults)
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
      repopulateModelSelect(store, "ag-model", target.value, undefined, "", true, "跟随该服务默认模型")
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
      repopulateModelSelect(store, "set-codex-model", "codex", mode, nextVal, mode === "codex-cli", "自动（使用 Codex CLI 默认模型）")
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
      repopulateModelSelect(store, "set-gemini-model", "gemini", mode, nextVal, mode === "antigravity-cli", "自动（使用 Antigravity CLI 默认模型）")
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
    if (formId === "security-form") {
      const data = new FormData(form)
      const splitLines = (raw) => String(raw || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
      const allowedExecDirs = splitLines(data.get("allowedExecDirs"))
      const allowedExecEnvVars = splitLines(data.get("allowedExecEnvVars"))
      store.settingsSnapshot = await store.bridge.saveSettings({
        security: { allowedExecDirs, allowedExecEnvVars },
      })
      renderSettingsBody()
      store.toast("安全策略已保存")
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

  async function askCloseDialog({ heading, message, discardLabel, saveLabel, running = false }) {
    const dialog = $("close-tab-dialog")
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

  function confirmUnsavedTab(name) {
    return askCloseDialog({
      heading: "保存修改？",
      message: "「" + name + "」有未保存的修改。",
      discardLabel: "关闭草稿",
      saveLabel: "保存并关闭",
    })
  }

  function confirmWindowClose(dirtyCount, runCount) {
    if (runCount) {
      const dirty = dirtyCount ? "有 " + dirtyCount + " 个蓝图尚未保存。" : ""
      return askCloseDialog({
        heading: runCount + " 个蓝图正在运行",
        message: dirty + "退出会中断所有运行。转到后台可在系统托盘中继续运行。",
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

  return { showSubgraph, openEmbeddedSubgraph, openSettingsDialog, confirmUnsavedTab, confirmWindowClose }
}
