"use strict"
const fs = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")
const crypto = require("node:crypto")
const { Worker } = require("node:worker_threads")
const { compileDocument } = require("../core/document.cjs")
const { runBlueprint } = require("../core/engine.cjs")
const { decompileBlueprintToScript, decompileBlueprintWithMap } = require("../sdk/bp-script.cjs")
const { filterChildEnv, isInsideDir } = require("../sdk/exec-safety.cjs")
const { MAX_GLOBAL_CONCURRENT_RUNS } = require("../sdk/triggers.cjs")
const { createServices, settingsWithEnv } = require("../host/services.cjs")
const { createNodeBlueprintLoader } = require("../host/blueprint-loader.cjs")
const { probeService, listProviderModels } = require("../host/probes.cjs")
const { createHttpMcpClient } = require("../host/mcp.cjs")
const { createStdioMcpClient } = require("../host/mcp-stdio.cjs")
const { buildCliProbeMap, buildCliModelReaderMap, getCliServiceByProvider } = require("../host/cli-services.cjs")
const { createTriggerStateStore, createTriggerWatcher } = require("../host/trigger-runner.cjs")
const { createReplaySpillStore } = require("../host/replay-spill.cjs")
const { createPluginHost } = require("../desktop/plugin-host.cjs")
const { createDocuments } = require("../desktop/documents.cjs")
const { createBlueprintFileWatcher } = require("../desktop/file-watcher.cjs")
const { createSettingsStore } = require("../desktop/settings.cjs")
const { importLocalFiles } = require("../desktop/import-files.cjs")
const { createDesktopLiveSync } = require("../desktop/live-sync.cjs")
const { stopRuns } = require("../desktop/stop-runs.cjs")
const { createStdioRpc } = require("./runtime-rpc-protocol.cjs")

// Keep stdout strictly reserved for NDJSON RPC framing.
const writeStderr = (...args) => {
  try {
    process.stderr.write(args.map((a) => (typeof a === "string" ? a : String(a))).join(" ") + "\n")
  } catch {}
}
console.log = writeStderr
console.info = writeStderr
console.warn = writeStderr
console.error = writeStderr

const CIPHER_MAGIC = Buffer.from("BPTA1")

function createAesSafeStorage(masterKeyHex) {
  let key = null
  if (typeof masterKeyHex === "string" && /^[0-9a-f]{64}$/i.test(masterKeyHex.trim())) {
    key = Buffer.from(masterKeyHex.trim(), "hex")
  }
  return {
    isEncryptionAvailable: () => Boolean(key),
    encryptString(plainText) {
      if (!key) throw new Error("加密密钥未初始化")
      const iv = crypto.randomBytes(12)
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv)
      const enc = Buffer.concat([cipher.update(String(plainText), "utf8"), cipher.final()])
      const tag = cipher.getAuthTag()
      return Buffer.concat([CIPHER_MAGIC, iv, tag, enc])
    },
    decryptString(buf) {
      if (!key || !Buffer.isBuffer(buf) || buf.length < CIPHER_MAGIC.length + 12 + 16) return ""
      if (!buf.subarray(0, CIPHER_MAGIC.length).equals(CIPHER_MAGIC)) return ""
      const offset = CIPHER_MAGIC.length
      const iv = buf.subarray(offset, offset + 12)
      const tag = buf.subarray(offset + 12, offset + 28)
      const enc = buf.subarray(offset + 28)
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv)
      decipher.setAuthTag(tag)
      return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8")
    },
  }
}

function docUsesExternalPlugin(doc, registry) {
  const checkNodes = (nodes) => (nodes ?? []).some((node) =>
    registry.nodePlugin?.get(node.typeId)?.source === "external"
  )
  if (checkNodes(doc?.nodes)) return true
  return (doc?.subgraphs ?? []).some((sg) => checkNodes(sg?.nodes))
}

