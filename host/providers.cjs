"use strict"
const { asRecord } = require("../sdk/node.cjs")
const { normalizeSkill } = require("./skills.cjs")
const { normalizeMcpServer } = require("./mcp.cjs")
const {
  PROVIDER_PRESETS,
  getPresetModels,
  defaultAgents,
  normalizeAgentProfile,
  createAgentRuntime,
} = require("./agent-runtime.cjs")

const COMFY_CLOUD_ORIGIN = "https://cloud.comfy.org"

function defaultSettings() {
  return {
    codex: {
      authMode: "api-key",
      cliPath: "codex",
      sandbox: "read-only",
      endpoint: PROVIDER_PRESETS.codex.endpoint,
      model: PROVIDER_PRESETS.codex.model,
      apiKey: "",
    },
    providers: {
      codex: {
        authMode: "api-key",
        cliPath: "codex",
        sandbox: "read-only",
        endpoint: PROVIDER_PRESETS.codex.endpoint,
        model: PROVIDER_PRESETS.codex.model,
        apiKey: "",
      },
      gemini: {
        authMode: "api-key",
        cliPath: "agy",
        sandbox: "read-only",
        endpoint: PROVIDER_PRESETS.gemini.endpoint,
        model: PROVIDER_PRESETS.gemini.model,
        apiKey: "",
      },
      deepseek: { endpoint: PROVIDER_PRESETS.deepseek.endpoint, model: PROVIDER_PRESETS.deepseek.model, apiKey: "" },
      anthropic: { endpoint: PROVIDER_PRESETS.anthropic.endpoint, model: PROVIDER_PRESETS.anthropic.model, apiKey: "" },
      custom: { endpoint: PROVIDER_PRESETS.custom.endpoint, model: PROVIDER_PRESETS.custom.model, apiKey: "" },
    },
    agents: defaultAgents(),
    skills: [],
    mcpServers: [],
    comfy: {
      localUrl: "http://127.0.0.1:8188",
      cloudUrl: "",
      cloudApiKey: "",
    },
    plugins: {
      allowExternal: false,
      trustedIds: [],
      disabledIds: [],
    },
    security: {
      allowedExecDirs: [],
      allowedExecEnvVars: [],
    },
  }
}

function cleanStringList(list) {
  if (!Array.isArray(list)) return []
  return [...new Set(list.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()))]
}

function normalizePluginPolicy(raw) {
  const entry = asRecord(raw) ? raw : {}
  return {
    allowExternal: entry.allowExternal === true,
    trustedIds: cleanStringList(entry.trustedIds),
    disabledIds: cleanStringList(entry.disabledIds),
  }
}

function normalizeSecurityPolicy(raw) {
  const entry = asRecord(raw) ? raw : {}
  return {
    allowedExecDirs: cleanStringList(entry.allowedExecDirs),
    allowedExecEnvVars: cleanStringList(entry.allowedExecEnvVars),
  }
}

function cleanString(value, fallback = "") {
  return typeof value === "string" ? value.trim() : fallback
}

function normalizeProviderEntry(id, raw, fallback) {
  const entry = asRecord(raw) ? raw : {}
  const base = {
    endpoint: cleanString(entry.endpoint, fallback.endpoint) || fallback.endpoint,
    model: cleanString(entry.model, fallback.model) || fallback.model,
    apiKey: cleanString(entry.apiKey, ""),
  }
  if (id === "codex") {
    base.authMode = entry.authMode === "codex-cli" ? "codex-cli" : "api-key"
    base.cliPath = cleanString(entry.cliPath, fallback.cliPath || "codex") || "codex"
    base.sandbox = entry.sandbox === "workspace-write" ? "workspace-write" : "read-only"
    if (base.authMode === "codex-cli" && typeof entry.model === "string") {
      base.model = entry.model.trim()
    }
  } else if (id === "gemini") {
    base.authMode = entry.authMode === "antigravity-cli" ? "antigravity-cli" : "api-key"
    base.cliPath = cleanString(entry.cliPath, fallback.cliPath || "agy") || "agy"
    base.sandbox = entry.sandbox === "workspace-write" ? "workspace-write" : "read-only"
    if (base.authMode === "antigravity-cli" && typeof entry.model === "string") {
      base.model = entry.model.trim()
    }
  }
  return base
}

