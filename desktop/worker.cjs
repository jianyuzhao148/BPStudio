"use strict"
const { parentPort, workerData } = require("node:worker_threads")
const { randomUUID } = require("node:crypto")
const { runBlueprint } = require("../core/engine.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { loadExternalPlugins } = require("../host/plugin-loader.cjs")
const { createServices } = require("../host/services.cjs")
const { createNodeBlueprintLoader } = require("../host/blueprint-loader.cjs")

const { doc, id, singleNode, pinnedOutputs = null, trigger = null, workspace, importedFiles, artifactScope, pluginDirs = [], trustPolicy = null } = workerData
const abort = new AbortController()
let pendingResume = null
const pendingRenders = new Map()
let started = false

parentPort.on("message", (message) => {
  if (message?.type === "init" && !started) {
    started = true
    void main(message.settings)
    return
  }
  if (message === "cancel") {
    abort.abort()
    return
  }
  if (message?.type === "resume" && pendingResume && pendingResume.pauseId === message.pauseId) {
    const resume = pendingResume.resolve
    pendingResume = null
    resume(message)
    return
  }
  if (message?.type === "render-model3d-response" && pendingRenders.has(message.requestId)) {
    const req = pendingRenders.get(message.requestId)
    pendingRenders.delete(message.requestId)
    req.cleanup()
    if (message.ok) req.resolve(message.result)
    else req.reject(new Error(message.error || "3D 离屏帧渲染失败"))
  }
})

function requestModel3dRender(payload, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error("运行已停止")); return }
    const requestId = randomUUID()
    const onAbort = () => {
      if (pendingRenders.delete(requestId)) {
        reject(signal.reason ?? new Error("运行已停止"))
      }
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    pendingRenders.set(requestId, {
      resolve,
      reject,
      cleanup: () => signal?.removeEventListener("abort", onAbort),
    })
    parentPort.postMessage({ type: "render-model3d-request", runId: id, requestId, payload })
  })
}

function waitForResume(pauseInfo, signal) {
  return new Promise((resolve, reject) => {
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
}

async function main(settings) {
  let phase, message
  try {
    // Construct host services before requiring external plugins so secrets stay isolated from workerData.
    const services = createServices({
      root: workspace,
      demo: doc.demo === true,
      importedFiles,
      artifactScope,
      settings,
      renderModel3d: requestModel3dRender,
    })
    const external = loadExternalPlugins(pluginDirs, { target: "desktop", trustPolicy })
    const registry = createRegistry(external.plugins, { isolateExternal: true, pluginErrors: external.errors })
    const blueprintLoader = createNodeBlueprintLoader({ root: workspace, registry, currentFile: artifactScope?.file || "" })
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
      onEvent: (event) => parentPort.postMessage(event),
    })
    phase = "completed"
    message = singleNode?.mode === "from" ? "从此节点运行完成" + (result.failures.length ? " · " + result.failures.length + " 个节点走了失败分支" : "")
      : singleNode ? "单节点运行完成" : result.failures.length ? "流程结束 · " + result.failures.length + " 个节点走了失败分支"
      : doc.demo ? "演示完成 · 使用模拟文件服务" : "流程完成"
  } catch (error) {
    phase = abort.signal.aborted ? "stopped" : "failed"
    message = abort.signal.aborted ? "运行已停止" : error.message
  } finally {
    parentPort.postMessage({ type: "finished", runId: id, phase, message })
    parentPort.close()
  }
}

if (!workerData.waitForInit && !started) {
  started = true
  void main(workerData.settings)
}
