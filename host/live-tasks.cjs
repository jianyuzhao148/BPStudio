"use strict"
const fs = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")
const { createHash, randomUUID } = require("node:crypto")
const { atomicWriteFile } = require("./atomic-write.cjs")
const {
  VALID_LIVE_TASK_ID,
  LIVE_TASK_HEARTBEAT_MS,
  LIVE_TASK_STALE_MS,
  MAX_LIVE_TASK_BODY_BYTES,
  sanitizeLiveTask,
  isLocalhostOrigin,
} = require("../sdk/live-tasks.cjs")

function defaultLiveTasksDir() {
  if (process.env.BP_STUDIO_LIVE_TASKS_DIR) {
    return path.resolve(process.env.BP_STUDIO_LIVE_TASKS_DIR)
  }
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || process.env.APPDATA || os.homedir()
    return path.join(base, "BPStudio", "live-tasks")
  }
  return path.join(os.homedir(), ".bpstudio", "live-tasks")
}

function taskFileBase(taskId) {
  if (typeof taskId !== "string" || !VALID_LIVE_TASK_ID.test(taskId)) {
    throw new Error("无效的任务 ID")
  }
  return createHash("sha256").update(taskId).digest("hex").slice(0, 28)
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === "EPERM"
  }
}

function createLiveTaskStore({
  dir = defaultLiveTasksDir(),
  source = "cli",
  originId = randomUUID(),
  pid = process.pid,
  staleMs = LIVE_TASK_STALE_MS,
  heartbeatMs = LIVE_TASK_HEARTBEAT_MS,
  onStopRequested = null,
} = {}) {
  const ownedTasks = new Map()
  let heartbeatTimer = null
  let lastHeartbeatWriteAt = 0
  let disposed = false

  const taskPath = (id) => path.join(dir, taskFileBase(id) + ".json")
  const stopPath = (id) => path.join(dir, taskFileBase(id) + ".stop")

  async function writeEntry(entry) {
    const target = taskPath(entry.id)
    await atomicWriteFile(target, JSON.stringify(entry), { encoding: "utf8", prefix: ".livetask-" })
  }

  async function upsert(raw, { own = true } = {}) {
    const now = Date.now()
    const entry = sanitizeLiveTask({
      ...raw,
      source: raw?.source || source,
      originId: raw?.originId || originId,
      ...(own && pid ? { pid } : (raw?.pid ? { pid: raw.pid } : {})),
      updatedAt: now,
      heartbeatAt: now,
    }, now)
    if (!entry) return null
    if (own) {
      ownedTasks.set(entry.id, entry)
      ensureHeartbeat()
    }
    await writeEntry(entry).catch(() => {})
    return entry
  }

  async function remove(id) {
    if (typeof id !== "string" || !VALID_LIVE_TASK_ID.test(id)) return false
    ownedTasks.delete(id)
    if (!ownedTasks.size && heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
    await Promise.all([
      fs.rm(taskPath(id), { force: true }).catch(() => {}),
      fs.rm(stopPath(id), { force: true }).catch(() => {}),
    ])
    return true
  }

  async function requestStop(id) {
    if (typeof id !== "string" || !VALID_LIVE_TASK_ID.test(id)) return false
    await atomicWriteFile(stopPath(id), JSON.stringify({ id, requestedAt: Date.now() }), {
      encoding: "utf8",
      prefix: ".livestop-",
    }).catch(() => {})
    return true
  }

  async function consumeStop(id) {
    const target = stopPath(id)
    try {
      await fs.access(target)
      await fs.rm(target, { force: true }).catch(() => {})
      return true
    } catch {
      return false
    }
  }

  async function list({ excludeOriginId = "", includeAll = false } = {}) {
    const now = Date.now()
    let names
    try {
      names = await fs.readdir(dir)
    } catch {
      return []
    }
    const items = []
    for (const name of names) {
      if (!name.endsWith(".json") || name.startsWith(".")) continue
      const full = path.join(dir, name)
      let parsed
      try {
        parsed = JSON.parse(await fs.readFile(full, "utf8"))
      } catch {
        continue
      }
      const entry = sanitizeLiveTask(parsed, now)
      if (!entry) {
        await fs.rm(full, { force: true }).catch(() => {})
        continue
      }
      const expiredByHeartbeat = now - entry.heartbeatAt > staleMs
      const deadProcess = entry.source !== "web" && entry.pid && !isPidAlive(entry.pid)
      if (deadProcess || expiredByHeartbeat) {
        await fs.rm(full, { force: true }).catch(() => {})
        await fs.rm(full.replace(/\.json$/, ".stop"), { force: true }).catch(() => {})
        continue
      }
      if (!includeAll && excludeOriginId && entry.originId === excludeOriginId) continue
      items.push(entry)
    }
    items.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
    return items
  }

  async function pollStopsForOrigin(targetOriginId = originId) {
    const all = await list({ includeAll: true })
    const stopped = []
    for (const entry of all) {
      if (entry.originId !== targetOriginId) continue
      if (await consumeStop(entry.id)) stopped.push(entry.id)
    }
    return stopped
  }

  async function tickOwned() {
    if (disposed || !ownedTasks.size) return
    const now = Date.now()
    const shouldWriteHeartbeat = now - lastHeartbeatWriteAt >= Math.max(500, heartbeatMs)
    for (const [id, entry] of [...ownedTasks.entries()]) {
      if (await consumeStop(id)) {
        try { await onStopRequested?.(entry) } catch {}
        continue
      }
      if (shouldWriteHeartbeat) {
        const refreshed = { ...entry, heartbeatAt: now }
        ownedTasks.set(id, refreshed)
        await writeEntry(refreshed).catch(() => {})
      }
    }
    if (shouldWriteHeartbeat) lastHeartbeatWriteAt = now
  }

  function ensureHeartbeat() {
    if (heartbeatTimer || disposed) return
    const pollInterval = Math.min(1200, Math.max(300, heartbeatMs))
    heartbeatTimer = setInterval(() => { void tickOwned() }, pollInterval)
    heartbeatTimer.unref?.()
  }

  async function dispose() {
    disposed = true
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
    const ids = [...ownedTasks.keys()]
    ownedTasks.clear()
    await Promise.all(ids.map((id) => Promise.all([
      fs.rm(taskPath(id), { force: true }).catch(() => {}),
      fs.rm(stopPath(id), { force: true }).catch(() => {}),
    ])))
  }

  return {
    dir,
    originId,
    upsert,
    remove,
    requestStop,
    consumeStop,
    list,
    pollStopsForOrigin,
    tickOwned,
    dispose,
  }
}

function readJsonBody(request, maxBytes = MAX_LIVE_TASK_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    request.on("data", (chunk) => {
      total += chunk.length
      if (total > maxBytes) {
        reject(new Error("请求体超出大小限制"))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on("end", () => {
      if (!chunks.length) { resolve({}); return }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")))
      } catch {
        reject(new Error("JSON 请求体无效"))
      }
    })
    request.on("error", reject)
  })
}

function createLiveTasksHttpHandler(store, { allowLocalhostCors = false } = {}) {
  return async function handleLiveTasksRequest(request, response) {
    const url = new URL(request.url, "http://127.0.0.1")
    if (!url.pathname.startsWith("/api/live-tasks")) return false

    const origin = request.headers.origin || ""
    const headers = {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    }
    if (origin) {
      if (!allowLocalhostCors && !isLocalhostOrigin(origin)) {
        response.writeHead(403, headers).end(JSON.stringify({ ok: false, error: "禁止跨站访问" }))
        return true
      }
      if (isLocalhostOrigin(origin)) {
        headers["Access-Control-Allow-Origin"] = origin
        headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
        headers["Access-Control-Allow-Headers"] = "Content-Type"
        headers["Vary"] = "Origin"
      } else {
        response.writeHead(403, headers).end(JSON.stringify({ ok: false, error: "仅允许本机回环来源访问" }))
        return true
      }
    }

    if (request.method === "OPTIONS") {
      response.writeHead(204, headers).end()
      return true
    }

    try {
      if (request.method === "GET" && url.pathname === "/api/live-tasks") {
        const callerOriginId = url.searchParams.get("originId") || ""
        const tasks = await store.list({ excludeOriginId: callerOriginId })
        const stopIds = callerOriginId ? await store.pollStopsForOrigin(callerOriginId) : []
        response.writeHead(200, headers).end(JSON.stringify({ ok: true, tasks, stopIds }))
        return true
      }
      if (request.method === "POST" && url.pathname === "/api/live-tasks/upsert") {
        const body = await readJsonBody(request)
        const list = Array.isArray(body?.tasks) ? body.tasks : (body?.task ? [body.task] : [body])
        let count = 0
        for (const item of list.slice(0, 32)) {
          const saved = await store.upsert(item, { own: false })
          if (saved) count++
        }
        response.writeHead(200, headers).end(JSON.stringify({ ok: true, count }))
        return true
      }
      if (request.method === "POST" && url.pathname === "/api/live-tasks/remove") {
        const body = await readJsonBody(request)
        const ids = Array.isArray(body?.ids) ? body.ids : (body?.id ? [body.id] : [])
        for (const id of ids.slice(0, 64)) {
          await store.remove(id)
        }
        response.writeHead(200, headers).end(JSON.stringify({ ok: true }))
        return true
      }
      if (request.method === "POST" && url.pathname === "/api/live-tasks/stop") {
        const body = await readJsonBody(request)
        const ok = await store.requestStop(body?.id)
        response.writeHead(ok ? 200 : 400, headers).end(JSON.stringify({ ok }))
        return true
      }
      response.writeHead(404, headers).end(JSON.stringify({ ok: false, error: "未知接口" }))
      return true
    } catch (error) {
      response.writeHead(400, headers).end(JSON.stringify({ ok: false, error: error?.message || "请求处理失败" }))
      return true
    }
  }
}

module.exports = {
  defaultLiveTasksDir,
  isPidAlive,
  createLiveTaskStore,
  createLiveTasksHttpHandler,
}
