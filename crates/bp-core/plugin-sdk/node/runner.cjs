"use strict"
// BP Studio Node.js plugin runner: loads a `definePlugin`-style module and bridges it to the Rust
// host over bidirectional NDJSON JSON-RPC 2.0 (stdin/stdout). Usage: node runner.cjs <plugin entry>
const fs = require("node:fs")
const path = require("node:path")
const readline = require("node:readline")
const { createPluginSdk } = require("./sdk.cjs")

const rawWrite = process.stdout.write.bind(process.stdout)
// Keep stdout reserved for protocol frames; route stray console output to stderr.
for (const key of ["log", "info", "warn", "debug", "error"]) {
  console[key] = (...args) => process.stderr.write(args.map((a) => (typeof a === "string" ? a : safeJson(a))).join(" ") + "\n")
}
process.stdout.write = (chunk, ...rest) => process.stderr.write(chunk, ...rest)

function safeJson(v) {
  try { return JSON.stringify(v) } catch { return String(v) }
}
function send(msg) { rawWrite(JSON.stringify(msg) + "\n") }
function notify(method, params) { send({ jsonrpc: "2.0", method, params }) }

// ---------------------------------------------------------------- binary <-> JSON
function toU8(v) {
  if (v instanceof Uint8Array) return v
  if (v instanceof ArrayBuffer) return new Uint8Array(v)
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
  return new Uint8Array(Buffer.from(String(v ?? ""), "utf8"))
}
function encodeBytes(v) {
  if (v instanceof Uint8Array || v instanceof ArrayBuffer || (ArrayBuffer.isView(v) && !(v instanceof DataView))) {
    const u8 = toU8(v)
    return { __bpBytes: Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString("base64") }
  }
  if (Array.isArray(v)) return v.map(encodeBytes)
  if (v && typeof v === "object" && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)) {
    const out = {}
    for (const [k, val] of Object.entries(v)) out[k] = encodeBytes(val)
    return out
  }
  return v
}
function decodeBytes(v) {
  if (Array.isArray(v)) return v.map(decodeBytes)
  if (v && typeof v === "object") {
    const keys = Object.keys(v)
    if (keys.length === 1 && typeof v.__bpBytes === "string") return new Uint8Array(Buffer.from(v.__bpBytes, "base64"))
    const out = {}
    for (const k of keys) out[k] = decodeBytes(v[k])
    return out
  }
  return v
}

// ---------------------------------------------------------------- host calls
let nextHostId = 1
const pendingHost = new Map()
function hostCall(method, params) {
  return new Promise((resolve, reject) => {
    const id = "h" + nextHostId++
    pendingHost.set(id, { resolve, reject })
    send({ jsonrpc: "2.0", id, method, params: encodeBytes(params) })
  })
}

// ---------------------------------------------------------------- load plugin
const entry = process.argv[2] ? path.resolve(process.argv[2]) : ""
if (!entry) {
  process.stderr.write("用法：node runner.cjs <插件入口文件>\n")
  process.exit(2)
}
const pluginDir = path.dirname(entry)
let diskManifest = {}
try { diskManifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "manifest.json"), "utf8").replace(/^\uFEFF/, "")) } catch {}

const sdk = createPluginSdk()
const mod = require(entry)
const exported = typeof mod === "function" ? mod(sdk) : (typeof mod?.setup === "function" ? mod.setup(sdk) : mod)
const definitions = (Array.isArray(exported) ? exported : exported?.plugin ? [exported.plugin] : [exported]).filter(Boolean)
if (!definitions.length) throw new Error("插件入口没有导出有效的插件定义")

const nodeById = new Map()
const types = []
const settings = []
const probes = new Map()
const triggerDrivers = new Map()
let group = ""
for (const def of definitions) {
  if (!group && typeof def.group === "string") group = def.group
  for (const n of def.nodes ?? []) if (n?.id) nodeById.set(n.id, n)
  for (const t of def.types ?? []) types.push(t)
  for (const s of def.settings ?? []) settings.push(s)
  for (const p of def.probes ?? []) if (p?.id) probes.set(p.id, p)
  for (const [kind, setup] of Object.entries(def.triggers ?? {})) if (typeof setup === "function") triggerDrivers.set(kind, setup)
}

