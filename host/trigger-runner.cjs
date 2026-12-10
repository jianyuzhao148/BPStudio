"use strict"
const fs = require("node:fs/promises")
const {
  extractTriggerNodes,
  resolveTriggerConcurrency,
  createTriggerDispatcher,
} = require("../sdk/triggers.cjs")
const { isInsideDir } = require("../sdk/exec-safety.cjs")
const { atomicWriteFile } = require("./atomic-write.cjs")
const { createScheduleTriggerDriver } = require("./schedule-watcher.cjs")
const {
  runGitProcess,
  readGitChanges,
  readGitDiffText,
  resolveGitRepoDir,
} = require("./engineering-ops.cjs")

function insideWorkspace(base, target) {
  if (!isInsideDir(base, target)) throw new Error("路径超出当前工作目录")
  return target
}

function createTriggerStateStore({ file }) {
  let state = {}
  let loaded = false
  let writeQueue = Promise.resolve()

  async function load() {
    if (loaded) return state
    try {
      const parsed = JSON.parse(await fs.readFile(file, "utf8"))
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        // 保留并发写入期间内存中已有键，避免多标签共享 store 时互相覆盖
        state = { ...parsed, ...state }
      }
    } catch {}
    loaded = true
    return state
  }

  function get(key) {
    return Object.hasOwn(state, key) ? state[key] : undefined
  }

  function set(key, value) {
    state[key] = value
    const snapshot = JSON.stringify(state, null, 2)
    const task = writeQueue.then(async () => {
      await atomicWriteFile(file, snapshot, { encoding: "utf8", prefix: ".trigger-state-" })
    }).catch(() => {})
    writeQueue = task.then(() => undefined, () => undefined)
    return task
  }

  return { load, get, set }
}

function parseBranchTarget(rawBranch, currentBranch) {
  const clean = String(rawBranch ?? "").trim()
  if (!clean) {
    return { remote: "origin", branch: currentBranch || "HEAD", explicitRemote: false }
  }
  const slash = clean.indexOf("/")
  if (slash > 0 && slash < clean.length - 1) {
    return { remote: clean.slice(0, slash), branch: clean.slice(slash + 1), explicitRemote: true }
  }
  return { remote: "origin", branch: clean, explicitRemote: false }
}

async function resolveDefaultRemote(cwd, branch, runGit, signal) {
  if (!branch || branch === "HEAD") return "origin"
  try {
    const configured = (await runGit(cwd, ["config", "--get", "branch." + branch + ".remote"], 8000, signal)).trim()
    if (configured) return configured
  } catch {}
  try {
    const remotes = (await runGit(cwd, ["remote"], 8000, signal)).split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    if (remotes.includes("origin")) return "origin"
    if (remotes[0]) return remotes[0]
  } catch {}
  return "origin"
}

function createTriggerDriverRegistry(initial = {}) {
  const drivers = new Map()
  if (initial instanceof Map) {
    for (const [kind, setup] of initial.entries()) {
      if (typeof kind === "string" && kind.trim() && typeof setup === "function") drivers.set(kind.trim(), setup)
    }
  } else if (initial && typeof initial === "object") {
    for (const [kind, setup] of Object.entries(initial)) {
      if (typeof kind === "string" && kind.trim() && typeof setup === "function") drivers.set(kind.trim(), setup)
    }
  }
  return {
    register(kind, setup) {
      if (typeof kind !== "string" || !kind.trim() || typeof setup !== "function") {
        throw new Error("registerTriggerDriver 需要提供有效的 kind 与 setup 函数")
      }
      drivers.set(kind.trim(), setup)
      return this
    },
    get(kind) {
      return drivers.get(kind) ?? null
    },
    has(kind) {
      return drivers.has(kind)
    },
    list() {
      return [...drivers.keys()]
    },
  }
}

