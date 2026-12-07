"use strict"

const COMFY_CLOUD_ORIGIN = "https://cloud.comfy.org"

const IMAGE_MIMES = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
}

const ASSET_MIMES = {
  ...IMAGE_MIMES,
  glb: "model/gltf-binary",
  gltf: "model/gltf+json",
  fbx: "application/octet-stream",
  obj: "text/plain",
  stl: "model/stl",
  ply: "application/octet-stream",
  bvh: "text/plain",
  usdz: "model/vnd.usdz+zip",
  json: "application/json",
  zip: "application/zip",
}

const FILE_OUTPUT_TYPES = new Set(["3d", "mesh", "model", "file", "asset", "artifact", "other"])
const FILE_OUTPUT_EXT_RE = /\.(?:glb|gltf|fbx|obj|stl|ply|bvh|usdz|zip|bin)$/i

function asRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function cleanString(value, fallback = "") {
  return typeof value === "string" ? value.trim() : fallback
}

function basename(filepath) {
  const parts = String(filepath ?? "asset.bin").split(/[\\/]/)
  return parts[parts.length - 1] || "asset.bin"
}

function mimeForImage(filepath) {
  const name = basename(filepath).toLowerCase()
  const ext = name.includes(".") ? name.split(".").pop() : ""
  return IMAGE_MIMES[ext] ?? "image/png"
}

function mimeForAsset(filepath) {
  const name = basename(filepath).toLowerCase()
  const ext = name.includes(".") ? name.split(".").pop() : ""
  return ASSET_MIMES[ext] ?? "application/octet-stream"
}

function resolveUploadPath(upload) {
  return upload?.asset?.path ?? upload?.image?.path ?? upload?.file?.path ?? ""
}

function isDownloadableFileOutput(output) {
  if (!output || typeof output !== "object" || typeof output.url !== "string" || !output.url) return false
  const type = String(output.type ?? "").toLowerCase()
  if (type === "image") return false
  if (FILE_OUTPUT_TYPES.has(type)) return true
  return FILE_OUTPUT_EXT_RE.test(String(output.name ?? ""))
}

function parseLocalOutputRef(item) {
  if (asRecord(item) && typeof item.filename === "string" && item.filename.trim()) {
    return {
      filename: item.filename.trim(),
      subfolder: typeof item.subfolder === "string" ? item.subfolder : "",
      type: typeof item.type === "string" && item.type ? item.type : "output",
    }
  }
  if (typeof item === "string" && FILE_OUTPUT_EXT_RE.test(item.trim())) {
    const normalized = item.trim().replace(/\\/g, "/").replace(/^\/+/, "")
    const parts = normalized.split("/")
    const filename = parts.pop() || normalized
    return { filename, subfolder: parts.join("/"), type: "output" }
  }
  return null
}