function serializeNode(n) {
  const out = JSON.parse(JSON.stringify(n))
  if (n.fileImport && typeof n.fileImport.matchJson === "function") out.fileImport = { ...(out.fileImport ?? {}), matchJson: true }
  if (typeof n.inspect === "function") out.inspectable = true
  delete out.run
  return out
}

function manifestPayload() {
  return {
    id: diskManifest.id || path.basename(pluginDir),
    name: diskManifest.name || diskManifest.id || path.basename(pluginDir),
    version: diskManifest.version || "0.0.0",
    namespace: diskManifest.namespace || diskManifest.id,
    description: diskManifest.description || "",
    permissions: diskManifest.permissions || [],
    group: group || diskManifest.name || "",
    nodes: [...nodeById.values()].map(serializeNode),
    types: JSON.parse(JSON.stringify(types)),
    settings: JSON.parse(JSON.stringify(settings)),
    probes: [...probes.values()].map((p) => ({ id: p.id, label: p.label || p.id })),
    triggers: [...triggerDrivers.keys()],
  }
}

// ---------------------------------------------------------------- services (old ctx.services API)
const SERVICE_PERMISSIONS = {
  readText: "fs", writeText: "fs", readBinary: "fs", writeBinary: "fs", listDir: "fs", saveArtifact: "fs",
  exec: "exec", http: "network", runWorker: "ui",
}

function pathOf(input) {
  if (input && typeof input === "object" && typeof input.path === "string") return input.path
  return String(input ?? "")
}

function buildServices(execId, perms, demo) {
  const call = (method, params, signal) => {
    signal?.throwIfAborted?.()
    return hostCall(method, { execId, ...params }).then(decodeBytes)
  }
  const all = {
    readText: (input, signal) => call("host.readText", { path: pathOf(input) }, signal),
    readBinary: (input, signal) => call("host.readBinary", { path: pathOf(input) }, signal),
    writeText: (input, text, signal) => call("host.writeText", { path: pathOf(input), text: String(text ?? "") }, signal),
    writeBinary: (input, bytes, signal) => call("host.writeBinary", { path: pathOf(input), bytes: toU8(bytes) }, signal),
    listDir: (a, b, c) => {
      const opts = typeof a === "string" ? { dir: a, extensions: typeof b === "string" || Array.isArray(b) ? b : undefined } : (a ?? {})
      const signal = typeof a === "string" ? c : b
      return call("host.listDir", { dir: opts.dir, extensions: opts.extensions, recursive: opts.recursive === true }, signal)
    },
    saveArtifact: (filename, bytes, signal) => call("host.saveArtifact", { filename: String(filename ?? "artifact.bin"), bytes: toU8(bytes) }, signal),
    exec: (req = {}, signal) => call("host.exec", {
      command: req.command, args: req.args, cwd: req.cwd, timeoutMs: req.timeoutMs,
    }, signal),
    http: (req = {}, signal) => call("host.http", {
      method: req.method, url: req.url, headers: req.headers, body: req.body, timeoutMs: req.timeoutMs,
    }, signal),
    runWorker: (request, files = [], signal) => call("host.runWorker", { request, files }, signal),
  }
  const services = {
    demo: demo === true,
    durableArtifacts: true,
    now: () => Date.now(),
    sleep: (ms, signal) => new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(signal.reason ?? new Error("运行已停止")); return }
      const t = setTimeout(resolve, Math.max(0, Number(ms) || 0))
      signal?.addEventListener?.("abort", () => { clearTimeout(t); reject(signal.reason ?? new Error("运行已停止")) }, { once: true })
    }),
  }
  for (const [name, fn] of Object.entries(all)) {
    if (perms.has(SERVICE_PERMISSIONS[name])) services[name] = fn
  }
  return Object.freeze(services)
}

// ---------------------------------------------------------------- execute
const executions = new Map()

