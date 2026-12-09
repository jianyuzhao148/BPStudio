"use strict"
const { parentPort, workerData, threadId } = require("node:worker_threads")
const { createRegistry } = require("../host/bootstrap.cjs")
const { loadExternalPlugins } = require("../host/plugin-loader.cjs")
const { diagnoseDocument } = require("../core/diagnostics.cjs")

const { pluginDirs = [], trustPolicy = null } = workerData ?? {}

function serializeExternalPlugin(plugin) {
  const { types = [], nodes = [], settings = [], probes = [], triggers = {}, group, meta } = plugin
  return {
    group,
    meta: structuredClone(meta),
    settings: Array.isArray(settings) ? structuredClone(settings) : [],
    probes: Array.isArray(probes)
      ? probes.filter((p) => p && typeof p.id === "string").map(({ id, label }) => ({ id, label: label || id }))
      : [],
    triggerKinds: Object.entries(triggers ?? {})
      .filter(([, fn]) => typeof fn === "function")
      .map(([kind]) => kind),
    types: types.map(({ accepts, preview, ...rest }) => {
      const serialized = structuredClone(rest)
      if (typeof accepts === "function") serialized.hasAccepts = true
      if (typeof preview === "function") serialized.hasPreview = true
      return serialized
    }),
    nodes: nodes.map((node) => {
      const { run: _run, inspect, diagnose, fileImport, ...rest } = node
      const serialized = structuredClone(rest)
      if (fileImport && typeof fileImport === "object") {
        const { matchJson, ...importRest } = fileImport
        serialized.fileImport = structuredClone(importRest)
        if (typeof matchJson === "function") serialized.fileImport.hasMatchJson = true
      }
      if (typeof inspect === "function") serialized.hasCustomInspect = true
      if (typeof diagnose === "function") serialized.hasCustomDiagnose = true
      return serialized
    }),
  }
}

const loaded = loadExternalPlugins(pluginDirs, { target: "desktop", trustPolicy, reload: true })
const registry = createRegistry(loaded.plugins, { isolateExternal: true, pluginErrors: loaded.errors })
const activeTriggers = new Map()

function stopTriggerSub(subId) {
  const entry = activeTriggers.get(subId)
  if (!entry) return
  activeTriggers.delete(subId)
  entry.abort.abort()
  for (const timer of entry.timers) clearInterval(timer)
  entry.timers.clear()
}

const externalDescriptors = loaded.plugins.map(serializeExternalPlugin)
const statusEntries = loaded.entries.map(({ entryFile: _entryFile, ...rest }) => rest)

parentPort.postMessage({
  type: "ready",
  threadId,
  externalDescriptors,
  statusEntries,
  errors: registry.pluginErrors.map((err) => ({ ...err })),
})

parentPort.on("message", async (msg) => {
  if (!msg || typeof msg !== "object" || !msg.reqId) return
  try {
    if (msg.op === "diagnose") {
      const result = diagnoseDocument(msg.graph, registry)
      parentPort.postMessage({ reqId: msg.reqId, ok: true, result })
      return
    }
    if (msg.op === "inspectNode") {
      const result = registry.inspectNode(msg.typeId, msg.config, msg.context)
      parentPort.postMessage({ reqId: msg.reqId, ok: true, result })
      return
    }
    if (msg.op === "probePlugin") {
      const meta = registry.plugins.get(msg.pluginId)
      const allowNetwork = Boolean(meta?.permissions?.includes("network"))
      const fetchImpl = allowNetwork
        ? globalThis.fetch
        : () => { throw new Error('权限拦截：外部插件未在 manifest.json 中声明 "network" 权限，禁止发起探测请求') }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(new Error("连接探测超时 (12000 ms)")), 12000)
      timer.unref?.()
      try {
        const result = await registry.probePlugin(msg.pluginId, msg.probeId, msg.config, {
          fetch: fetchImpl,
          signal: controller.signal,
        })
        parentPort.postMessage({ reqId: msg.reqId, ok: true, result })
      } finally {
        clearTimeout(timer)
      }
      return
    }
    if (msg.op === "matchJson") {
      const spec = registry.nodes.get(msg.typeId)
      const matched = typeof spec?.fileImport?.matchJson === "function"
        ? await spec.fileImport.matchJson(msg.payload, msg.name)
        : null
      parentPort.postMessage({ reqId: msg.reqId, ok: true, result: matched ?? null })
      return
    }
    if (msg.op === "startTrigger") {
      const driver = registry.triggerDrivers.get(msg.kind)
      if (typeof driver !== "function") {
        throw new Error("未在隔离插件中找到触发器驱动：" + String(msg.kind))
      }
      stopTriggerSub(msg.subId)
      const abort = new AbortController()
      const timers = new Set()
      activeTriggers.set(msg.subId, { abort, timers })
      await driver(msg.item, {
        pluginConfig: msg.pluginConfig ?? {},
        workspace: msg.workspace,
        allowedDirs: msg.allowedDirs ?? [],
        allowedEnvVars: msg.allowedEnvVars ?? [],
        signal: abort.signal,
        nowFn: () => new Date(),
        addTimer: (timer) => timers.add(timer),
        updateStatus: (patch) => parentPort.postMessage({ type: "trigger-event", subId: msg.subId, event: "status", patch }),
        log: (message, level) => parentPort.postMessage({ type: "trigger-event", subId: msg.subId, event: "log", message, level }),
        fire: (payload) => parentPort.postMessage({ type: "trigger-event", subId: msg.subId, event: "fire", payload }),
      })
      parentPort.postMessage({ reqId: msg.reqId, ok: true, result: true })
      return
    }
    if (msg.op === "stopTrigger") {
      stopTriggerSub(msg.subId)
      parentPort.postMessage({ reqId: msg.reqId, ok: true, result: true })
      return
    }
    parentPort.postMessage({ reqId: msg.reqId, ok: false, error: "未知插件 Worker 操作：" + String(msg.op) })
  } catch (error) {
    parentPort.postMessage({ reqId: msg.reqId, ok: false, error: error?.message || String(error) })
  }
})
