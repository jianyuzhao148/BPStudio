"use strict"
// BP Studio Node.js plugin SDK (plugin side). Provides the classic `definePlugin` helper API so
// JavaScript plugins can be authored declaratively; the Rust host talks to them through runner.cjs.
const nodeSdk = require("./node.cjs")
const portsSdk = require("./ports.js")

const SDK_VERSION = "0.2.0"
const ENGINE_VERSION = "0.1.0"
const TRIGGER_CONCURRENCY_MODES = Object.freeze(["queue", "parallel", "keyed", "skip"])
const MAX_TRIGGER_CONCURRENCY = 16
const DEFAULT_TRIGGER_MAX_CONCURRENCY = 4

function clampTriggerConcurrency(raw, fallback = DEFAULT_TRIGGER_MAX_CONCURRENCY) {
  const num = Number(raw)
  if (!Number.isFinite(num)) return Math.min(MAX_TRIGGER_CONCURRENCY, Math.max(1, Math.floor(Number(fallback) || 1)))
  return Math.min(MAX_TRIGGER_CONCURRENCY, Math.max(1, Math.floor(num)))
}

function triggerConcurrencyDefaults({ concurrencyMode = "queue", maxConcurrency = DEFAULT_TRIGGER_MAX_CONCURRENCY } = {}) {
  const mode = TRIGGER_CONCURRENCY_MODES.includes(concurrencyMode) ? concurrencyMode : "queue"
  return {
    concurrencyMode: mode,
    maxConcurrency: clampTriggerConcurrency(maxConcurrency, DEFAULT_TRIGGER_MAX_CONCURRENCY),
  }
}

function triggerConcurrencyFields({ defaultMode = "queue", includeKeyed = false } = {}) {
  const options = [
    ["queue", "串行排队" + (defaultMode === "queue" ? "（默认，逐轮完成）" : "（逐轮完成）")],
    ["parallel", "并发多实例" + (defaultMode === "parallel" ? "（默认，互不阻塞）" : "（互不阻塞，推荐回调/多任务）")],
  ]
  if (includeKeyed) {
    options.push(["keyed", "按会话分组并发" + (defaultMode === "keyed" ? "（默认，同会话保序、跨会话并发）" : "（同会话保序、跨会话并发）")])
  }
  options.push(["skip", "忙时跳过" + (defaultMode === "skip" ? "（默认，不排队积压）" : "（不排队积压）")])
  return [
    nodeSdk.field("concurrencyMode", "并发策略", "Text", "select", { options }),
    nodeSdk.field("maxConcurrency", "最大并发数（1–16）", "Number", "select", {
      when: ["concurrencyMode", includeKeyed ? ["parallel", "keyed"] : "parallel"],
      options: [[2, "2 并发"], [4, "4 并发"], [6, "6 并发"], [8, "8 并发"], [12, "12 并发"], [16, "16 并发"]],
    }),
  ]
}

function definePlugin(spec) {
  if (!nodeSdk.asRecord(spec)) throw new Error("definePlugin 需要传入插件定义对象")
  return { types: [], nodes: [], settings: [], ...spec }
}

function createPluginSdk() {
  return Object.freeze({
    sdkVersion: SDK_VERSION,
    engineVersion: ENGINE_VERSION,
    ...nodeSdk,
    resolvePorts: portsSdk.resolvePorts,
    inferTypeBindings: portsSdk.inferTypeBindings,
    formatSummary: portsSdk.formatSummary,
    triggerConcurrencyDefaults,
    triggerConcurrencyFields,
    definePlugin,
  })
}

module.exports = { SDK_VERSION, ENGINE_VERSION, createPluginSdk, definePlugin, triggerConcurrencyDefaults, triggerConcurrencyFields }