function normalizeSettings(raw) {
  const base = defaultSettings()
  const input = asRecord(raw) ? raw : {}
  const rawProviders = asRecord(input.providers) ? input.providers : {}
  const codexRaw = asRecord(input.codex) ? input.codex : rawProviders.codex
  const codex = normalizeProviderEntry("codex", { ...rawProviders.codex, ...codexRaw }, base.providers.codex)
  const providers = {
    codex,
    gemini: normalizeProviderEntry("gemini", rawProviders.gemini, base.providers.gemini),
    deepseek: normalizeProviderEntry("deepseek", rawProviders.deepseek, base.providers.deepseek),
    anthropic: normalizeProviderEntry("anthropic", rawProviders.anthropic, base.providers.anthropic),
    custom: normalizeProviderEntry("custom", rawProviders.custom, base.providers.custom),
  }
  const agents = Array.isArray(input.agents)
    ? input.agents.map(normalizeAgentProfile).filter(Boolean)
    : base.agents
  const skills = Array.isArray(input.skills)
    ? input.skills.map(normalizeSkill).filter(Boolean)
    : []
  const mcpServers = Array.isArray(input.mcpServers)
    ? input.mcpServers.map(normalizeMcpServer).filter(Boolean)
    : []
  const comfy = asRecord(input.comfy) ? input.comfy : {}
  return {
    codex: { ...codex },
    providers,
    agents,
    skills,
    mcpServers,
    comfy: {
      localUrl: cleanString(comfy.localUrl, base.comfy.localUrl),
      cloudUrl: cleanString(comfy.cloudUrl, ""),
      cloudApiKey: cleanString(comfy.cloudApiKey, ""),
    },
    plugins: normalizePluginPolicy(input.plugins),
    security: normalizeSecurityPolicy(input.security),
  }
}

function mergeProviderPatch(current, patch) {
  if (!asRecord(patch)) return current
  const merged = {
    ...current,
    endpoint: patch.endpoint !== undefined ? patch.endpoint : current.endpoint,
    model: patch.model !== undefined ? patch.model : current.model,
    apiKey: patch.apiKey !== undefined ? patch.apiKey : current.apiKey,
  }
  if (patch.authMode !== undefined) merged.authMode = patch.authMode
  if (patch.cliPath !== undefined) merged.cliPath = patch.cliPath
  if (patch.sandbox !== undefined) merged.sandbox = patch.sandbox
  return merged
}

function mergeMcpServers(currentList, nextList) {
  const previous = new Map((currentList ?? []).map((item) => [item.id, item]))
  return nextList.map((raw, index) => {
    const normalized = normalizeMcpServer(raw, index)
    if (!normalized) return null
    const old = previous.get(normalized.id)
    if (raw.authToken === undefined && old?.authToken) normalized.authToken = old.authToken
    return normalized
  }).filter(Boolean)
}

function mergeSettingsPatch(current, patch) {
  const base = normalizeSettings(current)
  if (!asRecord(patch)) return base
  const patchProviders = asRecord(patch.providers) ? patch.providers : {}
  const codexMerged = mergeProviderPatch(
    mergeProviderPatch(base.providers.codex, patchProviders.codex),
    patch.codex,
  )
  const providers = {
    codex: codexMerged,
    gemini: mergeProviderPatch(base.providers.gemini, patchProviders.gemini),
    deepseek: mergeProviderPatch(base.providers.deepseek, patchProviders.deepseek),
    anthropic: mergeProviderPatch(base.providers.anthropic, patchProviders.anthropic),
    custom: mergeProviderPatch(base.providers.custom, patchProviders.custom),
  }
  const comfy = asRecord(patch.comfy) ? patch.comfy : {}
  const patchPlugins = asRecord(patch.plugins) ? patch.plugins : {}
  const patchSecurity = asRecord(patch.security) ? patch.security : {}
  return normalizeSettings({
    codex: codexMerged,
    providers,
    agents: Array.isArray(patch.agents) ? patch.agents : base.agents,
    skills: Array.isArray(patch.skills) ? patch.skills : base.skills,
    mcpServers: Array.isArray(patch.mcpServers) ? mergeMcpServers(base.mcpServers, patch.mcpServers) : base.mcpServers,
    comfy: {
      localUrl: comfy.localUrl !== undefined ? comfy.localUrl : base.comfy.localUrl,
      cloudUrl: comfy.cloudUrl !== undefined ? comfy.cloudUrl : base.comfy.cloudUrl,
      cloudApiKey: comfy.cloudApiKey !== undefined ? comfy.cloudApiKey : base.comfy.cloudApiKey,
    },
    plugins: {
      allowExternal: patchPlugins.allowExternal !== undefined ? patchPlugins.allowExternal : base.plugins.allowExternal,
      trustedIds: patchPlugins.trustedIds !== undefined ? patchPlugins.trustedIds : base.plugins.trustedIds,
      disabledIds: patchPlugins.disabledIds !== undefined ? patchPlugins.disabledIds : base.plugins.disabledIds,
    },
    security: {
      allowedExecDirs: patchSecurity.allowedExecDirs !== undefined ? patchSecurity.allowedExecDirs : base.security.allowedExecDirs,
      allowedExecEnvVars: patchSecurity.allowedExecEnvVars !== undefined ? patchSecurity.allowedExecEnvVars : base.security.allowedExecEnvVars,
    },
  })
}