async function execute(p) {
  const spec = nodeById.get(p.typeId)
  if (!spec || typeof spec.run !== "function") throw new Error("插件未实现节点：" + p.typeId)
  const controller = new AbortController()
  executions.set(p.execId, controller)
  const execId = p.execId
  const perms = new Set(Array.isArray(p.permissions) ? p.permissions : [])
  const inputs = p.inputs ?? {}
  const steps = new Set((spec.steps ?? []).map((s) => s.id))
  const ctx = {
    node: { id: p.nodeId, typeId: p.typeId, config: p.config ?? {}, custom: p.custom ?? [], ...(p.nodeName ? { name: p.nodeName } : {}) },
    document: { name: p.document?.name ?? "", demo: p.demo === true },
    runId: p.runId,
    activationId: p.activationId,
    signal: controller.signal,
    services: buildServices(execId, perms, p.demo),
    pluginConfig: Object.freeze({ ...(p.pluginConfig ?? {}) }),
    trigger: p.trigger ?? undefined,
    canPause: false,
    async input(id, fallback) {
      controller.signal.throwIfAborted()
      const v = inputs[id]
      return v === undefined ? fallback : structuredClone(v)
    },
    log(message, level = "info") { notify("log", { execId, message: String(message), level }) },
    trace(entryValue) { notify("trace", { execId, entry: entryValue ?? {} }) },
    async step(id, work, describe) {
      controller.signal.throwIfAborted()
      if (steps.size && !steps.has(id)) throw new Error("执行步骤无效：" + id)
      notify("step", { execId, stepId: id, phase: "running" })
      const report = (detail) => notify("step", { execId, stepId: id, phase: "detail", detail: String(detail) })
      const result = await work(report)
      controller.signal.throwIfAborted()
      const detail = describe ? String(describe(result)) : undefined
      notify("step", { execId, stepId: id, phase: "completed", ...(detail !== undefined ? { detail } : {}) })
      return result
    },
    hasOutputEdge() { return true },
    isOutputConnected() { return true },
    async pause() { throw new Error("外部插件节点暂不支持中断等待") },
  }
  try {
    const result = await spec.run(ctx)
    controller.signal.throwIfAborted()
    const outputs = result?.outputs ?? {}
    return encodeBytes({
      outputs,
      ...(result?.next !== undefined ? { next: result.next } : {}),
      ...(result?.preview !== undefined ? { preview: result.preview } : {}),
    })
  } finally {
    executions.delete(execId)
  }
}

// ---------------------------------------------------------------- triggers
const watches = new Map()
const reviews = new Map()

async function triggerStart(p) {
  const driver = triggerDrivers.get(p.kind)
  if (!driver) throw new Error("插件未实现触发器驱动：" + p.kind)
  const controller = new AbortController()
  const watch = { controller, timers: new Set(), cleanups: new Set() }
  watches.set(p.watchId, watch)
  const item = { nodeId: p.nodeId, typeId: p.typeId, kind: p.kind, label: p.label, config: p.config ?? {} }
  try {
    const handle = await driver(item, {
      pluginConfig: Object.freeze({ ...(p.pluginConfig ?? {}) }),
      workspace: p.workspace ?? null,
      signal: controller.signal,
      fetch: globalThis.fetch,
      nowFn: () => Date.now(),
      stateKey: (suffix) => p.watchId + ":" + suffix,
      fire: (payload = {}) => notify("trigger.fire", { watchId: p.watchId, payload }),
      updateStatus: (patch) => notify("trigger.status", { watchId: p.watchId, patch: patch ?? {} }),
      log: (message, level = "info") => notify("trigger.log", { watchId: p.watchId, message: String(message), level }),
      addTimer: (timer) => {
        if (controller.signal.aborted) { clearInterval(timer); clearTimeout(timer); return timer }
        watch.timers.add(timer)
        return timer
      },
      onReview: (fn) => { watch.review = fn },
      onStop: (fn) => {
        if (typeof fn !== "function") return
        if (controller.signal.aborted) { try { fn() } catch {} return }
        watch.cleanups.add(fn)
      },
    })
    const cleanup = typeof handle === "function" ? handle : (handle && typeof handle.stop === "function" ? () => handle.stop() : null)
    if (cleanup) {
      if (controller.signal.aborted) { try { cleanup() } catch {} }
      else watch.cleanups.add(cleanup)
    }
  } catch (error) {
    triggerStop({ watchId: p.watchId })
    throw error
  }
  return true
}