function bytesToBase64(bytes) {
  const chunkSize = 0x8000
  let binary = ""
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

function base64ToBytes(encoded) {
  const raw = atob(String(encoded ?? "").replace(/^data:[^,]+,/, ""))
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
  return bytes
}

function fallbackSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error("运行已停止")); return }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error("运行已停止"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function resolveComfyCloudUrl(config) {
  return cleanString(config?.cloudUrl).replace(/\/+$/, "") || COMFY_CLOUD_ORIGIN
}

function isOfficialComfyCloudUrl(endpoint) {
  return URL.canParse(endpoint) && new URL(endpoint).origin === COMFY_CLOUD_ORIGIN
}

function validateComfyCloudApiKey(apiKey) {
  if (/[^\x21-\x7e]/.test(apiKey)) {
    throw new Error("Comfy Cloud API Key 格式有误。请在「工具 → Agent / 服务 → 扩展插件 → ComfyUI 工作流扩展」中只粘贴完整密钥")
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

function createComfyLocalAdapter(config, io, fetchImpl = globalThis.fetch) {
  const baseUrl = cleanString(config?.localUrl, "").replace(/\/+$/, "")
  const waitMs = io?.sleep ?? fallbackSleep
  return {
    async submit(job, signal) {
      if (!baseUrl) throw new Error("尚未配置本地 ComfyUI 服务地址，请在「扩展插件 → ComfyUI 工作流扩展」中配置")
      if (job.format !== "api") {
        throw new Error("本地 ComfyUI 执行需要 API Format 工作流 JSON（请在 ComfyUI 导出 API Format）")
      }
      if (typeof fetchImpl !== "function") throw new Error("当前运行环境不支持网络请求")
      const prompt = asRecord(job.workflow?.prompt)
        ? structuredClone(job.workflow.prompt)
        : structuredClone(job.workflow)
      for (const upload of job.uploads ?? []) {
        const assetPath = resolveUploadPath(upload)
        if (!assetPath) continue
        const bytes = await io.readBinary(assetPath)
        const form = new FormData()
        const name = basename(assetPath)
        form.append("image", new Blob([bytes], { type: mimeForAsset(name) }), name)
        form.append("overwrite", "true")
        const uploaded = await fetchImpl(baseUrl + "/upload/image", { method: "POST", body: form, signal })
        if (!uploaded.ok) throw new Error("上传资源到 ComfyUI 失败 (" + uploaded.status + ")")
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
        await waitMs(800, signal)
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
    async collectOutputs(handle, signal) {
      const images = await this.images(handle, signal)
      const files = []
      const seen = new Set()
      for (const nodeOutput of Object.values(handle.outputs ?? {})) {
        if (!asRecord(nodeOutput)) continue
        for (const [field, list] of Object.entries(nodeOutput)) {
          if (field === "images" || !Array.isArray(list)) continue
          for (const rawItem of list) {
            const ref = parseLocalOutputRef(rawItem)
            if (!ref) continue
            const key = ref.type + "/" + ref.subfolder + "/" + ref.filename
            if (seen.has(key)) continue
            seen.add(key)
            const params = new URLSearchParams({
              filename: ref.filename,
              subfolder: ref.subfolder,
              type: ref.type,
            })
            const response = await fetchImpl(handle.baseUrl + "/view?" + params.toString(), { signal })
            if (!response.ok) throw new Error("拉取 ComfyUI 输出文件失败：" + ref.filename)
            const bytes = new Uint8Array(await response.arrayBuffer())
            const savedPath = await io.saveArtifact(ref.filename, bytes, signal)
            files.push({ kind: "file", path: savedPath })
          }
        }
      }
      return { images, files }
    },
  }
}

function createOfficialComfyCloudAdapter(apiKey, io, fetchImpl) {
  const apiUrl = COMFY_CLOUD_ORIGIN + "/api/v2"
  const headers = { Authorization: "Bearer " + apiKey }
  const activeStatuses = ["queued", "running", "canceling"]
  const waitMs = io?.sleep ?? fallbackSleep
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
      if (!apiKey) throw new Error("请在「扩展插件 → ComfyUI 工作流扩展」中填写 Comfy Cloud API Key")
      validateComfyCloudApiKey(apiKey)
      if (job.format !== "api") throw new Error("Comfy Cloud 执行需要 API Format 工作流 JSON")
      if (typeof fetchImpl !== "function") throw new Error("当前运行环境不支持网络请求")
      const workflow = structuredClone(asRecord(job.workflow?.prompt) ? job.workflow.prompt : job.workflow)
      for (const upload of job.uploads ?? []) {
        const assetPath = resolveUploadPath(upload)
        if (!assetPath) continue
        const filename = basename(assetPath)
        const mime = upload.kind === "file" ? mimeForAsset(filename) : mimeForImage(filename)
        const bytes = await io.readBinary(assetPath)
        const form = new FormData()
        form.append("content_type", mime)
        form.append("file_path", filename)
        form.append("file", new Blob([bytes], { type: mime }), filename)
        const asset = await readJson(apiUrl + "/assets", "上传参考资源到 Comfy Cloud", {
          method: "POST", body: form, signal,
        })
        if (!asset.id || !asset.hash) throw new Error("Comfy Cloud 未返回完整的资源信息")
        workflow[upload.nodeId].inputs[upload.input] = {
          __type: "core/ASSET",
          info: { id: asset.id, hash: asset.hash, file_path: filename },
        }
      }
      const result = await readJson(apiUrl + "/jobs", "提交到 Comfy Cloud", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({
          workflow,
          extra_data: { api_key_comfy_org: apiKey },
        }),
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
        handle.result = await readJson(handle.statusUrl, "查询 Comfy Cloud 任务状态", { signal })
        if (activeStatuses.includes(handle.result.status)) await waitMs(1000, signal)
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
    async collectOutputs(handle, signal) {
      const images = await this.images(handle, signal)
      const files = []
      const fileOutputs = (handle.result.outputs ?? []).filter(isDownloadableFileOutput)
      for (const output of fileOutputs) {
        const filename = basename(output.name)
        const response = await fetchImpl(cloudLink(output.url), { headers, signal })
        if (!response.ok) throw new Error("下载 Comfy Cloud 文件产物失败 (HTTP " + response.status + ")：" + filename)
        const bytes = new Uint8Array(await response.arrayBuffer())
        const savedPath = await io.saveArtifact(filename, bytes, signal)
        files.push({ kind: "file", path: savedPath })
      }
      return { images, files }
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
  const apiKey = cleanString(config?.cloudApiKey, "")
  if (isOfficialComfyCloudUrl(endpoint)) return createOfficialComfyCloudAdapter(apiKey, io, fetchImpl)
  const waitMs = io?.sleep ?? fallbackSleep
  const endpointOrigin = URL.canParse(endpoint) ? new URL(endpoint).origin : ""
  const checkedStatusUrl = (rawLink) => {
    if (!rawLink) return ""
    const parsed = URL.canParse(rawLink, endpoint) ? new URL(rawLink, endpoint) : null
    if (!parsed || (endpointOrigin && parsed.origin !== endpointOrigin)) {
      throw new Error("Comfy Cloud 返回了跨域状态查询地址，已拦截以保护 API Key")
    }
    return parsed.href
  }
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
        const assetPath = resolveUploadPath(upload)
        if (!assetPath) continue
        const bytes = await io.readBinary(assetPath)
        uploads.push({
          nodeId: upload.nodeId,
          input: upload.input,
          kind: upload.kind ?? "image",
          filename: basename(assetPath),
          mime: upload.kind === "file" ? mimeForAsset(assetPath) : mimeForImage(assetPath),
          dataBase64: bytesToBase64(bytes),
        })
      }
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: headers(),
        redirect: "error",
        body: JSON.stringify({ workflow: job.workflow, values: job.values, bindings: job.bindings, uploads }),
        signal,
      })
      if (!response.ok) {
        const detail = await response.text().catch(() => "")
        throw new Error("提交到 Comfy Cloud 失败 (" + response.status + ")：" + (detail.slice(0, 180) || response.statusText))
      }
      const payload = await response.json()
      const rawStatusUrl = payload.status_url ?? (payload.id ? endpoint + "/" + encodeURIComponent(payload.id) : "")
      return {
        id: payload.id ?? payload.job_id ?? payload.run_id ?? "",
        statusUrl: rawStatusUrl ? checkedStatusUrl(rawStatusUrl) : "",
        status: payload.status ?? (payload.images || payload.files || payload.outputs ? "completed" : "pending"),
        images: payload.images ?? payload.outputs ?? null,
        files: payload.files ?? payload.models ?? null,
      }
    },
    async wait(handle, { signal, report }) {
      while (!["completed", "succeeded", "done"].includes(String(handle.status).toLowerCase())) {
        signal?.throwIfAborted()
        if (!handle.statusUrl) throw new Error("Comfy Cloud 未返回任务状态查询地址")
        const response = await fetchImpl(checkedStatusUrl(handle.statusUrl), { headers: headers(), redirect: "error", signal })
        if (!response.ok) throw new Error("查询 Comfy Cloud 状态失败 (" + response.status + ")")
        const payload = await response.json()
        handle.status = payload.status ?? handle.status
        if (["failed", "error", "canceled"].includes(String(handle.status).toLowerCase())) {
          throw new Error("Comfy Cloud 任务失败：" + (payload.error ?? payload.message ?? handle.status))
        }
        if (payload.images || payload.outputs) handle.images = payload.images ?? payload.outputs
        if (payload.files || payload.models) handle.files = payload.files ?? payload.models
        report?.("云端状态 · " + handle.status)
        if (["completed", "succeeded", "done"].includes(String(handle.status).toLowerCase())) break
        await waitMs(1000, signal)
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
    async collectOutputs(handle, signal) {
      const rawItems = Array.isArray(handle.images) ? handle.images : []
      const explicitFiles = Array.isArray(handle.files) ? handle.files : []
      const imageEntries = []
      const fileEntries = [...explicitFiles]
      for (const entry of rawItems) {
        const name = typeof entry === "object" ? (entry?.filename ?? entry?.name ?? "") : String(entry ?? "")
        const type = typeof entry === "object" ? String(entry?.type ?? "").toLowerCase() : ""
        if (FILE_OUTPUT_TYPES.has(type) || FILE_OUTPUT_EXT_RE.test(name)) fileEntries.push(entry)
        else imageEntries.push(entry)
      }
      const images = await this.images({ ...handle, images: imageEntries }, signal)
      const files = []
      for (const [index, entry] of fileEntries.entries()) {
        const filename = (typeof entry === "object" && (entry?.filename || entry?.name)) || ("comfy-cloud-asset-" + (index + 1) + ".glb")
        let bytes
        if (typeof entry === "string" || typeof entry?.url === "string") {
          const url = typeof entry === "string" ? entry : entry.url
          const response = await fetchImpl(url, { signal })
          if (!response.ok) throw new Error("下载 Comfy Cloud 文件产物失败：" + filename)
          bytes = new Uint8Array(await response.arrayBuffer())
        } else if (typeof entry?.dataBase64 === "string") {
          bytes = base64ToBytes(entry.dataBase64)
        } else continue
        const savedPath = await io.saveArtifact(filename, bytes, signal)
        files.push({ kind: "file", path: savedPath })
      }
      return { images, files }
    },
  }
}

async function probeComfyLocal(config, { fetch: fetchImpl = globalThis.fetch, signal } = {}) {
  const started = performance.now()
  const url = cleanString(config?.localUrl).replace(/\/+$/, "")
  if (!url) throw new Error("尚未填写本地 ComfyUI 地址")
  const res = await fetchImpl(url + "/system_stats", { signal })
  if (!res.ok) throw new Error("HTTP " + res.status)
  const stats = await res.json().catch(() => ({}))
  const latencyMs = Math.round(performance.now() - started)
  const gpu = stats?.devices?.[0]?.name || ""
  return {
    ok: true,
    latencyMs,
    message: "本地 ComfyUI 在线 (" + latencyMs + " ms)" + (gpu ? " · " + gpu : ""),
  }
}

async function probeComfyCloud(config, { fetch: fetchImpl = globalThis.fetch, signal } = {}) {
  const started = performance.now()
  const url = resolveComfyCloudUrl(config)
  const apiKey = cleanString(config?.cloudApiKey)
  validateComfyCloudApiKey(apiKey)
  if (isOfficialComfyCloudUrl(url)) {
    if (!apiKey) throw new Error("请填写 Comfy Cloud API Key")
    const authHeaders = { Authorization: "Bearer " + apiKey }
    let response = await fetchImpl(new URL("/api/v2/jobs?limit=1", url).href, {
      headers: authHeaders,
      redirect: "error",
      signal,
    })
    if (response.status === 501) {
      // 官方 Comfy Cloud 暂未实现 GET /api/v2/jobs 列表接口（返回 501），改用单资源鉴权探测（有效密钥返回 404，无效密钥返回 401/403）
      response = await fetchImpl(new URL("/api/v2/jobs/00000000-0000-0000-0000-000000000000", url).href, {
        headers: authHeaders,
        redirect: "error",
        signal,
      })
      if (response.status === 404 || response.ok) {
        const latencyMs = Math.round(performance.now() - started)
        return { ok: true, latencyMs, message: "Comfy Cloud API 认证成功 (" + latencyMs + " ms)" }
      }
      if (response.status === 501 || response.status === 400) {
        const hashRes = await fetchImpl(
          new URL("/api/v2/assets/by-hash/blake3:0000000000000000000000000000000000000000000000000000000000000000", url).href,
          { method: "HEAD", headers: authHeaders, redirect: "error", signal },
        )
        if (hashRes.status === 404 || hashRes.ok) {
          const latencyMs = Math.round(performance.now() - started)
          return { ok: true, latencyMs, message: "Comfy Cloud API 认证成功 (" + latencyMs + " ms)" }
        }
        response = hashRes
      }
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error("Comfy Cloud API 认证失败 (HTTP " + response.status + ")，请检查 API Key 是否有效")
    }
    if (!response.ok) throw new Error("Comfy Cloud API 返回 HTTP " + response.status)
    const latencyMs = Math.round(performance.now() - started)
    return { ok: true, latencyMs, message: "Comfy Cloud API 认证成功 (" + latencyMs + " ms)" }
  }
  const res = await fetchImpl(url, {
    method: "HEAD",
    headers: apiKey ? { Authorization: "Bearer " + apiKey } : {},
    signal,
  }).catch(() => fetchImpl(url, { method: "OPTIONS", signal }))
  const latencyMs = Math.round(performance.now() - started)
  return {
    ok: res.status < 500,
    latencyMs,
    message: res.status < 500
      ? "Comfy Cloud 端点可达 (HTTP " + res.status + ", " + latencyMs + " ms)"
      : "端点返回 HTTP " + res.status,
  }
}

module.exports = {
  COMFY_CLOUD_ORIGIN,
  resolveComfyCloudUrl,
  isOfficialComfyCloudUrl,
  validateComfyCloudApiKey,
  createComfyLocalAdapter,
  createComfyCloudAdapter,
  probeComfyLocal,
  probeComfyCloud,
}