function sanitizeSettingsForUI(settings, envFlags = {}, extra = {}) {
  const normalized = normalizeSettings(settings)
  const cachedCliModels = Array.isArray(extra.codexCliModels) && extra.codexCliModels.length
    ? extra.codexCliModels
    : getPresetModels("codex", "codex-cli")
  const presetAntigravityModels = getPresetModels("gemini", "antigravity-cli")
  const extraAntigravityModels = Array.isArray(extra.antigravityCliModels) ? extra.antigravityCliModels : []
  const seenAgy = new Set()
  const antigravityCliModels = []
  for (const item of [...extraAntigravityModels, ...presetAntigravityModels]) {
    const id = typeof item === "string" ? item.trim() : String(item?.id ?? "").trim()
    if (!id || seenAgy.has(id)) continue
    seenAgy.add(id)
    antigravityCliModels.push({ id, label: typeof item === "object" && item?.label ? item.label : id })
  }
  const sanitizeProvider = (id, envKeyFlag) => ({
    id,
    label: PROVIDER_PRESETS[id]?.label ?? id,
    endpoint: normalized.providers[id].endpoint,
    model: normalized.providers[id].model,
    models: getPresetModels(id, "api-key"),
    hasApiKey: Boolean(normalized.providers[id].apiKey),
    hasEnvApiKey: Boolean(envFlags[envKeyFlag]),
    ...(id === "codex" ? {
      authMode: normalized.providers.codex.authMode,
      cliPath: normalized.providers.codex.cliPath,
      sandbox: normalized.providers.codex.sandbox,
      cliModels: cachedCliModels,
    } : {}),
    ...(id === "gemini" ? {
      authMode: normalized.providers.gemini.authMode,
      cliPath: normalized.providers.gemini.cliPath,
      sandbox: normalized.providers.gemini.sandbox,
      cliModels: antigravityCliModels,
    } : {}),
  })
  const providers = {
    codex: sanitizeProvider("codex", "codexApiKey"),
    gemini: sanitizeProvider("gemini", "geminiApiKey"),
    deepseek: sanitizeProvider("deepseek", "deepseekApiKey"),
    anthropic: sanitizeProvider("anthropic", "anthropicApiKey"),
    custom: sanitizeProvider("custom", "customApiKey"),
  }
  return {
    codex: providers.codex,
    providers,
    agents: normalized.agents,
    skills: normalized.skills,
    mcpServers: normalized.mcpServers.map(({ authToken, ...rest }) => ({
      ...rest,
      hasAuthToken: Boolean(authToken),
    })),
    comfy: {
      localUrl: normalized.comfy.localUrl,
      cloudUrl: normalized.comfy.cloudUrl,
      defaultCloudUrl: COMFY_CLOUD_ORIGIN,
      hasCloudApiKey: Boolean(normalized.comfy.cloudApiKey),
      hasEnvCloudApiKey: Boolean(envFlags.comfyCloudApiKey),
    },
    plugins: normalized.plugins,
    security: normalized.security,
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("执行已取消"))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error("执行已取消"))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