function triggerStop(p) {
  const watch = watches.get(p.watchId)
  if (!watch) return
  watches.delete(p.watchId)
  for (const t of watch.timers) { clearInterval(t); clearTimeout(t) }
  for (const fn of watch.cleanups) { try { fn() } catch {} }
  watch.controller.abort(new Error("已停止监听"))
}

// ---------------------------------------------------------------- dispatch
async function handleRequest(method, p) {
  switch (method) {
    case "plugin.manifest": return manifestPayload()
    case "plugin.execute": return execute(p)
    case "plugin.inspect": {
      const spec = nodeById.get(p.typeId)
      if (typeof spec?.inspect !== "function") return null
      return (await spec.inspect(p.config ?? {}, p.context ?? {})) ?? null
    }
    case "plugin.probe": {
      const probe = probes.get(p.probeId)
      if (!probe) throw new Error("未找到连通性探测：" + p.probeId)
      const started = Date.now()
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(new Error("探测超时")), 20000)
      try {
        const res = await probe.run(Object.freeze({ ...(p.settings ?? {}) }), { fetch: globalThis.fetch, signal: controller.signal })
        return { ok: res?.ok !== false, latencyMs: Date.now() - started, ...(res ?? {}) }
      } catch (error) {
        return { ok: false, latencyMs: Date.now() - started, message: error?.message || String(error) }
      } finally {
        clearTimeout(timer)
      }
    }
    case "plugin.matchFile": {
      const spec = nodeById.get(p.typeId)
      const matcher = spec?.fileImport?.matchJson
      if (typeof matcher !== "function") return null
      const res = await matcher(p.json, String(p.filename ?? ""))
      return res ? { typeId: p.typeId, ...res } : null
    }
    case "plugin.triggerStart": return triggerStart(p)
    case "plugin.triggerReview": {
      const watch = watches.get(p.watchId)
      if (!watch?.review) throw new Error("此监听未注册核查处理器")
      const id = p.request.pauseId
      const controller = new AbortController()
      reviews.set(id, controller)
      try {
        const signal = AbortSignal.any([watch.controller.signal, controller.signal])
        const reply = await watch.review(p.payload, p.request, signal)
        return { ...reply, pauseId: id }
      } finally {
        reviews.delete(id)
      }
    }
    case "plugin.shutdown":
      for (const watchId of Array.from(watches.keys())) triggerStop({ watchId })
      setTimeout(() => process.exit(0), 20)
      return true
    default:
      throw new Error("插件运行器不支持的方法：" + method)
  }
}

function handleNotification(method, p) {
  if (method === "plugin.cancel") executions.get(p.execId)?.abort(new Error("运行已停止"))
  else if (method === "plugin.reviewClose") reviews.get(p.pauseId)?.abort()
  else if (method === "plugin.triggerStop") triggerStop(p)
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on("line", (line) => {
  const text = line.trim()
  if (!text) return
  let msg
  try { msg = JSON.parse(text) } catch { return }
  if (msg.method && msg.id !== undefined && msg.id !== null) {
    Promise.resolve()
      .then(() => handleRequest(msg.method, msg.params ?? {}))
      .then(
        (result) => send({ jsonrpc: "2.0", id: msg.id, result: result === undefined ? null : result }),
        (error) => send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: error?.message || String(error) } }),
      )
  } else if (msg.method) {
    handleNotification(msg.method, msg.params ?? {})
  } else if (msg.id !== undefined && pendingHost.has(msg.id)) {
    const waiter = pendingHost.get(msg.id)
    pendingHost.delete(msg.id)
    if (msg.error) waiter.reject(new Error(msg.error.message || "宿主服务调用失败"))
    else waiter.resolve(msg.result)
  }
})
rl.on("close", () => {
  for (const watchId of Array.from(watches.keys())) triggerStop({ watchId })
  process.exit(0)
})
process.on("unhandledRejection", (error) => process.stderr.write("[plugin] 未处理的异步错误：" + (error?.stack || error) + "\n"))
process.on("uncaughtException", (error) => process.stderr.write("[plugin] 未捕获异常：" + (error?.stack || error) + "\n"))