function createRuntimeHost({ rpc } = {}) {
  let initialized = false
  let userDataDir = ""
  let pluginDirs = []
  let windowVisible = true
  let stoppingForExit = false

  let pluginHost = null
  let registry = null
  let settings = null
  let documents = null
  let fileWatcher = null
  let triggerState = null
  let liveSync = null
  let replaySpill = null

  const runsByTab = new Map()
  const runsById = new Map()
  const pendingRenderRuns = new Map()
  const watchersByTab = new Map()

  function emitCounts() {
    rpc.emitEvent("runtime:counts", { runs: runsById.size, watchers: watchersByTab.size })
  }

  function emitLocationsSnapshot() {
    if (!documents) return
    const items = documents.list().map(([tabId, entry]) => ({
      tabId,
      file: entry.file || null,
      workspace: entry.workspace || null,
      importedFiles: Array.isArray(entry.importedFiles) ? entry.importedFiles : [],
    }))
    rpc.emitEvent("runtime:locations", items)
  }

  function hasTabRuns(tabId) {
    return (runsByTab.get(tabId)?.size ?? 0) > 0
  }

  function clearRun(entry) {
    if (!entry) return
    const tabSet = runsByTab.get(entry.tabId)
    if (tabSet) {
      tabSet.delete(entry)
      if (!tabSet.size) runsByTab.delete(entry.tabId)
    }
    if (runsById.get(entry.id) === entry) runsById.delete(entry.id)
    for (const [reqId, owner] of [...pendingRenderRuns.entries()]) {
      if (owner === entry) pendingRenderRuns.delete(reqId)
    }
    liveSync?.publishRunEnd(entry.id)
    emitCounts()
    const watcher = watchersByTab.get(entry.tabId)
    if (watcher) queueMicrotask(() => { void watcher.notifyRunFinished(entry.id) })
    for (const [wTabId, otherWatcher] of watchersByTab.entries()) {
      if (wTabId !== entry.tabId && (otherWatcher.getPendingCount?.() ?? 0) > 0) {
        queueMicrotask(() => { void otherWatcher.notifyIdle() })
      }
    }
  }

  function stopTabWatcher(tabId) {
    const watcher = watchersByTab.get(tabId)
    liveSync?.publishWatchStopped(tabId)
    if (!watcher) return { watching: false, triggers: [] }
    watchersByTab.delete(tabId)
    emitCounts()
    return watcher.stop()
  }

  function stopAllWatchers() {
    for (const [tabId, watcher] of [...watchersByTab.entries()]) {
      watchersByTab.delete(tabId)
      liveSync?.publishWatchStopped(tabId)
      try { watcher.stop() } catch {}
    }
    emitCounts()
  }

  async function stopRunById(id) {
    const entry = runsById.get(id)
    if (!entry) {
      rpc.emitEvent("blueprint:event", { runId: id, type: "finished", phase: "stopped", message: "运行已停止" })
      return
    }
    entry.stopping = true
    if (entry.kind === "shared") {
      entry.abort.abort(new Error("运行已停止"))
      await entry.donePromise?.catch(() => {})
    } else if (entry.worker) {
      await stopRuns([entry.worker])
    }
  }

  async function stopAllRuns() {
    stopAllWatchers()
    const entries = [...runsById.values()]
    const workers = []
    const sharedPromises = []
    for (const entry of entries) {
      entry.stopping = true
      if (entry.kind === "shared") {
        entry.abort.abort(new Error("运行已停止"))
        if (entry.donePromise) sharedPromises.push(entry.donePromise.catch(() => {}))
      } else if (entry.worker) {
        workers.push(entry.worker)
      }
    }
    await Promise.all([
      workers.length ? stopRuns(workers) : Promise.resolve(),
      Promise.allSettled(sharedPromises),
    ])
  }

  async function reloadExternalPlugins() {
    const trustPolicy = settings?.getRuntime().plugins ?? { allowExternal: false, trustedIds: [], disabledIds: [] }
    await pluginHost.reload(trustPolicy)
    registry = pluginHost.getRegistry()
  }

  function buildPluginStatus() {
    const policy = settings?.getRuntime().plugins ?? { allowExternal: false, trustedIds: [], disabledIds: [] }
    return pluginHost.buildStatus(policy)
  }

  function emitRunMessage(entry, rawMessage) {
    const message = replaySpill ? replaySpill.deflateEvent(rawMessage) : rawMessage
    if (message.type === "finished") clearRun(entry)
    else liveSync?.publishRunEvent(entry.id, message)
    if (message.type === "paused" && !windowVisible) {
      const firstQuestion = message.questions?.[0]?.question
      void rpc.callHost("notify", {
        title: message.reason === "question" ? "BP Studio · Agent 等待你的回复" : "BP Studio · 等待人工核查",
        body: firstQuestion || message.title || "点击返回 BP Studio 查看详情",
      }, 5000).catch(() => {})
    }
    rpc.emitEvent("blueprint:event", message)
  }

  async function launchRun(tabId, graph, id, rawSingleNode, rawPinnedOutputs = null, trigger = null) {
    if (stoppingForExit) throw new Error("Studio 正在退出")
    if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)) throw new Error("运行 ID 无效")
    if (runsById.has(id)) throw new Error("运行 ID 已存在")
    if (runsById.size >= MAX_GLOBAL_CONCURRENT_RUNS) {
      throw new Error("同时运行的蓝图实例已达上限 (" + MAX_GLOBAL_CONCURRENT_RUNS + ")")
    }
    const { file, workspace, importedFiles } = documents.location(tabId)
    const { doc } = compileDocument(graph, registry)
    const singleNode = replaySpill ? await replaySpill.hydrateNodeRun(rawSingleNode) : rawSingleNode
    const pinnedOutputs = replaySpill ? await replaySpill.hydratePinnedOutputs(rawPinnedOutputs) : rawPinnedOutputs
    const runtimeSettings = settings.getRuntime()
    const summary = trigger?.payload?.summary || trigger?.payload?.schedule || trigger?.label || (singleNode ? "单节点运行" : "")

    const useIsolatedWorker = docUsesExternalPlugin(doc, registry)
    if (useIsolatedWorker) {
      launchIsolatedWorkerRun({ tabId, doc, id, singleNode, pinnedOutputs, trigger, file, workspace, importedFiles, runtimeSettings, summary })
      return
    }
    launchSharedAsyncRun({ tabId, doc, id, singleNode, pinnedOutputs, trigger, file, workspace, importedFiles, runtimeSettings, summary })
  }

  function registerRunEntry(entry, { doc, file, workspace, summary }) {
    let tabSet = runsByTab.get(entry.tabId)
    if (!tabSet) {
      tabSet = new Set()
      runsByTab.set(entry.tabId, tabSet)
    }
    tabSet.add(entry)
    runsById.set(entry.id, entry)
    liveSync?.publishRunStart({ runId: entry.id, tabId: entry.tabId, doc, registry, file, workspace, summary })
    emitCounts()
  }

  function launchSharedAsyncRun({ tabId, doc, id, singleNode, pinnedOutputs, trigger, file, workspace, importedFiles, runtimeSettings, summary }) {
    const abort = new AbortController()
    const pendingRenders = new Map()
    let pendingResume = null

    const entry = {
      id,
      tabId,
      kind: "shared",
      abort,
      stopping: false,
      donePromise: null,
      resume(decision) {
        if (pendingResume && pendingResume.pauseId === decision.pauseId) {
          const resolve = pendingResume.resolve
          pendingResume = null
          resolve(decision)
        }
      },
      resolveRender(requestId, response) {
        const req = pendingRenders.get(requestId)
        if (!req) return
        pendingRenders.delete(requestId)
        req.cleanup()
        if (response?.ok) req.resolve(response.result ?? null)
        else req.reject(new Error(response?.error || "3D 离屏帧渲染失败"))
      },
    }
    registerRunEntry(entry, { doc, file, workspace, summary })

    const requestModel3dRender = (payload, signal) => new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(signal.reason ?? new Error("运行已停止")); return }
      const requestId = crypto.randomUUID()
      const onAbort = () => {
        if (pendingRenders.delete(requestId)) {
          pendingRenderRuns.delete(requestId)
          reject(signal.reason ?? new Error("运行已停止"))
        }
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      pendingRenders.set(requestId, {
        resolve,
        reject,
        cleanup: () => {
          pendingRenderRuns.delete(requestId)
          signal?.removeEventListener("abort", onAbort)
        },
      })
      pendingRenderRuns.set(requestId, entry)
      rpc.emitEvent("blueprint:render-model3d", { requestId, payload })
    })

    const waitForResume = (pauseInfo, signal) => new Promise((resolve, reject) => {
      if (signal.aborted) { reject(signal.reason ?? new Error("运行已停止")); return }
      const onAbort = () => {
        if (pendingResume?.pauseId === pauseInfo.pauseId) pendingResume = null
        reject(signal.reason ?? new Error("运行已停止"))
      }
      signal.addEventListener("abort", onAbort, { once: true })
      pendingResume = {
        pauseId: pauseInfo.pauseId,
        resolve(decision) {
          signal.removeEventListener("abort", onAbort)
          resolve(decision)
        },
      }
    })

    entry.donePromise = (async () => {
      let phase, message
      try {
        const services = createServices({
          root: workspace,
          demo: doc.demo === true,
          importedFiles,
          artifactScope: { file, name: doc.name, id: tabId },
          settings: runtimeSettings,
          renderModel3d: requestModel3dRender,
        })
        const blueprintLoader = createNodeBlueprintLoader({ root: workspace, registry, currentFile: file || "" })
        const result = await runBlueprint(doc, {
          runId: id,
          nodeRun: singleNode,
          pinnedOutputs,
          trigger,
          shareReplayOutputs: true,
          captureInputs: true,
          registry,
          blueprintLoader,
          services,
          signal: abort.signal,
          waitForResume,
          onEvent: (event) => emitRunMessage(entry, event),
        })
        phase = "completed"
        message = singleNode?.mode === "from"
          ? "从此节点运行完成" + (result.failures.length ? " · " + result.failures.length + " 个节点走了失败分支" : "")
          : singleNode
            ? "单节点运行完成"
            : result.failures.length
              ? "流程结束 · " + result.failures.length + " 个节点走了失败分支"
              : doc.demo ? "演示完成 · 使用模拟文件服务" : "流程完成"
      } catch (error) {
        phase = abort.signal.aborted ? "stopped" : "failed"
        message = abort.signal.aborted ? "运行已停止" : (error?.message || String(error))
      } finally {
        for (const [reqId, req] of [...pendingRenders.entries()]) {
          pendingRenders.delete(reqId)
          req.cleanup()
          req.reject(new Error("运行已结束"))
        }
        emitRunMessage(entry, { type: "finished", runId: id, phase, message })
      }
    })()
  }

  function launchIsolatedWorkerRun({ tabId, doc, id, singleNode, pinnedOutputs, trigger, file, workspace, importedFiles, runtimeSettings, summary }) {
    const { env: workerEnv } = filterChildEnv(process.env, runtimeSettings.security?.allowedExecEnvVars ?? [])
    const worker = new Worker(path.join(__dirname, "../desktop/worker.cjs"), {
      workerData: {
        singleNode,
        pinnedOutputs,
        trigger,
        doc,
        id,
        workspace,
        importedFiles,
        artifactScope: { file, name: doc.name, id: tabId },
        pluginDirs,
        trustPolicy: runtimeSettings.plugins,
        waitForInit: true,
      },
      env: workerEnv,
    })
    worker.postMessage({ type: "init", settings: runtimeSettings })
    const entry = {
      id,
      tabId,
      kind: "worker",
      worker,
      stopping: false,
      resume(decision) { worker.postMessage({ type: "resume", ...decision }) },
      resolveRender(requestId, response) {
        worker.postMessage({
          type: "render-model3d-response",
          requestId,
          ok: Boolean(response?.ok),
          result: response?.result ?? null,
          error: response?.error ? String(response.error) : "",
        })
      },
    }
    registerRunEntry(entry, { doc, file, workspace, summary })

    worker.on("message", (message) => {
      if (message.type === "render-model3d-request") {
        pendingRenderRuns.set(message.requestId, entry)
        rpc.emitEvent("blueprint:render-model3d", { requestId: message.requestId, payload: message.payload })
        return
      }
      emitRunMessage(entry, message)
    })
    worker.on("error", (error) => {
      clearRun(entry)
      rpc.emitEvent("blueprint:event", { runId: id, type: "finished", phase: "failed", message: error.message })
    })
    worker.on("exit", () => {
      if (runsById.get(id) !== entry) return
      clearRun(entry)
      rpc.emitEvent("blueprint:event", {
        runId: id,
        type: "finished",
        phase: entry.stopping ? "stopped" : "failed",
        message: entry.stopping ? "运行已停止" : "运行进程提前退出",
      })
    })
  }

  async function init(params = {}) {
    if (initialized) return { ok: true, userDataDir }
    userDataDir = params.userDataDir || path.join(os.tmpdir(), "bpstudio-tauri-data")
    await fs.mkdir(userDataDir, { recursive: true })
    pluginDirs = [
      path.join(userDataDir, "plugins"),
      ...(process.env.BP_STUDIO_PLUGIN_DIRS ? process.env.BP_STUDIO_PLUGIN_DIRS.split(path.delimiter).filter(Boolean) : []),
    ]
    replaySpill = createReplaySpillStore({ dir: path.join(userDataDir, "replay-spill") })
    const safeStorage = createAesSafeStorage(params.masterKeyHex)

    pluginHost = createPluginHost({
      getPluginDirs: () => pluginDirs,
      getPluginConfig: (id) => settings?.getRuntime().pluginConfigs?.[id] ?? {},
    })
    registry = pluginHost.getRegistry()

    settings = createSettingsStore({
      file: path.join(userDataDir, "service-settings.json"),
      safeStorage,
      getPluginSettingSchemas: () => registry.pluginSettingSchemas(),
    })
    triggerState = createTriggerStateStore({
      file: path.join(userDataDir, "trigger-state.json"),
    })
    await settings.restore()
    await reloadExternalPlugins()

    documents = createDocuments({
      file: path.join(userDataDir, "blueprint-locations.json"),
      getRegistry: () => registry,
      openDialog: (options) => rpc.callHost("dialog:open", options),
      saveDialog: (options) => rpc.callHost("dialog:save", options),
    })
    await documents.restore()
    documents.subscribe(() => { emitLocationsSnapshot() })
    emitLocationsSnapshot()

    fileWatcher = createBlueprintFileWatcher({
      documents,
      onChange: (payload) => rpc.emitEvent("blueprint:document-change", payload),
      isActive: () => windowVisible,
    })

    liveSync = createDesktopLiveSync({
      onExternalTasks: (tasks) => rpc.emitEvent("blueprint:live-tasks", tasks),
      onRemoteStopRun: (runId) => stopRunById(runId),
      onRemoteStopWatch: (tabId) => {
        const status = stopTabWatcher(tabId)
        rpc.emitEvent("blueprint:trigger", { type: "status", tabId, status })
      },
    })
    liveSync.start()
    initialized = true
    return { ok: true, userDataDir, pluginDirs }
  }

  async function dispose() {
    stoppingForExit = true
    await stopAllRuns().catch(() => {})
    fileWatcher?.dispose()
    await liveSync?.dispose().catch(() => {})
    await pluginHost?.dispose().catch(() => {})
    await replaySpill?.flush().catch(() => {})
  }

  async function handleRequest(method, p = {}) {
    if (method === "init") return init(p)
    if (method === "shutdown") {
      await dispose()
      return { ok: true }
    }
    if (!initialized) throw new Error("运行时宿主尚未初始化")

    switch (method) {
      case "window-visibility":
        windowVisible = Boolean(p.visible)
        if (windowVisible) {
          void fileWatcher?.checkAll({ statOnly: false })
          void liveSync?.refreshExternal()
        }
        return true
      case "catalog":
        return registry.catalog()
      case "validate":
        return (await pluginHost.compileDocument(p.doc, { allowMissingPlugins: true })).doc
      case "diagnose":
        return pluginHost.diagnose(p.doc)
      case "format-script": {
        const { doc } = await pluginHost.compileDocument(p.doc, { allowMissingPlugins: true })
        const includeMeta = p.options?.includeMeta === true
        if (p.options?.withMap === true) return decompileBlueprintWithMap(doc, registry, { includeMeta })
        return decompileBlueprintToScript(doc, registry, { includeMeta })
      }
      case "inspect-node":
        return pluginHost.inspectNode(p.typeId, p.config, p.context)
      case "plugins":
        return buildPluginStatus()
      case "update-plugin-policy":
        await settings.update({ plugins: p.patch })
        await reloadExternalPlugins()
        return { status: buildPluginStatus(), catalog: registry.catalog() }
      case "reload-plugins":
        await reloadExternalPlugins()
        return { status: buildPluginStatus(), catalog: registry.catalog() }
      case "open-plugin-dir": {
        const target = pluginDirs[0]
        if (!target) return { ok: false, message: "未配置本地插件目录" }
        await fs.mkdir(target, { recursive: true })
        return rpc.callHost("shell:open-path", { path: target })
      }
      case "probe-service": {
        const runtime = settings.getRuntime()
        if (p.kind === "plugin") {
          const raw = String(p.id || "")
          const sep = raw.indexOf(":")
          if (sep <= 0 || sep >= raw.length - 1) return { ok: false, latencyMs: 0, message: "插件探测参数格式无效" }
          const pluginId = raw.slice(0, sep)
          const probeId = raw.slice(sep + 1)
          return pluginHost.probePlugin(pluginId, probeId, runtime.pluginConfigs?.[pluginId] ?? {})
        }
        const workspace = p.tabId ? documents.location(p.tabId).workspace : undefined
        return probeService({
          kind: p.kind,
          id: p.id,
          settings: settingsWithEnv(runtime),
          cliProbes: buildCliProbeMap(),
          mcpClientFactory: (server) => server.transport === "stdio"
            ? createStdioMcpClient(server, { cwd: workspace, allowedEnvVars: runtime.security?.allowedExecEnvVars ?? [] })
            : createHttpMcpClient(server),
        })
      }
      case "login-provider": {
        const id = String(p.providerId || "").trim()
        const svc = getCliServiceByProvider(id)
        if (!svc || typeof svc.login !== "function") return { ok: false, message: "服务「" + id + "」未注册本机 CLI 登录流程" }
        const runtime = settings.getRuntime()
        const cliPath = p.options?.cliPath || runtime.providers?.[id]?.cliPath
        return svc.login({ ...(p.options ?? {}), ...(cliPath ? { cliPath } : {}) })
      }
      case "list-models":
        return listProviderModels({
          providerId: p.providerId,
          authMode: p.authMode,
          settings: settingsWithEnv(settings.getRuntime()),
          cliModels: buildCliModelReaderMap(),
        })
      case "locations":
        return documents.list()
      case "open":
        return documents.open(p.tabId)
      case "open-blueprint-path": {
        const raw = typeof p.filePath === "string" ? p.filePath.trim() : ""
        if (raw && raw.toLowerCase().endsWith(".bp.js")) {
          const roots = []
          if (p.sourceTabId) {
            const loc = documents.location(p.sourceTabId)
            if (loc.workspace) roots.push(loc.workspace)
            if (loc.file) roots.push(path.dirname(loc.file))
          }
          for (const [, entry] of documents.list()) {
            if (entry.workspace) roots.push(entry.workspace)
            if (entry.file) roots.push(path.dirname(entry.file))
          }
          const resolved = await fs.realpath(raw).catch(() => null)
          if (resolved) {
            const allowed = []
            for (const base of new Set(roots)) {
              const realBase = await fs.realpath(base).catch(() => null)
              if (realBase) allowed.push(realBase)
            }
            if (allowed.some((base) => isInsideDir(base, resolved))) {
              return documents.openPath(p.tabId, resolved)
            }
          }
        }
        if (p.fallbackDoc && typeof p.fallbackDoc === "object") {
          const { doc } = await pluginHost.compileDocument(p.fallbackDoc, { allowMissingPlugins: true })
          return { tabId: p.tabId, doc, dirty: true }
        }
        throw new Error("无法打开目标蓝图源文件：" + (raw || "未提供路径"))
      }
      case "recent-files":
        return documents.recentFiles()
      case "open-recent":
        return documents.openRecent(p.tabId, p.id)
      case "save":
        return documents.save(p.tabId, p.doc, p.saveAs === true, p.options)
      case "reload-tab": {
        const res = await documents.reload(p.tabId)
        if (res?.ok) fileWatcher?.clearTabState(p.tabId)
        return res
      }
      case "sync-tab-files":
        return fileWatcher ? fileWatcher.syncTabFiles(p.tabIds) : []
      case "acknowledge-tab-sync":
        return fileWatcher ? fileWatcher.acknowledge(p.tabId, p.diskDigest, p.revision) : false
      case "workspace":
        return documents.chooseWorkspace(p.tabId)
      case "reveal-tab-file":
        return documents.revealInFileManager(p.tabId, {
          showItemInFolder: (targetPath) => { void rpc.callHost("shell:show-item", { path: targetPath }).catch(() => {}) },
          openPath: async (targetPath) => {
            const res = await rpc.callHost("shell:open-path", { path: targetPath })
            return res?.ok === false ? (res.message || "打开失败") : ""
          },
        })
      case "file": {
        const { workspace } = documents.location(p.tabId)
        const result = await rpc.callHost("dialog:open", { title: "选择输入文件", properties: ["openFile"], defaultPath: workspace })
        return result?.canceled || !result?.filePaths?.[0] ? null : documents.registerFile(p.tabId, result.filePaths[0])
      }
      case "pick-json": {
        const { workspace } = documents.location(p.tabId)
        const result = await rpc.callHost("dialog:open", {
          title: typeof p.title === "string" && p.title.trim() ? p.title : "导入 JSON 文件",
          properties: ["openFile"],
          defaultPath: workspace,
          filters: [{ name: "JSON", extensions: ["json"] }],
        })
        if (result?.canceled || !result?.filePaths?.[0]) return null
        const file = result.filePaths[0]
        const data = JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""))
        return { name: path.parse(file).name, data }
      }
      case "import-files":
        return importLocalFiles(p.tabId, p.files ?? [], registry, documents, p.options)
      case "pick-import-files": {
        const { workspace } = documents.location(p.tabId)
        const result = await rpc.callHost("dialog:open", {
          title: "导入文件",
          properties: ["openFile", "multiSelections"],
          defaultPath: workspace,
        })
        if (result?.canceled || !result?.filePaths?.length) return null
        return importLocalFiles(p.tabId, result.filePaths.map((filename) => ({ filename })), registry, documents)
      }
      case "forget": {
        if (hasTabRuns(p.tabId)) throw new Error("请先停止此蓝图的运行")
        stopTabWatcher(p.tabId)
        return documents.forget(p.tabId)
      }
      case "settings":
        return settings.getPublic()
      case "save-settings":
        return settings.update(p.patch)
      case "run":
        await launchRun(p.tabId, p.doc, p.id, p.singleNode ?? null, p.pinnedOutputs ?? null, p.trigger ?? null)
        return true
      case "stop":
        await stopRunById(p.id)
        return true
      case "resume": {
        const entry = runsById.get(p.id)
        if (entry && p.decision && typeof p.decision === "object") entry.resume(p.decision)
        return true
      }
      case "resolve-render-model3d": {
        const entry = pendingRenderRuns.get(p.requestId)
        if (!entry) return false
        pendingRenderRuns.delete(p.requestId)
        if (runsById.get(entry.id) !== entry) return false
        entry.resolveRender(p.requestId, p.response)
        return true
      }
      case "start-watch": {
        if (stoppingForExit) throw new Error("Studio 正在退出")
        stopTabWatcher(p.tabId)
        const { doc } = compileDocument(p.doc, registry)
        const loc = documents.location(p.tabId)
        const runtimeSettings = settings.getRuntime()
        liveSync?.publishWatchStart({ tabId: p.tabId, doc, registry, file: loc.file, workspace: loc.workspace })
        const watcher = createTriggerWatcher({
          doc,
          registry,
          watchKey: loc.file || p.tabId,
          workspace: loc.workspace,
          allowedDirs: runtimeSettings.security?.allowedExecDirs ?? [],
          allowedEnvVars: runtimeSettings.security?.allowedExecEnvVars ?? [],
          stateStore: triggerState,
          managedRuns: true,
          isBusy: () => runsById.size >= MAX_GLOBAL_CONCURRENT_RUNS,
          onStatus: (status) => {
            liveSync?.publishWatchStatus(p.tabId, status)
            rpc.emitEvent("blueprint:trigger", { type: "status", tabId: p.tabId, status })
          },
          onLog: (message, level) => rpc.emitEvent("blueprint:trigger", { type: "log", tabId: p.tabId, message, level }),
          onFire: async (event) => {
            if (stoppingForExit) return
            const runId = event.runId || crypto.randomUUID()
            const summary = event.payload?.summary || event.payload?.schedule || event.label
            await launchRun(p.tabId, doc, runId, null, null, event)
            rpc.emitEvent("blueprint:trigger", {
              type: "fired",
              tabId: p.tabId,
              runId,
              nodeId: event.nodeId,
              label: event.label,
              kind: event.kind,
              firedAt: event.firedAt,
              summary,
            })
            if (!windowVisible) {
              void rpc.callHost("notify", {
                title: "BP Studio 自动触发 · " + (doc.name || "蓝图"),
                body: event.label + (summary ? " · " + summary : ""),
              }, 5000).catch(() => {})
            }
          },
        })
        watchersByTab.set(p.tabId, watcher)
        emitCounts()
        try {
          return await watcher.start()
        } catch (error) {
          watchersByTab.delete(p.tabId)
          liveSync?.publishWatchStopped(p.tabId)
          emitCounts()
          throw error
        }
      }
      case "stop-watch":
        return stopTabWatcher(p.tabId)
      case "live-tasks":
        return liveSync ? liveSync.listExternalTasks() : []
      case "stop-live-task":
        return liveSync ? liveSync.requestStopExternal(p.taskId) : false
      case "stop-all":
        await stopAllRuns()
        return true
      default:
        throw new Error("未知运行时方法：" + method)
    }
  }

  return { handleRequest, dispose }
}

if (require.main === module) {
  let host = null
  const rpc = createStdioRpc({
    onRequest: (method, params) => host.handleRequest(method, params),
    onClose: async () => {
      await host?.dispose().catch(() => {})
      process.exit(0)
    },
  })
  host = createRuntimeHost({ rpc })
  rpc.emitEvent("runtime:ready", { pid: process.pid, nodeVersion: process.version })
}

module.exports = { createRuntimeHost, createAesSafeStorage, docUsesExternalPlugin }
