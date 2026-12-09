"use strict"
const path = require("node:path")
const { Worker } = require("node:worker_threads")
const { randomUUID } = require("node:crypto")
const { createRegistry } = require("../host/bootstrap.cjs")
const { discoverExternalPlugins } = require("../host/plugin-loader.cjs")
const { compileDocument: compileDocumentLocal } = require("../core/document.cjs")
const { diagnoseDocument } = require("../core/diagnostics.cjs")
const { filterChildEnv } = require("../sdk/exec-safety.cjs")

function createPluginHost({ getPluginDirs = () => [], getPluginConfig = () => ({}) } = {}) {
  let registry = createRegistry()
  let worker = null
  let workerThreadId = null
  let externalEntries = []
  let hasLoadedExternal = false
  let lastTrustPolicy = null
  let lastPluginDirs = []
  let respawnPromise = null
  const pending = new Map()
  const triggerSubs = new Map()
  let reloadQueue = Promise.resolve()

  function failPending(error) {
    for (const entry of pending.values()) entry.reject(error)
    pending.clear()
  }

  async function terminateWorker() {
    const active = worker
    worker = null
    workerThreadId = null
    respawnPromise = null
    triggerSubs.clear()
    failPending(new Error("插件隔离 Worker 已重启"))
    if (active) {
      try { await active.terminate() } catch {}
    }
  }

  function hasEligibleExternal(discovered, trustPolicy) {
    const allowExternal = trustPolicy ? Boolean(trustPolicy.allowExternal) : false
    const trustedIds = new Set(Array.isArray(trustPolicy?.trustedIds) ? trustPolicy.trustedIds : [])
    const disabledIds = new Set(Array.isArray(trustPolicy?.disabledIds) ? trustPolicy.disabledIds : [])
    return discovered.some((item) =>
      item.compatibleTarget
      && !disabledIds.has(item.id)
      && (allowExternal || trustedIds.has(item.id))
    )
  }

  function buildRestrictedEntries(discovered, trustPolicy) {
    const disabledIds = new Set(Array.isArray(trustPolicy?.disabledIds) ? trustPolicy.disabledIds : [])
    return discovered.map(({ entryFile: _entryFile, ...item }) => {
      if (!item.compatibleTarget) {
        return { ...item, status: "incompatible-target", error: "当前运行端（desktop）不在插件 targets 范围内" }
      }
      if (disabledIds.has(item.id)) {
        return { ...item, status: "disabled", error: "" }
      }
      return { ...item, status: "untrusted", error: "" }
    })
  }

  function spawnPluginWorker(dirs, trustPolicy) {
    return new Promise((resolve, reject) => {
      const { env } = filterChildEnv(process.env)
      const child = new Worker(path.join(__dirname, "plugin-worker.cjs"), {
        workerData: { pluginDirs: dirs, trustPolicy },
        env,
      })
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        child.terminate().catch(() => {})
        reject(new Error("外部插件隔离加载超时 (15000 ms)"))
      }, 15000)
      timer.unref?.()

      child.on("message", (msg) => {
        if (!settled && msg?.type === "ready") {
          settled = true
          clearTimeout(timer)
          resolve({ child, payload: msg })
          return
        }
        if (msg?.type === "trigger-event" && msg.subId) {
          const sub = triggerSubs.get(msg.subId)
          if (!sub) return
          if (msg.event === "fire") void sub.fire?.(msg.payload)
          else if (msg.event === "status") sub.updateStatus?.(msg.patch)
          else if (msg.event === "log") sub.log?.(msg.message, msg.level)
          return
        }
        if (msg?.reqId && pending.has(msg.reqId)) {
          const entry = pending.get(msg.reqId)
          pending.delete(msg.reqId)
          if (msg.ok) entry.resolve(msg.result)
          else entry.reject(new Error(msg.error || "插件隔离 Worker 调用失败"))
        }
      })
      child.on("error", (err) => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          reject(err)
          return
        }
        if (worker === child) {
          worker = null
          workerThreadId = null
          triggerSubs.clear()
          failPending(err)
        }
      })
      child.on("exit", (code) => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          reject(new Error("插件隔离 Worker 提前退出 (code " + code + ")"))
          return
        }
        if (worker === child) {
          worker = null
          workerThreadId = null
          triggerSubs.clear()
          failPending(new Error("插件隔离 Worker 已退出"))
        }
      })
    })
  }

  async function ensureWorker() {
    if (worker) return worker
    if (!hasLoadedExternal || !lastTrustPolicy) return null
    if (!respawnPromise) {
      respawnPromise = spawnPluginWorker(lastPluginDirs, lastTrustPolicy)
        .then(({ child, payload }) => {
          worker = child
          workerThreadId = payload.threadId
          return child
        })
        .finally(() => { respawnPromise = null })
    }
    return respawnPromise
  }

  async function callWorker(op, params, timeoutMs = 8000) {
    const active = await ensureWorker()
    if (!active) throw new Error("插件隔离 Worker 未运行")
    const reqId = randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(reqId)) reject(new Error("插件 Worker 请求超时：" + op))
      }, timeoutMs)
      timer.unref?.()
      pending.set(reqId, {
        resolve(value) { clearTimeout(timer); resolve(value) },
        reject(err) { clearTimeout(timer); reject(err) },
      })
      active.postMessage({ reqId, op, ...params })
    })
  }

  function hydrateMetadataPlugin(desc) {
    const triggers = {}
    for (const kind of desc.triggerKinds ?? []) {
      triggers[kind] = async (item, ctx) => {
        const subId = randomUUID()
        triggerSubs.set(subId, {
          fire: (payload) => ctx.fire?.(payload),
          updateStatus: (patch) => ctx.updateStatus?.(patch),
          log: (message, level) => ctx.log?.(message, level),
        })
        const cleanup = () => {
          if (!triggerSubs.delete(subId)) return
          if (worker) void callWorker("stopTrigger", { subId }).catch(() => {})
        }
        if (ctx.signal?.aborted) { cleanup(); return }
        ctx.signal?.addEventListener("abort", cleanup, { once: true })
        try {
          await callWorker("startTrigger", {
            subId,
            kind,
            item: { nodeId: item.nodeId, typeId: item.typeId, kind: item.kind, label: item.label, config: item.config },
            pluginConfig: getPluginConfig(desc.meta.id),
            workspace: ctx.workspace,
            allowedDirs: ctx.allowedDirs ?? [],
            allowedEnvVars: ctx.allowedEnvVars ?? [],
          })
        } catch (error) {
          cleanup()
          throw error
        }
      }
    }
    return {
      group: desc.group,
      meta: desc.meta,
      settings: desc.settings ?? [],
      probes: desc.probes ?? [],
      ...(Object.keys(triggers).length ? { triggers } : {}),
      types: (desc.types ?? []).map((type) => ({
        ...type,
        accepts: (value) => value !== undefined,
      })),
      nodes: (desc.nodes ?? []).map((node) => {
        const hydrated = {
          ...node,
          async run() {
            throw new Error("外部插件节点仅允许在隔离执行 Worker 中运行")
          },
        }
        if (node.fileImport?.hasMatchJson) {
          hydrated.fileImport = {
            ...node.fileImport,
            matchJson: (payload, name) => callWorker("matchJson", { typeId: node.id, payload, name }),
          }
        }
        return hydrated
      }),
    }
  }

  function reload(trustPolicy = { allowExternal: false, trustedIds: [], disabledIds: [] }) {
    const task = reloadQueue.then(async () => {
      await terminateWorker()
      const dirs = getPluginDirs()
      lastPluginDirs = [...dirs]
      lastTrustPolicy = structuredClone(trustPolicy)
      const discovery = discoverExternalPlugins(dirs, { target: "desktop" })
      if (!hasEligibleExternal(discovery.discovered, trustPolicy)) {
        externalEntries = buildRestrictedEntries(discovery.discovered, trustPolicy)
        hasLoadedExternal = false
        registry = createRegistry([], { isolateExternal: true, pluginErrors: discovery.errors })
        return { registry, threadId: null }
      }
      try {
        const { child, payload } = await spawnPluginWorker(dirs, trustPolicy)
        worker = child
        workerThreadId = payload.threadId
        externalEntries = payload.statusEntries ?? []
        const descriptors = payload.externalDescriptors ?? []
        const hydrated = descriptors.map(hydrateMetadataPlugin)
        hasLoadedExternal = hydrated.length > 0
        registry = createRegistry(hydrated, { isolateExternal: true, pluginErrors: payload.errors ?? [] })
        return { registry, threadId: workerThreadId }
      } catch (error) {
        externalEntries = buildRestrictedEntries(discovery.discovered, trustPolicy)
        hasLoadedExternal = false
        registry = createRegistry([], {
          isolateExternal: true,
          pluginErrors: [...discovery.errors, { pluginId: "plugin-worker", name: "外部插件隔离宿主", message: error.message }],
        })
        return { registry, threadId: null }
      }
    })
    reloadQueue = task.then(() => undefined, () => undefined)
    return task
  }

  async function diagnose(graph) {
    if (hasLoadedExternal) {
      return callWorker("diagnose", { graph })
    }
    return diagnoseDocument(graph, registry)
  }

  async function compileDocument(graph, options) {
    return compileDocumentLocal(graph, registry, options)
  }

  async function inspectNode(typeId, config, context) {
    const spec = registry.nodes.get(typeId)
    if (spec?.pluginSource === "external" && spec.hasCustomInspect && hasLoadedExternal) {
      return callWorker("inspectNode", { typeId, config, context })
    }
    return registry.inspectNode(typeId, config, context)
  }

  async function probePlugin(pluginId, probeId, config = {}) {
    const meta = registry.plugins.get(pluginId)
    if (meta?.source === "external" && hasLoadedExternal) {
      return callWorker("probePlugin", { pluginId, probeId, config }, 15000)
    }
    return registry.probePlugin(pluginId, probeId, config)
  }

  function buildStatus(policy = { allowExternal: false, trustedIds: [], disabledIds: [] }) {
    const catalog = registry.catalog()
    const catalogPlugins = new Map((catalog.plugins ?? []).map((p) => [p.id, p]))
    return {
      platform: "desktop",
      sdkVersion: catalog.sdkVersion,
      pluginDirs: [...getPluginDirs()],
      policy,
      builtin: catalog.plugins.filter((p) => p.source === "builtin"),
      external: externalEntries.map((entry) => ({
        ...entry,
        settings: catalogPlugins.get(entry.id)?.settings ?? [],
        probes: catalogPlugins.get(entry.id)?.probes ?? [],
      })),
      errors: catalog.pluginErrors,
      isolated: true,
      workerThreadId,
    }
  }

  return {
    reload,
    getRegistry: () => registry,
    getWorkerThreadId: () => workerThreadId,
    diagnose,
    compileDocument,
    inspectNode,
    probePlugin,
    buildStatus,
    dispose: terminateWorker,
  }
}

module.exports = { createPluginHost }