async function performHttpRequest({ method = "GET", url, headers = {}, body, timeoutMs = 15000 }, signal, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== "function") throw new Error("当前运行环境不支持 HTTP 请求")
  if (!/^https?:\/\//i.test(url)) throw new Error("HTTP 请求地址必须以 http:// 或 https:// 开头")
  const controller = new AbortController()
  const onAbort = () => controller.abort(signal?.reason)
  signal?.addEventListener("abort", onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(new Error("HTTP 请求超时 (" + timeoutMs + " ms)")), Math.max(100, timeoutMs))
  try {
    const reqHeaders = { ...(asRecord(headers) ? headers : {}) }
    let payload
    if (!["GET", "HEAD"].includes(String(method).toUpperCase()) && body !== undefined && body !== "") {
      if (typeof body === "string") payload = body
      else {
        payload = JSON.stringify(body)
        if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === "content-type")) {
          reqHeaders["Content-Type"] = "application/json"
        }
      }
    }
    const response = await fetchImpl(url, {
      method: String(method).toUpperCase(),
      headers: reqHeaders,
      ...(payload !== undefined ? { body: payload } : {}),
      signal: controller.signal,
    })
    const text = await response.text()
    if (!response.ok) {
      throw new Error("HTTP " + response.status + " " + (response.statusText || "") + (text ? " · " + text.slice(0, 140) : ""))
    }
    return { status: response.status, text }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", onAbort)
  }
}

function bytesToBase64(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let binary = ""
  const chunk = 0x8000
  for (let offset = 0; offset < view.length; offset += chunk) {
    binary += String.fromCharCode(...view.subarray(offset, offset + chunk))
  }
  return btoa(binary)
}

function base64ToBytes(encoded) {
  const binary = atob(encoded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function mimeForImage(filename) {
  const ext = String(filename ?? "").toLowerCase().split(".").pop()
  const map = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", bmp: "image/bmp" }
  return map[ext] ?? "image/png"
}

function basename(filepath) {
  const parts = String(filepath ?? "image.png").split(/[\\/]/)
  return parts[parts.length - 1] || "image.png"
}

function extractResponseText(payload) {
  if (typeof payload?.output_text === "string" && payload.output_text) return payload.output_text
  if (Array.isArray(payload?.output)) {
    const chunks = []
    for (const item of payload.output) {
      for (const content of item?.content ?? []) {
        if (typeof content?.text === "string") chunks.push(content.text)
      }
    }
    if (chunks.length) return chunks.join("\n")
  }
  const choice = payload?.choices?.[0]?.message?.content
  if (typeof choice === "string") return choice
  if (Array.isArray(choice)) return choice.map((item) => item?.text ?? "").filter(Boolean).join("\n")
  return JSON.stringify(payload)
}

function createCodexAdapter(config, io, fetchImpl = globalThis.fetch) {
  const endpoint = cleanString(config.endpoint, defaultSettings().codex.endpoint)
  const apiKey = cleanString(config.apiKey, "")
  const defaultModel = cleanString(config.model, defaultSettings().codex.model)
  return {
    async run(request, signal, hooks = {}) {
      if (!apiKey) throw new Error("尚未配置 Codex API Key，请在「Agent / 服务」中配置或设置环境变量 OPENAI_API_KEY")
      if (typeof fetchImpl !== "function") throw new Error("当前运行环境不支持网络请求")
      const model = cleanString(request.model, defaultModel) || defaultModel
      hooks.report?.("准备请求 · " + model)
      const extras = request.extras && Object.keys(request.extras).length
        ? "\n\n附加输入:\n" + JSON.stringify(request.extras, null, 2)
        : ""
      const promptText = request.prompt + extras
      const isChat = /\/chat\/completions\/?$/i.test(endpoint)
      const content = isChat
        ? [{ type: "text", text: promptText }]
        : [{ type: "input_text", text: promptText }]
      for (const image of request.images ?? []) {
        const bytes = await io.readBinary(image.path)
        const dataUrl = "data:" + mimeForImage(image.path) + ";base64," + bytesToBase64(bytes)
        content.push(isChat
          ? { type: "image_url", image_url: { url: dataUrl } }
          : { type: "input_image", image_url: dataUrl })
      }
      const body = isChat
        ? { model, messages: [{ role: "user", content }] }
        : { model, input: [{ role: "user", content }] }
      hooks.report?.("请求模型中 · " + model)
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + apiKey,
        },
        body: JSON.stringify(body),
        signal,
      })
      if (!response.ok) {
        const detail = await response.text().catch(() => "")
        throw new Error("Codex 请求失败 (" + response.status + ")：" + (detail.slice(0, 180) || response.statusText))
      }
      const payload = await response.json()
      return extractResponseText(payload)
    },
  }
}