function createTriggerWatcher({
  doc,
  registry,
  watchKey = "default",
  workspace = null,
  allowedDirs = [],
  allowedEnvVars = [],
  stateStore = null,
  triggerDrivers = null,
  onFire,
  onStatus,
  onLog,
  isBusy = () => false,
  managedRuns = false,
  maxPending,
  runGit = runGitProcess,
  readChanges = readGitChanges,
  readDiff = readGitDiffText,
  nowFn = () => new Date(),
  minIntervalMs = 5000,
  minGitIntervalMs = 10000,
  cronPollMs = 10000,
} = {}) {
  const specs = extractTriggerNodes(doc, registry)
  const specById = new Map(specs.map((item) => [item.nodeId, item]))
  let running = false
  let stopped = false
  let abortController = null
  const timers = new Set()
  const cleanups = new Set()
  const pendingHooksByNode = new Map()
  const idleDetails = new Map()
  const inflightChecks = new Set()
  const gitExec = (cwd, args, timeoutMs, signal) => runGit(cwd, args, timeoutMs, signal, allowedEnvVars)
  const readChangesSafe = (cwd, before, after, timeoutMs, signal) => readChanges(cwd, before, after, timeoutMs, signal, allowedEnvVars)
  const readDiffSafe = (cwd, before, after, timeoutMs, signal) => readDiff(cwd, before, after, timeoutMs, signal, undefined, allowedEnvVars)
  const statuses = new Map(specs.map((item) => {
    const policy = resolveTriggerConcurrency(item)
    return [item.nodeId, {
      nodeId: item.nodeId,
      typeId: item.typeId,
      kind: item.kind,
      label: item.label,
      state: "idle",
      detail: "等待启动监听",
      lastCheckAt: null,
      lastFiredAt: null,
      fireCount: 0,
      activeCount: 0,
      pendingCount: 0,
      maxConcurrency: policy.maxConcurrency,
      concurrencyMode: policy.mode,
      error: null,
    }]
  }))

  function snapshot() {
    return {
      watching: running,
      triggers: [...statuses.values()].map((item) => ({ ...item })),
    }
  }

  function emitStatus() {
    onStatus?.(snapshot())
  }

  function updateTriggerStatus(nodeId, patch, { fromDispatcher = false } = {}) {
    const entry = statuses.get(nodeId)
    if (!entry || !patch) return
    if (!fromDispatcher && typeof patch.detail === "string" && patch.detail && patch.state !== "error") {
      idleDetails.set(nodeId, patch.detail)
    }
    Object.assign(entry, patch)
    emitStatus()
  }

  function log(message, level = "info") {
    onLog?.(message, level)
  }

  function stateKey(nodeId, suffix) {
    return watchKey + "::" + nodeId + "::" + suffix
  }

  const dispatcher = createTriggerDispatcher({
    specs,
    managedRuns,
    isBusy,
    isActive: () => running && !stopped,
    ...(maxPending !== undefined ? { maxPending } : {}),
    nowFn,
    getHooks: (nodeId) => {
      const hooks = pendingHooksByNode.get(nodeId)
      if (!hooks) return null
      return {
        coalescePending: hooks.coalescePending,
        preparePending: typeof hooks.preparePending === "function"
          ? (event) => hooks.preparePending(event, abortController?.signal)
          : undefined,
      }
    },
    onLaunch: (item, firedEvent) => {
      const entry = statuses.get(item.nodeId)
      if (entry) {
        entry.fireCount += 1
        entry.lastFiredAt = firedEvent.firedAt
        entry.error = null
      }
    },
    onFire: (event, meta) => onFire?.(event, meta),
    onStatus: (nodeId, patch) => {
      const { _restoredIdle, ...rest } = patch
      if (_restoredIdle && rest.detail === undefined) {
        rest.detail = idleDetails.get(nodeId) || "监听待命"
      }
      updateTriggerStatus(nodeId, rest, { fromDispatcher: true })
    },
    onLog: (nodeId, message, level) => {
      const item = specById.get(nodeId)
      log("[" + (item?.label || nodeId) + "] " + message, level)
    },
  })

  function dispatchFire(item, payload) {
    return dispatcher.dispatch(item, payload)
  }

  function drainPending() {
    return dispatcher.drain()
  }

  function setupGitTrigger(item) {
    const cfg = item.config
    const watchMode = ["remote", "remote-pull", "local"].includes(cfg.watchMode) ? cfg.watchMode : "remote"
    const intervalMs = Math.max(minGitIntervalMs, Math.round((Number(cfg.intervalSec) || 60) * 1000))
    const repoKey = stateKey(item.nodeId, watchMode + ":" + (cfg.repoDir || ".") + ":" + (cfg.branch || ""))
    let lastSha = stateStore ? (stateStore.get(repoKey)?.lastSha ?? null) : null

    async function checkOnce() {
      if (stopped || !running || inflightChecks.has(item.nodeId)) return
      inflightChecks.add(item.nodeId)
      const signal = abortController?.signal
      try {
        const base = workspace ? await fs.realpath(workspace) : null
        const cwd = await resolveGitRepoDir(base, cfg.repoDir || ".", insideWorkspace, allowedDirs)
        const currentBranch = (await gitExec(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], 15000, signal)).trim()
        const target = parseBranchTarget(cfg.branch, currentBranch)
        const remote = target.explicitRemote
          ? target.remote
          : await resolveDefaultRemote(cwd, target.branch, gitExec, signal)

        let nextSha = ""
        let displayRef = target.branch
        if (watchMode === "local") {
          const refArg = cfg.branch?.trim() ? cfg.branch.trim() : "HEAD"
          nextSha = (await gitExec(cwd, ["rev-parse", refArg], 15000, signal)).trim()
          displayRef = cfg.branch?.trim() || currentBranch
        } else {
          await gitExec(cwd, ["fetch", "--no-tags", "--quiet", remote, target.branch], 30000, signal)
          displayRef = remote + "/" + target.branch
          nextSha = (await gitExec(cwd, ["rev-parse", displayRef], 15000, signal)).trim()
        }

        const checkedAt = new Date(nowFn().getTime()).toISOString()
        if (!lastSha) {
          lastSha = nextSha
          await stateStore?.set(repoKey, { lastSha, branch: displayRef, updatedAt: checkedAt })
          updateTriggerStatus(item.nodeId, {
            state: "watching",
            lastCheckAt: checkedAt,
            error: null,
            detail: "已建立基线 · " + displayRef + " @" + nextSha.slice(0, 8),
          })
          return
        }

        if (nextSha === lastSha) {
          updateTriggerStatus(item.nodeId, {
            state: "watching",
            lastCheckAt: checkedAt,
            error: null,
            detail: "无新提交 · " + displayRef + " @" + nextSha.slice(0, 8),
          })
          return
        }

        const beforeSha = lastSha
        if (watchMode === "remote-pull") {
          const dirtyOut = (await gitExec(cwd, ["status", "--porcelain"], 15000, signal)).trim()
          if (dirtyOut) {
            const warn = "远端 " + displayRef + " 有新提交，但工作区存在未提交改动，已跳过自动 pull"
            updateTriggerStatus(item.nodeId, { state: "watching", lastCheckAt: checkedAt, detail: warn, error: null })
            log("[" + item.label + "] " + warn, "warn")
            return
          }
          await gitExec(cwd, ["pull", "--ff-only", remote, target.branch], 45000, signal)
          nextSha = (await gitExec(cwd, ["rev-parse", "HEAD"], 15000, signal)).trim()
        }

        let commits = []
        let files = []
        let diffText = ""
        try {
          const changes = await readChangesSafe(cwd, beforeSha, nextSha, 30000, signal)
          commits = changes.commits
          files = changes.files
          diffText = await readDiffSafe(cwd, beforeSha, nextSha, 30000, signal)
        } catch {}

        lastSha = nextSha
        await stateStore?.set(repoKey, { lastSha, branch: displayRef, updatedAt: checkedAt })
        const summary = displayRef + " 更新 · " + beforeSha.slice(0, 8) + " → " + nextSha.slice(0, 8)
          + "（" + commits.length + " 提交，" + files.length + " 文件）"
        updateTriggerStatus(item.nodeId, {
          state: "watching",
          lastCheckAt: checkedAt,
          error: null,
          detail: summary,
        })
        log("[" + item.label + "] 检测到分支变化：" + summary, "info")
        await dispatchFire(item, {
          cwd,
          branch: target.branch,
          ref: displayRef,
          before: beforeSha,
          after: nextSha,
          commits,
          files,
          diff: diffText,
          diffText,
          summary,
        })
      } catch (error) {
        if (stopped || signal?.aborted) return
        const msg = error?.message || String(error)
        updateTriggerStatus(item.nodeId, {
          state: "error",
          lastCheckAt: new Date(nowFn().getTime()).toISOString(),
          error: msg,
          detail: "检查失败：" + msg,
        })
        log("[" + item.label + "] 监听检查失败：" + msg, "warn")
      } finally {
        inflightChecks.delete(item.nodeId)
      }
    }

    void checkOnce()
    const timer = setInterval(() => { void checkOnce() }, intervalMs)
    timer.unref?.()
    timers.add(timer)
    return {
      coalescePending(existing, next) {
        if (existing.payload?.before) next.payload.before = existing.payload.before
      },
      async preparePending(event, signal) {
        if (event.payload?.cwd && event.payload?.before && event.payload?.after && event.payload.before !== event.payload.after) {
          const changes = await readChangesSafe(event.payload.cwd, event.payload.before, event.payload.after, 30000, signal)
          const diffText = await readDiffSafe(event.payload.cwd, event.payload.before, event.payload.after, 30000, signal)
          event.payload.commits = changes.commits
          event.payload.files = changes.files
          event.payload.diff = diffText
          event.payload.diffText = diffText
        }
      },
    }
  }

  const driverRegistry = createTriggerDriverRegistry({
    "git-branch": (item) => setupGitTrigger(item),
    schedule: createScheduleTriggerDriver({ minIntervalMs, cronPollMs }),
  })
  if (registry?.triggerDrivers instanceof Map) {
    for (const [kind, setup] of registry.triggerDrivers.entries()) {
      driverRegistry.register(kind, setup)
    }
  }
  if (triggerDrivers) {
    const entries = typeof triggerDrivers.list === "function"
      ? triggerDrivers.list().map((k) => [k, triggerDrivers.get(k)])
      : (triggerDrivers instanceof Map ? [...triggerDrivers.entries()] : Object.entries(triggerDrivers))
    for (const [kind, setup] of entries) {
      if (typeof setup === "function") driverRegistry.register(kind, setup)
    }
  }

  async function start() {
    if (running) return snapshot()
    if (!specs.length) throw new Error("当前蓝图没有配置触发器节点（如 Git 分支触发或定时触发）")
    stopped = false
    running = true
    abortController = new AbortController()
    await stateStore?.load?.()
    for (const item of specs) {
      const driver = driverRegistry.get(item.kind)
      if (!driver) {
        updateTriggerStatus(item.nodeId, {
          state: "error",
          error: "不支持的触发器类型：" + item.kind,
          detail: "不支持的触发器类型：" + item.kind,
        })
        continue
      }
      try {
        const handle = await driver(item, {
          workspace,
          allowedDirs,
          allowedEnvVars,
          stateStore,
          stateKey: (suffix) => stateKey(item.nodeId, suffix),
          signal: abortController.signal,
          nowFn,
          fire: (payload = {}) => dispatchFire(item, payload),
          updateStatus: (patch) => updateTriggerStatus(item.nodeId, patch),
          log: (message, level = "info") => log("[" + item.label + "] " + message, level),
          addTimer: (timer) => { timers.add(timer); return timer },
          onStop: (fn) => { if (typeof fn === "function") cleanups.add(fn) },
        })
        if (typeof handle === "function") cleanups.add(handle)
        else if (handle && typeof handle === "object") {
          if (typeof handle.stop === "function") cleanups.add(() => handle.stop())
          if (typeof handle.coalescePending === "function" || typeof handle.preparePending === "function") {
            pendingHooksByNode.set(item.nodeId, handle)
          }
        }
      } catch (error) {
        updateTriggerStatus(item.nodeId, {
          state: "error",
          error: error?.message || String(error),
          detail: "触发器启动失败：" + (error?.message || String(error)),
        })
      }
    }
    emitStatus()
    return snapshot()
  }

  function stop() {
    if (!running && stopped) return snapshot()
    stopped = true
    running = false
    for (const timer of timers) clearInterval(timer)
    timers.clear()
    for (const cleanup of cleanups) {
      try { cleanup() } catch {}
    }
    cleanups.clear()
    dispatcher.clear()
    pendingHooksByNode.clear()
    idleDetails.clear()
    abortController?.abort(new Error("已停止监听"))
    abortController = null
    for (const entry of statuses.values()) {
      entry.state = "idle"
      entry.detail = "已停止监听"
      entry.activeCount = 0
      entry.pendingCount = 0
    }
    emitStatus()
    return snapshot()
  }

  return {
    start,
    stop,
    getStatus: snapshot,
    notifyIdle: drainPending,
    notifyRunFinished: (runId) => dispatcher.notifyRunFinished(runId),
    getActiveCount: () => dispatcher.getActiveCount(),
    getPendingCount: () => dispatcher.getPendingCount(),
  }
}

module.exports = {
  createTriggerStateStore,
  createTriggerDriverRegistry,
  createTriggerWatcher,
}