function createComfyLocalAdapter(config, io, fetchImpl = globalThis.fetch) {
  const baseUrl = cleanString(config.localUrl, "").replace(/\/+$/, "")
  return {
    async submit(job, signal) {
      if (!baseUrl) throw new Error("尚未配置本地 ComfyUI 服务地址，请在「Agent / 服务」中配置")
      if (job.format !== "api") {
        throw new Error("本地 ComfyUI 执行需要 API Format 工作流 JSON（请在 ComfyUI 导出 API Format）")
      }
      if (typeof fetchImpl !== "function") throw new Error("当前运行环境不支持网络请求")
      const prompt = asRecord(job.workflow?.prompt)
        ? structuredClone(job.workflow.prompt)
        : structuredClone(job.workflow)
      for (const upload of job.uploads ?? []) {
        const bytes = await io.readBinary(upload.image.path)
        const form = new FormData()
        const name = basename(upload.image.path)
        form.append("image", new Blob([bytes], { type: mimeForImage(name) }), name)
        form.append("overwrite", "true")
        const uploaded = await fetchImpl(baseUrl + "/upload/image", { method: "POST", body: form, signal })
        if (!uploaded.ok) throw new Error("上传图片到 ComfyUI 失败 (" + uploaded.status + ")")
        const info = await uploaded.json()
        const ref = info.subfolder ? info.subfolder + "/" + info.name : info.name
        if (asRecord(prompt[upload.nodeId]?.inputs)) prompt[upload.nodeId].inputs[upload.input] = ref
      }
      const clientId = "bpstudio-" + (job.runId ?? crypto.randomUUID())
      const response = await fetchImpl(baseUrl + "/prompt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt, client_id: clientId }),
        signal,
      })
      if (!response.ok) {
        const detail = await response.text().catch(() => "")
        throw new Error("提交到本地 ComfyUI 失败 (" + response.status + ")：" + (detail.slice(0, 180) || response.statusText))
      }
      const payload = await response.json()
      if (!payload.prompt_id) throw new Error("本地 ComfyUI 未返回任务 ID")
      return { promptId: payload.prompt_id, baseUrl }
    },
    async wait(handle, { signal, report }) {
      for (;;) {
        signal?.throwIfAborted()
        const response = await fetchImpl(handle.baseUrl + "/history/" + encodeURIComponent(handle.promptId), { signal })
        if (!response.ok) throw new Error("查询 ComfyUI 任务状态失败 (" + response.status + ")")
        const history = await response.json()
        const entry = history?.[handle.promptId]
        if (entry) {
          const status = entry.status
          if (status?.status_str === "error") {
            throw new Error("ComfyUI 执行出错：" + JSON.stringify(status.messages ?? "未知错误").slice(0, 180))
          }
          handle.outputs = entry.outputs ?? {}
          report?.("生成完成")
          return
        }
        report?.("等待本地 ComfyUI 生成中…")
        await sleep(800, signal)
      }
    },
    async images(handle, signal) {
      const results = []
      for (const nodeOutput of Object.values(handle.outputs ?? {})) {
        for (const image of nodeOutput?.images ?? []) {
          const params = new URLSearchParams({
            filename: image.filename,
            subfolder: image.subfolder ?? "",
            type: image.type ?? "output",
          })
          const response = await fetchImpl(handle.baseUrl + "/view?" + params.toString(), { signal })
          if (!response.ok) throw new Error("拉取 ComfyUI 输出图片失败：" + image.filename)
          const bytes = new Uint8Array(await response.arrayBuffer())
          const savedPath = await io.saveArtifact(image.filename, bytes, signal)
          results.push({ kind: "image", path: savedPath })
        }
      }
      return results
    },
  }
}

function resolveComfyCloudUrl(config) {
  return cleanString(config.cloudUrl).replace(/\/+$/, "") || COMFY_CLOUD_ORIGIN
}

function isOfficialComfyCloudUrl(endpoint) {
  return URL.canParse(endpoint) && new URL(endpoint).origin === COMFY_CLOUD_ORIGIN
}

function validateComfyCloudApiKey(apiKey) {
  if (/[^\x21-\x7e]/.test(apiKey)) {
    throw new Error("Comfy Cloud API Key 格式有误。请在「工具 → Agent / 服务 → 模型与 Comfy」中只粘贴完整密钥")
  }
}

function referencedCloudAssets(workflow) {
  const ids = new Set()
  const visit = (value) => {
    if (!value || typeof value !== "object") return
    if (value.__type === "core/ASSET" && typeof value.info?.id === "string") ids.add(value.info.id.toLowerCase())
    Object.values(value).forEach(visit)
  }
  visit(workflow)
  return ids
}

function createOfficialComfyCloudAdapter(apiKey, io, fetchImpl) {
  const apiUrl = COMFY_CLOUD_ORIGIN + "/api/v2"
  const headers = { Authorization: "Bearer " + apiKey }
  const activeStatuses = ["queued", "running", "canceling"]
  const cloudLink = (link) => {
    const url = typeof link === "string" && link && URL.canParse(link, COMFY_CLOUD_ORIGIN)
      && new URL(link, COMFY_CLOUD_ORIGIN)
    if (!url || url.origin !== COMFY_CLOUD_ORIGIN) throw new Error("Comfy Cloud 返回了无效的任务或资源地址")
    return url.href
  }
  async function readJson(url, operation, init) {
    const response = await fetchImpl(url, { ...init, headers: { ...headers, ...init.headers }, redirect: "error" })
    if (!response.ok) {
      const body = await response.json().catch(() => null)
      const detail = body?.error?.message ?? response.statusText
      throw new Error(operation + "失败 (HTTP " + response.status + ")" + (detail ? "：" + detail : ""))
    }
    return response.json()
  }
  return {
    async submit(job, signal) {
      if (!apiKey) throw new Error("请在「Agent / 服务」中填写 Comfy Cloud API Key")
      validateComfyCloudApiKey(apiKey)
      if (job.format !== "api") throw new Error("Comfy Cloud 执行需要 API Format 工作流 JSON")
      if (typeof fetchImpl !== "function") throw new Error("当前运行环境不支持网络请求")
      const workflow = structuredClone(asRecord(job.workflow?.prompt) ? job.workflow.prompt : job.workflow)
      for (const upload of job.uploads ?? []) {
        const filename = basename(upload.image.path)
        const mime = mimeForImage(filename)
        const bytes = await io.readBinary(upload.image.path)
        const form = new FormData()
        form.append("content_type", mime)
        form.append("file_path", filename)
        form.append("file", new Blob([bytes], { type: mime }), filename)
        const asset = await readJson(apiUrl + "/assets", "上传参考图片到 Comfy Cloud", {
          method: "POST", body: form, signal,
        })
        if (!asset.id || !asset.hash) throw new Error("Comfy Cloud 未返回完整的图片资源信息")
        workflow[upload.nodeId].inputs[upload.input] = {
          __type: "core/ASSET",
          info: { id: asset.id, hash: asset.hash, file_path: filename },
        }
      }
      const result = await readJson(apiUrl + "/jobs", "提交到 Comfy Cloud", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({ workflow }),
        signal,
      })
      return {
        statusUrl: cloudLink(result.urls?.self),
        result,
        jobId: result.id,
        ...(job.deleteCloudImages ? { referenceAssets: referencedCloudAssets(workflow) } : {}),
      }
    },
    async wait(handle, { signal, report }) {
      for (;;) {
        signal?.throwIfAborted()
        const { status, progress, error } = handle.result
        if (status === "succeeded") {
          report?.("云端生成完成")
          return
        }
        if (!activeStatuses.includes(status)) {
          throw new Error("Comfy Cloud 任务未完成：" + (error?.message ?? status ?? "状态未知"))
        }
        const detail = Number.isFinite(progress?.value) ? " · " + Math.round(progress.value * 100) + "%" : ""
        report?.("云端状态 · " + status + detail)
        // The submission snapshot can be polled immediately. Space out subsequent polls.
        handle.result = await readJson(handle.statusUrl, "查询 Comfy Cloud 任务状态", { signal })
        if (activeStatuses.includes(handle.result.status)) await sleep(1000, signal)
      }
    },
    async images(handle, signal) {
      const results = []
      const imageOutputs = (handle.result.outputs ?? []).filter((output) => output.type === "image")
      for (const output of imageOutputs) {
        const filename = basename(output.name)
        const response = await fetchImpl(cloudLink(output.url), { headers, signal })
        if (!response.ok) throw new Error("下载 Comfy Cloud 输出失败 (HTTP " + response.status + ")：" + filename)
        const bytes = new Uint8Array(await response.arrayBuffer())
        const savedPath = await io.saveArtifact(filename, bytes, signal)
        results.push({ kind: "image", path: savedPath })
      }
      if (handle.referenceAssets) handle.downloadedImages = imageOutputs
      return results
    },
    async deleteImages(handle, signal) {
      const cleanup = { deleted: 0, absent: 0, warnings: [] }
      if (!io.durableArtifacts) {
        cleanup.warnings.push("当前执行器只缓存了图片，已保留云端副本")
        return cleanup
      }
      if (!handle.referenceAssets || !handle.downloadedImages || !handle.jobId
          || handle.result.status !== "succeeded" || handle.result.id !== handle.jobId) {
        cleanup.warnings.push("未能确认本次云端任务和已下载的结果，跳过云端图片清理")
        return cleanup
      }
      const ids = new Set()
      const warnings = new Set()
      for (const output of handle.downloadedImages) {
        const id = typeof output.id === "string" ? output.id.toLowerCase() : ""
        if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)
            || (output.job_id && output.job_id !== handle.jobId) || handle.referenceAssets.has(id)) {
          warnings.add("有图片无法确认是本次任务新生成的云端资产，已跳过")
          continue
        }
        ids.add(id)
      }
      const deadline = AbortSignal.timeout(10000)
      const cleanupSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
      for (const id of ids) {
        signal?.throwIfAborted()
        try {
          const response = await fetchImpl(apiUrl + "/assets/" + id, { method: "DELETE", headers, signal: cleanupSignal, redirect: "error" })
          if (response.status === 204) cleanup.deleted++
          else if (response.status === 404) cleanup.absent++
          else if (response.status === 409) warnings.add("Comfy Cloud 仍在引用部分生成图，已保留这些云端副本（HTTP 409）")
          else warnings.add("Comfy Cloud 删除生成图失败（HTTP " + response.status + "）")
        } catch {
          signal?.throwIfAborted()
          if (deadline.aborted) {
            warnings.add("Comfy Cloud 图片清理超时")
            break
          }
          warnings.add("Comfy Cloud 图片清理遇到网络错误")
        }
      }
      cleanup.warnings = [...warnings]
      return cleanup
    },
  }
}

function createComfyCloudAdapter(config, io, fetchImpl = globalThis.fetch) {
  const endpoint = resolveComfyCloudUrl(config)
  const apiKey = cleanString(config.cloudApiKey, "")
  if (isOfficialComfyCloudUrl(endpoint)) return createOfficialComfyCloudAdapter(apiKey, io, fetchImpl)
  const headers = () => ({
    "Content-Type": "application/json",
    ...(apiKey ? { Authorization: "Bearer " + apiKey } : {}),
  })
  return {
    async submit(job, signal) {
      validateComfyCloudApiKey(apiKey)
      if (job.format !== "api") {
        throw new Error("Comfy Cloud 执行需要 API Format 工作流 JSON")
      }
      if (typeof fetchImpl !== "function") throw new Error("当前运行环境不支持网络请求")
      const uploads = []
      for (const upload of job.uploads ?? []) {
        const bytes = await io.readBinary(upload.image.path)
        uploads.push({
          nodeId: upload.nodeId,
          input: upload.input,
          filename: basename(upload.image.path),
          mime: mimeForImage(upload.image.path),
          dataBase64: bytesToBase64(bytes),
        })
      }
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ workflow: job.workflow, values: job.values, bindings: job.bindings, uploads }),
        signal,
      })
      if (!response.ok) {
        const detail = await response.text().catch(() => "")
        throw new Error("提交到 Comfy Cloud 失败 (" + response.status + ")：" + (detail.slice(0, 180) || response.statusText))
      }
      const payload = await response.json()
      return {
        id: payload.id ?? payload.job_id ?? payload.run_id ?? "",
        statusUrl: payload.status_url ?? (payload.id ? endpoint + "/" + encodeURIComponent(payload.id) : ""),
        status: payload.status ?? (payload.images || payload.outputs ? "completed" : "pending"),
        images: payload.images ?? payload.outputs ?? null,
      }
    },
    async wait(handle, { signal, report }) {
      while (!["completed", "succeeded", "done"].includes(String(handle.status).toLowerCase())) {
        signal?.throwIfAborted()
        if (!handle.statusUrl) throw new Error("Comfy Cloud 未返回任务状态查询地址")
        const response = await fetchImpl(handle.statusUrl, { headers: headers(), signal })
        if (!response.ok) throw new Error("查询 Comfy Cloud 状态失败 (" + response.status + ")")
        const payload = await response.json()
        handle.status = payload.status ?? handle.status
        if (["failed", "error", "canceled"].includes(String(handle.status).toLowerCase())) {
          throw new Error("Comfy Cloud 任务失败：" + (payload.error ?? payload.message ?? handle.status))
        }
        if (payload.images || payload.outputs) handle.images = payload.images ?? payload.outputs
        report?.("云端状态 · " + handle.status)
        if (["completed", "succeeded", "done"].includes(String(handle.status).toLowerCase())) break
        await sleep(1000, signal)
      }
    },
    async images(handle, signal) {
      const results = []
      const items = Array.isArray(handle.images) ? handle.images : []
      for (const [index, entry] of items.entries()) {
        const filename = (typeof entry === "object" && entry?.filename) || ("comfy-cloud-" + (index + 1) + ".png")
        let bytes
        if (typeof entry === "string" || typeof entry?.url === "string") {
          const url = typeof entry === "string" ? entry : entry.url
          const response = await fetchImpl(url, { signal })
          if (!response.ok) throw new Error("下载 Comfy Cloud 输出失败：" + filename)
          bytes = new Uint8Array(await response.arrayBuffer())
        } else if (typeof entry?.dataBase64 === "string") {
          bytes = base64ToBytes(entry.dataBase64)
        } else continue
        const savedPath = await io.saveArtifact(filename, bytes, signal)
        results.push({ kind: "image", path: savedPath })
      }
      return results
    },
  }
}

function createConfiguredProviders({
  settings,
  demo = false,
  io,
  codex,
  agents,
  comfy,
  mcpClientFactory,
  loadWorkspaceSkills,
  codexCliRunner,
  antigravityCliRunner,
  fetchImpl,
} = {}) {
  const normalized = normalizeSettings(settings)
  const resolvedCodex = codex ?? (
    !demo && normalized.providers.codex.apiKey
      ? createCodexAdapter(normalized.providers.codex, io, fetchImpl)
      : {
          async run(request, signal, hooks = {}) {
            if (!demo) throw new Error("尚未配置 Codex 服务，请在「Agent / 服务」中填入 API Key 或切换为 Codex 订阅认证")
            hooks.report?.("模拟模型推理中")
            await sleep(600, signal)
            return "模拟已接收提示词和 " + request.images.length + " 张图片"
          },
        }
  )
  const resolvedAgents = agents ?? createAgentRuntime({
    settings: normalized,
    demo,
    io,
    mcpClientFactory,
    loadWorkspaceSkills,
    codexCliRunner,
    antigravityCliRunner,
    fetchImpl,
    codexOverride: codex,
  })
  const resolvedComfy = new Map(comfy ?? [])
  if (!resolvedComfy.has("local") && normalized.comfy.localUrl) {
    resolvedComfy.set("local", createComfyLocalAdapter(normalized.comfy, io, fetchImpl))
  }
  if (!resolvedComfy.has("cloud")) {
    resolvedComfy.set("cloud", createComfyCloudAdapter(normalized.comfy, io, fetchImpl))
  }
  return { codex: resolvedCodex, agents: resolvedAgents, comfy: resolvedComfy }
}

module.exports = {
  PROVIDER_PRESETS,
  defaultSettings,
  normalizeSettings,
  mergeSettingsPatch,
  sanitizeSettingsForUI,
  sleep,
  performHttpRequest,
  createCodexAdapter,
  createComfyLocalAdapter,
  createComfyCloudAdapter,
  resolveComfyCloudUrl,
  isOfficialComfyCloudUrl,
  validateComfyCloudApiKey,
  createConfiguredProviders,
}
